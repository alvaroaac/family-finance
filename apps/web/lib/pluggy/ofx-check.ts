import type { NormalizedImportRow } from "@family-finance/importers";

export const MAX_OFX_BYTES = 1024 * 1024;
export const OFX_READ_ERROR = "Não foi possível ler o arquivo OFX.";
export const OFX_PERIOD_ERROR =
  "Esse arquivo OFX é de outra fatura. Escolha o arquivo do mês certo.";
export const OFX_CHECK_ERROR = "Não foi possível conferir a fatura.";

export type AppBillEntry = Pick<
  NormalizedImportRow,
  "kind" | "occurredOn" | "description" | "installment"
> & {
  id: string;
  amountCents: number;
  recordIds: string[];
};

type Pair = { bank: NormalizedImportRow; app: AppBillEntry };

function compatible(bank: NormalizedImportRow, app: AppBillEntry) {
  return (
    bank.kind === app.kind &&
    bank.installment?.number === app.installment?.number &&
    bank.installment?.count === app.installment?.count
  );
}

/** Rank globally, so an earlier line cannot take another line's closer match. */
export function checkOfx(
  rows: NormalizedImportRow[],
  appBillEntries: AppBillEntry[],
) {
  const candidates: (Pair & { days: number; exact: boolean })[] = [];
  for (const bank of rows) {
    for (const app of appBillEntries) {
      const cents = Math.abs(bank.amount.cents - app.amountCents);
      if (cents > 10 || !compatible(bank, app)) continue;
      // Both values are calendar dates, already normalized to YYYY-MM-DD.
      const days =
        Math.abs(Date.parse(bank.occurredOn) - Date.parse(app.occurredOn)) /
        86_400_000;
      if (!bank.installment && days > 5) continue;
      candidates.push({ bank, app, days, exact: cents === 0 });
    }
  }
  candidates.sort(
    (a, b) =>
      Number(b.exact) - Number(a.exact) ||
      a.days - b.days ||
      a.bank.sourceLine - b.bank.sourceLine ||
      a.app.id.localeCompare(b.app.id),
  );

  const bankLeft = new Set(rows);
  const appLeft = new Set(appBillEntries);
  const matched: Pair[] = [];
  const differentAmount: Pair[] = [];
  for (const { bank, app, exact } of candidates) {
    if (!bankLeft.has(bank) || !appLeft.has(app)) continue;
    bankLeft.delete(bank);
    appLeft.delete(app);
    const pairs = exact ? matched : differentAmount;
    pairs.push({ bank, app });
  }
  return {
    matched,
    onlyInBank: [...bankLeft],
    onlyInApp: [...appLeft],
    differentAmount,
  };
}
