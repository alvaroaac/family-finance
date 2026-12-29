import { addMonthsYm, currentHouseholdDate } from "@family-finance/domain";
import { normalizeDescription, sha256Hex } from "@family-finance/importers";

import type { PluggyBill, PluggyTransaction } from "./client";

export type BankEntry = {
  pluggyTransactionId: string;
  pluggyBillId: string | null;
  status: "PENDING" | "POSTED";
  kind: "expense" | "income";
  amountCents: number;
  occurredOn: string;
  billMonth: string;
  description: string;
  descriptionKey: string;
  installment: {
    number: number;
    count: number;
    purchasedOn: string;
    planKey: string;
  } | null;
};

export type TransformResult = {
  entries: BankEntry[];
  skipped: {
    payments: number;
    beforeStart: number;
    withoutBill: number;
    invalid: number;
  };
};

type Transaction = NonNullable<PluggyTransaction>;

// Pluggy timestamps represent calendar dates. Converting the instant to
// São Paulo time would move midnight UTC to the preceding day.
/** Pluggy sends UTC times; exactly midnight, or no time, is already a day. */
function calendarDay(value: string): string {
  return /T(?!00:00:00)/.test(value)
    ? currentHouseholdDate(new Date(value))
    : value.slice(0, 10);
}

function closingMonth(dueDate: string): string {
  return addMonthsYm(dueDate.slice(0, 7), -1);
}

export function openBillMonth(
  transactions: PluggyTransaction[],
): string | null {
  let earliest: string | null = null;
  for (const tx of transactions) {
    if (tx?.status !== "PENDING") continue;
    const forecast = tx.creditCardMetadata?.billForecastDate;
    if (forecast && (earliest === null || forecast < earliest))
      earliest = forecast;
  }
  return earliest === null ? null : closingMonth(earliest);
}

function brlCents(tx: Transaction): number | null {
  if (!Number.isFinite(tx.amount) || tx.amount === 0) return null;
  const value =
    tx.currencyCode === "BRL" ? tx.amount : tx.amountInAccountCurrency;
  if (value == null) return null;
  const cents = Math.round(Math.abs(value) * 100);
  return Number.isSafeInteger(cents) && cents > 0 ? cents : null;
}

function purchaseDescription(raw: string): string {
  const description = normalizeDescription(raw);
  const suffix = /^Pix no Cr[eé]dito - /i.test(description)
    ? / - (?:Parcela )?\d+\/\d+$/i
    : / - Parcela \d+\/\d+$/i;
  return description.replace(suffix, "");
}

function installmentFor(
  tx: Transaction,
  creditCardId: string,
  description: string,
  occurrences: Map<string, number>,
): BankEntry["installment"] {
  // A refund stays a single credit, even when it names the refunded parcel.
  if (tx.type === "CREDIT") return null;
  const metadata = tx.creditCardMetadata;
  const number = metadata?.installmentNumber;
  const count = metadata?.totalInstallments;
  if (
    number == null ||
    count == null ||
    !Number.isSafeInteger(number) ||
    !Number.isSafeInteger(count) ||
    count <= 1 ||
    number < 1 ||
    number > count
  ) {
    return null;
  }

  const purchasedOn = calendarDay(metadata?.purchaseDate ?? tx.date);
  const group = [creditCardId, description, purchasedOn, count];
  // Rank each parcel number separately so the nth copy of each parcel
  // belongs to the same plan, even when earlier parcels are absent.
  const parcel = JSON.stringify([...group, number]);
  const occurrence = (occurrences.get(parcel) ?? 0) + 1;
  occurrences.set(parcel, occurrence);
  const planKey = sha256Hex(JSON.stringify([...group, occurrence]));
  return { number, count, purchasedOn, planKey };
}

export function transformCardTransactions(input: {
  transactions: PluggyTransaction[];
  bills: PluggyBill[];
  creditCardId: string;
  startBillMonth: string;
  knownIds: Set<string>;
}): TransformResult {
  const dueDates = new Map(input.bills.map((bill) => [bill.id, bill.dueDate]));
  const entries: BankEntry[] = [];
  const skipped = { payments: 0, beforeStart: 0, withoutBill: 0, invalid: 0 };
  const occurrences = new Map<string, number>();
  const rows = input.transactions.filter((tx) => tx !== null);
  skipped.invalid = input.transactions.length - rows.length;

  // Purchases that differ only in price keep their parcels together by
  // amount. A stable ID order breaks ties between identical purchases.
  rows.sort((a, b) => b.amount - a.amount || a.id.localeCompare(b.id));
  for (const tx of rows) {
    const amountCents = brlCents(tx);
    if (amountCents === null) {
      skipped.invalid++;
      continue;
    }
    if (tx.type === "CREDIT" && /^Pagamento recebido$/i.test(tx.description)) {
      skipped.payments++;
      continue;
    }
    const metadata = tx.creditCardMetadata;
    const pluggyBillId = metadata?.billId ?? null;
    const dueDate =
      (pluggyBillId && dueDates.get(pluggyBillId)) ??
      metadata?.billForecastDate;
    if (!dueDate) {
      skipped.withoutBill++;
      continue;
    }
    const billMonth = closingMonth(dueDate);
    // A saved entry follows the bank even into a bill before the start.
    if (billMonth < input.startBillMonth && !input.knownIds.has(tx.id)) {
      skipped.beforeStart++;
      continue;
    }

    const description = purchaseDescription(tx.description);
    entries.push({
      pluggyTransactionId: tx.id,
      pluggyBillId,
      status: tx.status,
      kind: tx.type === "DEBIT" ? "expense" : "income",
      amountCents,
      occurredOn: calendarDay(tx.date),
      billMonth,
      description,
      descriptionKey: sha256Hex(description),
      installment: installmentFor(
        tx,
        input.creditCardId,
        description,
        occurrences,
      ),
    });
  }
  return { entries, skipped };
}
