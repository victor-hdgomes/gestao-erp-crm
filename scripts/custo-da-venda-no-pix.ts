/**
 * Marca como Pix os custos de venda que já estavam lançados.
 *
 * O custo do birô (R$ 25,00 por consulta) nasceu sem forma de pagamento: no
 * extrato aparecia como "—" e não dava para conciliar com o extrato do banco.
 * O birô é pago sempre por Pix, então o lançamento novo já nasce assim; este
 * script faz o mesmo para os que entraram antes.
 *
 *   npx tsx --tsconfig scripts/tsconfig.json scripts/custo-da-venda-no-pix.ts --prod
 *   ...                                                           --aplicar --prod
 *
 * Mexe só no campo da forma de pagamento, e só nos lançamentos de custo de
 * venda que ainda estão sem ela. Valor, data e status ficam como estão.
 */
import "./carrega-env";

import { PrismaPg } from "@prisma/adapter-pg";

import { PrismaClient } from "../src/generated/prisma/client";
import { FORMA_CUSTO_VENDA, ORIGEM_CUSTO_VENDA } from "../src/server/sales/sales-service";

const APLICAR = process.argv.includes("--aplicar");

const adapter = new PrismaPg({
  connectionString: process.env.DIRECT_URL ?? process.env.DATABASE_URL,
});
const prisma = new PrismaClient({ adapter });

async function main() {
  const pix = await prisma.paymentMethod.findUnique({ where: { key: FORMA_CUSTO_VENDA } });
  if (!pix) throw new Error(`Forma de pagamento "${FORMA_CUSTO_VENDA}" não existe no cadastro.`);

  const custos = await prisma.transaction.findMany({
    // Lançamento cancelado fica como está: já está fora do caixa e não há o
    // que conciliar nele.
    where: { externalProvider: ORIGEM_CUSTO_VENDA, status: { not: "CANCELLED" } },
    include: { customer: { select: { name: true } }, paymentMethod: { select: { name: true } } },
    orderBy: { code: "asc" },
  });

  const semForma = custos.filter((t) => t.paymentMethodId === null);
  const comOutra = custos.filter((t) => t.paymentMethodId !== null && t.paymentMethodId !== pix.id);

  console.log(
    `Custos de venda: ${custos.length} | já em ${pix.name}: ` +
      `${custos.length - semForma.length - comOutra.length} | sem forma: ${semForma.length} | ` +
      `em outra forma: ${comOutra.length}\n`,
  );

  for (const t of comOutra) {
    console.warn(
      `! ${t.code} está em "${t.paymentMethod?.name}", não em ${pix.name}. Fica como está.`,
    );
  }

  if (semForma.length === 0) {
    console.log("Nada a fazer: todo custo de venda já tem forma de pagamento.");
    return;
  }

  let total = 0;
  for (const t of semForma) {
    total += Number(t.settledAmount);
    console.log(
      `  ${t.code}  ${(t.customer?.name ?? "—").padEnd(26)} R$ ${String(t.settledAmount).padStart(6)}  ${t.status}`,
    );
  }
  console.log(`\n${semForma.length} lançamento(s), R$ ${total.toFixed(2)}, passam a ${pix.name}.`);

  if (!APLICAR) {
    console.log("\nSimulacao. Rode de novo com --aplicar para gravar.");
    return;
  }

  const { count } = await prisma.transaction.updateMany({
    where: { id: { in: semForma.map((t) => t.id) } },
    data: { paymentMethodId: pix.id },
  });

  await prisma.auditLog.create({
    data: {
      actorLabel: "Correcao retroativa",
      action: "transaction.update",
      entity: "Transaction",
      changes: {
        motivo: "custo do biro e pago por Pix",
        forma: pix.name,
        lancamentos: semForma.map((t) => t.code),
      },
    },
  });

  console.log(`\nPronto: ${count} lançamento(s) marcados como ${pix.name}.`);
}

main()
  .catch((erro) => {
    console.error("\nFalhou:", erro);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
