import { normalizeDescription, sha256Hex } from "@family-finance/importers";
import { describe, expect, it } from "vitest";

import type { PluggyTransaction } from "./client";
import { openBillMonth, transformCardTransactions } from "./transform";

const forecast = "2031-01-01T00:00:00.000Z";
const purchaseDate = "2030-10-01T00:00:00Z";
const card = "test-card";

function row(
  id: string,
  overrides: Partial<NonNullable<PluggyTransaction>> = {},
): NonNullable<PluggyTransaction> {
  return {
    id,
    date: "2030-12-01T00:00:00Z",
    description: "Loja  Fictícia",
    amount: -17.896,
    currencyCode: "BRL",
    type: "DEBIT",
    status: "PENDING",
    creditCardMetadata: { billForecastDate: forecast },
    ...overrides,
  };
}

function transform(
  transactions: PluggyTransaction[],
  creditCardId = card,
  knownIds: string[] = [],
) {
  return transformCardTransactions({
    transactions,
    creditCardId,
    startBillMonth: "2030-12",
    knownIds: new Set(knownIds),
    bills: [
      { id: "closed", dueDate: "2031-02-01T00:00:00" },
      { id: "old", dueDate: "2030-12-15T12:00:00Z" },
    ],
  });
}

describe("transformCardTransactions", () => {
  it("uses type for direction, rounds absolute cents and hashes the normalized description", () => {
    const { entries } = transform([
      row("debit", { amountInAccountCurrency: 99 }),
      row("refund", { type: "CREDIT", status: "POSTED", amount: 2.234 }),
    ]);
    expect(entries).toContainEqual({
      pluggyTransactionId: "debit",
      pluggyBillId: null,
      status: "PENDING",
      kind: "expense",
      amountCents: 1790,
      occurredOn: "2030-12-01",
      billMonth: "2030-12",
      description: "Loja Fictícia",
      descriptionKey: sha256Hex(normalizeDescription("Loja  Fictícia")),
      installment: null,
    });
    expect(entries).toContainEqual(
      expect.objectContaining({
        pluggyTransactionId: "refund",
        kind: "income",
        amountCents: 223,
        status: "POSTED",
      }),
    );
  });

  it.each([
    ["2030-12-02T01:30:00.000Z", "2030-12-01"],
    ["2030-12-02T02:59:59.000Z", "2030-12-01"],
    ["2030-12-02T03:00:00.000Z", "2030-12-02"],
    ["2030-12-02T00:00:00.000Z", "2030-12-02"],
    ["2030-12-02", "2030-12-02"],
  ])("reads %s as the São Paulo day %s", (date, day) => {
    const { entries } = transform([
      row("single", { date }),
      row("parcel", {
        creditCardMetadata: {
          billForecastDate: forecast,
          installmentNumber: 1,
          totalInstallments: 2,
          purchaseDate: date,
        },
      }),
    ]);
    const entry = (id: string) =>
      entries.find((e) => e.pluggyTransactionId === id);
    expect(entry("single")?.occurredOn).toBe(day);
    expect(entry("parcel")?.installment?.purchasedOn).toBe(day);
  });

  it("keeps the refund of a parcel as a single credit outside the plan", () => {
    const creditCardMetadata = {
      billForecastDate: forecast,
      installmentNumber: 1,
      totalInstallments: 3,
      purchaseDate,
    };
    const purchase = row("b", { creditCardMetadata });
    const refund = row("a", { type: "CREDIT", creditCardMetadata });
    const alone = transform([purchase]).entries[0]!;
    expect(transform([refund, purchase]).entries).toEqual([
      expect.objectContaining({ kind: "income", installment: null }),
      alone,
    ]);
    expect(alone.installment).not.toBeNull();
  });

  it("requires the account amount for foreign purchases and rejects unusable amounts", () => {
    const { entries, skipped } = transform([
      row("converted", {
        currencyCode: "USD",
        amountInAccountCurrency: -7.125,
      }),
      row("missing", { currencyCode: "EUR" }),
      row("null", { currencyCode: "EUR", amountInAccountCurrency: null }),
      row("zero", { currencyCode: "EUR", amountInAccountCurrency: 0 }),
      row("zero-original", {
        currencyCode: "EUR",
        amount: 0,
        amountInAccountCurrency: 3,
      }),
      row("infinite", {
        currencyCode: "EUR",
        amountInAccountCurrency: Infinity,
      }),
      ...[0, 0.001, NaN, -Infinity].map((amount, i) =>
        row(String(i), { amount }),
      ),
    ]);
    expect(entries).toMatchObject([
      { pluggyTransactionId: "converted", amountCents: 713 },
    ]);
    expect(skipped.invalid).toBe(9);
  });

  it("skips only exact case-insensitive payment credits, even without a bill", () => {
    const { entries, skipped } = transform([
      row("payment", {
        type: "CREDIT",
        description: "PAGAMENTO recebido",
        creditCardMetadata: null,
      }),
      row("refund", {
        type: "CREDIT",
        description: "Pagamento recebido parcial",
      }),
      row("debit", { description: "Pagamento recebido" }),
    ]);
    expect(skipped).toEqual({
      payments: 1,
      beforeStart: 0,
      withoutBill: 0,
      invalid: 0,
    });
    expect(entries.map((entry) => entry.kind).sort()).toEqual([
      "expense",
      "income",
    ]);
  });

  it("prefers the named bill, falls back to the forecast and filters by closing month", () => {
    const { entries, skipped } = transform([
      row("posted", {
        status: "POSTED",
        creditCardMetadata: { billId: "closed", billForecastDate: forecast },
      }),
      row("pending", {
        creditCardMetadata: { billId: "unknown", billForecastDate: forecast },
      }),
      row("past", { creditCardMetadata: { billId: "old" } }),
      row("unknown", { creditCardMetadata: { billId: "absent" } }),
      row("none", { creditCardMetadata: undefined }),
    ]);
    expect(entries).toHaveLength(2);
    expect(entries).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          pluggyBillId: "closed",
          billMonth: "2031-01",
        }),
        expect.objectContaining({
          pluggyBillId: "unknown",
          billMonth: "2030-12",
        }),
      ]),
    );
    expect(skipped).toEqual({
      payments: 0,
      beforeStart: 1,
      withoutBill: 2,
      invalid: 0,
    });
  });
});

