import { brl } from "@family-finance/domain";
import type { NormalizedImportRow } from "@family-finance/importers";
import { expect, it } from "vitest";
import { checkOfx, type AppBillEntry } from "./ofx-check";

function bank(
  sourceLine: number,
  occurredOn: string,
  cents = 1000,
): NormalizedImportRow {
  return {
    sourceLine,
    occurredOn,
    amount: brl(cents),
    kind: "expense",
    description: "Banco",
  };
}

function app(id: string, occurredOn: string, amountCents = 1000): AppBillEntry {
  return {
    id,
    occurredOn,
    amountCents,
    kind: "expense",
    description: "Manual",
    recordIds: [],
  };
}

const day = "2030-01-02";
const installment = { number: 2, count: 4 };

it("takes the nearest pair across the whole bill first, consuming each side once", () => {
  const earlier = bank(1, "2029-12-30");
  const nearest = bank(2, day);
  const entry = { ...app("one", day), recordIds: ["record"] };
  const tooFar = app("two", "2030-01-08");
  expect(checkOfx([earlier, nearest], [entry, tooFar])).toEqual({
    matched: [{ bank: nearest, app: entry }],
    onlyInBank: [earlier],
    onlyInApp: [tooFar],
    differentAmount: [],
  });
});

it("breaks equal-distance ties by statement line and app ID regardless of input order", () => {
  const first = bank(1, day);
  const second = bank(2, day);
  const a = app("a", "2030-01-01");
  const b = app("b", "2030-01-03");
  const pairs = [
    { bank: first, app: a },
    { bank: second, app: b },
  ];
  expect(checkOfx([second, first], [b, a]).matched).toEqual(pairs);
  expect(checkOfx([first, second], [a, b]).matched).toEqual(pairs);
});

it("reserves exact amounts five days apart before pairing a nearer ten-cent difference", () => {
  const exact = bank(2, "2029-12-28");
  const close = bank(1, day, 1010);
  const a = app("a", day);
  const b = app("b", "2030-01-07");
  expect(checkOfx([close, exact], [a, b])).toEqual({
    matched: [{ bank: exact, app: a }],
    differentAmount: [{ bank: close, app: b }],
    onlyInBank: [],
    onlyInApp: [],
  });
});

it("compares parcels by number and count even months apart, using dates only to rank them", () => {
  const row = { ...bank(1, day), installment };
  const far = { ...app("a", "2029-05-01"), installment };
  const near = { ...app("b", "2029-11-01"), installment };
  const different = { ...bank(2, day, 990), installment };
  expect(checkOfx([row, different], [far, near])).toEqual({
    matched: [{ bank: row, app: near }],
    differentAmount: [{ bank: different, app: far }],
    onlyInBank: [],
    onlyInApp: [],
  });
});

it.each([
  [bank(1, day), { ...app("a", day), kind: "income" as const }],
  [bank(1, day), app("a", "2030-01-08", 999)],
  [bank(1, day), app("a", day, 1011)],
  [bank(1, day), { ...app("a", day), installment }],
  [{ ...bank(1, day), installment }, app("a", day, 1005)],
  [
    { ...bank(1, day), installment },
    { ...app("a", day), installment: { number: 1, count: 4 } },
  ],
  [
    { ...bank(1, day), installment },
    { ...app("a", day, 999), installment: { number: 2, count: 5 } },
  ],
  [
    { ...bank(1, day), installment },
    { ...app("a", day, 989), installment },
  ],
] as const)(
  "leaves incompatible entries on opposite lists (case %#)",
  (row, entry) => {
    expect(checkOfx([row], [entry])).toEqual({
      matched: [],
      differentAmount: [],
      onlyInBank: [row],
      onlyInApp: [entry],
    });
  },
);

it("keeps repeated identical purchases separate, including excess bank rows", () => {
  const rows = [bank(1, day), bank(2, day), bank(3, day)];
  const entries = [app("b", day), app("a", day)];
  expect(checkOfx(rows, entries)).toEqual({
    matched: [
      { bank: rows[0], app: entries[1] },
      { bank: rows[1], app: entries[0] },
    ],
    onlyInBank: [rows[2]],
    onlyInApp: [],
    differentAmount: [],
  });
});