describe("openBillMonth", () => {
  it("keeps a saved entry that moved to a bill before the start", () => {
    const moved = ["known", "new"].map((id) =>
      row(id, { creditCardMetadata: { billId: "old" } }),
    );
    const { entries, skipped } = transform(moved, card, ["known"]);
    expect(entries).toMatchObject([
      { pluggyTransactionId: "known", billMonth: "2030-11" },
    ]);
    expect(skipped.beforeStart).toBe(1);
  });

  it("uses only the earliest pending forecast and crosses the year boundary", () => {
    const ignored = [
      row("closed", {
        status: "POSTED",
        creditCardMetadata: { billForecastDate: purchaseDate },
      }),
      row("missing", { creditCardMetadata: { billId: "closed" } }),
    ];
    expect(openBillMonth(ignored)).toBeNull();
    expect(
      openBillMonth([
        ...ignored,
        row("later", {
          creditCardMetadata: { billForecastDate: "2031-04-09T00:00:00Z" },
        }),
        row("earlier"),
      ]),
    ).toBe("2030-12");
  });
});

function parcel(
  id: string,
  number: number,
  count = 10,
  date: string | null = purchaseDate,
) {
  return row(id, {
    description: `Loja Fictícia - Parcela ${number}/${count}`,
    creditCardMetadata: {
      installmentNumber: number,
      totalInstallments: count,
      purchaseDate: date,
      billForecastDate: forecast,
    },
  });
}

describe("installments", () => {
  it.each([
    ["Loja  Fictícia - Parcela 3/10", "Loja Fictícia"],
    ["Pix no Crédito - Loja Fictícia - 3/10", "Pix no Crédito - Loja Fictícia"],
    ["Pix no Credito - 3/10", "Pix no Credito"],
    ["Loja Fictícia - 3/10", "Loja Fictícia - 3/10"],
  ])(
    "strips only OFX parcel suffixes in %s before hashing",
    (description, clean) => {
      const { entries } = transform([{ ...parcel("test", 3), description }]);
      expect(entries).toMatchObject([
        {
          description: clean,
          descriptionKey: sha256Hex(clean),
          installment: { number: 3, count: 10, purchasedOn: "2030-10-01" },
        },
      ]);
    },
  );

  it("falls back to the transaction date when purchaseDate is absent", () => {
    expect(
      transform([parcel("test", 2, 4, null)]).entries[0]?.installment
        ?.purchasedOn,
    ).toBe("2030-12-01");
  });

  it.each([
    [1, 1],
    [0, 5],
    [-1, 5],
    [6, 5],
    [1.5, 5],
    [2, 3.5],
  ])("treats %s/%s as a normal purchase", (number, count) => {
    expect(transform([parcel("test", number, count)]).entries).toMatchObject([
      { installment: null },
    ]);
  });

  it("assigns a stable occurrence per repeated parcel, even for partial plans", () => {
    const rows = [
      parcel("b4", 4),
      parcel("a3", 3),
      parcel("b3", 3),
      { ...parcel("a4", 4), description: "  Loja   Fictícia - Parcela 4/10" },
    ];
    const { entries } = transform(rows);
    expect(transform([...rows].reverse()).entries).toEqual(entries);
    const keys = Object.fromEntries(
      entries.map((entry) => [
        entry.pluggyTransactionId,
        entry.installment?.planKey,
      ]),
    );
    const group = [
      card,
      normalizeDescription("Loja  Fictícia"),
      "2030-10-01",
      10,
    ];
    expect(keys.a3).toBe(sha256Hex(JSON.stringify([...group, 1])));
    expect(keys.b3).toBe(sha256Hex(JSON.stringify([...group, 2])));
    expect(keys.a3).toBe(keys.a4);
    expect(keys.b3).toBe(keys.b4);
  });

  it("keeps the parcels of same-day purchases with different prices together", () => {
    const { entries } = transform([
      { ...parcel("a", 1, 3), amount: 50 },
      { ...parcel("b", 1, 3), amount: 100 },
      { ...parcel("c", 2, 3), amount: 100 },
      { ...parcel("d", 2, 3), amount: 50 },
    ]);
    const keys = Object.fromEntries(
      entries.map((entry) => [
        entry.pluggyTransactionId,
        entry.installment?.planKey,
      ]),
    );
    expect(keys.a).toBe(keys.d);
    expect(keys.b).toBe(keys.c);
    expect(keys.a).not.toBe(keys.b);
  });

  it("groups by card, normalized description, purchase date and count, independent of amount and ID", () => {
    const first = parcel("a", 1);
    const key = (tx: PluggyTransaction, creditCardId = card) =>
      transform([tx], creditCardId).entries[0]?.installment?.planKey;
    expect(key(first)).toBe(key({ ...parcel("b", 2), amount: 1.11 }));
    expect(key(first)).not.toBe(key(first, "other-card"));
    expect(key(first)).not.toBe(
      key({ ...first, description: "Outro Comércio" }),
    );
    expect(key(first)).not.toBe(
      key(parcel("a", 1, 10, "2030-10-02T00:00:00Z")),
    );
    expect(key(first)).not.toBe(key(parcel("a", 1, 5)));
  });
});
