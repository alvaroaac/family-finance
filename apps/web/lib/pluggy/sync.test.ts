import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { AppSupabaseClient } from "@family-finance/db";
import {
  loadCategorization,
  suggestCategories,
} from "../import-categorization";
import { categorizeCreations, syncWindowStart } from "./sync";
import type { Operation } from "./reconcile";
import type { BankEntry } from "./transform";

vi.mock("../import-categorization", () => ({
  loadCategorization: vi.fn(),
  suggestCategories: vi.fn(),
}));
const categorization = {
  categories: [],
  subcategories: [],
  catalog: { householdId: "home", categories: [], subcategories: [] },
  memoryEntries: [],
  sourceMappings: [],
};
beforeEach(() => {
  vi.mocked(loadCategorization).mockResolvedValue(categorization);
});
afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

it("takes two months off the later of the start and previous São Paulo calendar month", () => {
  vi.useFakeTimers().setSystemTime(new Date("2031-02-01T01:00:00Z"));
  expect(syncWindowStart("2030-04")).toBe("2030-10-01");
  expect(syncWindowStart("2031-01")).toBe("2030-11-01");
});

const context = {
  client: {} as AppSupabaseClient,
  householdId: "home",
  actorUserId: "actor",
};
function purchase(
  n: number,
): Extract<Operation, { type: "create_transaction" }> {
  const entry: BankEntry = {
    pluggyTransactionId: "tx-" + n,
    pluggyBillId: null,
    status: "PENDING",
    kind: "expense",
    amountCents: n + 40,
    occurredOn: "2030-04-01",
    billMonth: "2030-04",
    description: "Loja " + n,
    descriptionKey: "key-" + n,
    installment: null,
  };
  return {
    type: "create_transaction",
    entry,
    category: { categoryId: null, subcategoryId: null },
  };
}

it("categorizes only new expenses in serial batches of 50 distinct descriptions with one key and deadline", async () => {
  vi.useFakeTimers();
  const start = Date.now();
  const purchases = Array.from({ length: 51 }, (_, n) => purchase(n));
  const repeated = purchase(3);
  repeated.entry.pluggyTransactionId = "repeat";
  const refund = purchase(52);
  refund.entry.kind = "income";
  const parcel = (n: number) => ({
    ...purchase(53).entry,
    pluggyTransactionId: "parcel-" + n,
    installment: {
      number: n,
      count: 2,
      purchasedOn: "2030-04-01",
      planKey: "plan",
    },
  });
  const plan: Operation = {
    type: "create_plan",
    entries: [parcel(1), parcel(2)],
    totalAmountCents: 186,
    category: { categoryId: null, subcategoryId: null },
  };
  const operations: Operation[] = [
    ...purchases.slice(0, 20),
    repeated,
    ...purchases.slice(20),
    refund,
    plan,
    {
      type: "link_transaction",
      transactionId: "other",
      entry: purchase(55).entry,
    },
    { type: "add_parcel", groupId: "group", entry: parcel(2) },
  ];
  let active = 0;
  const choice = { categoryId: "cat", subcategoryId: null };
  vi.mocked(suggestCategories).mockImplementation(async ({ rows }) => {
    active++;
    await Promise.resolve();
    vi.advanceTimersByTime(1000);
    if (active > 1) throw new Error("parallel");
    active--;
    return new Map(rows.map((row) => [row.key, choice]));
  });
  await categorizeCreations(context, "run", operations);
  expect(loadCategorization).toHaveBeenCalledTimes(1);
  expect(loadCategorization).toHaveBeenCalledWith(
    context.client,
    "home",
    undefined,
    "expense",
  );
  expect(suggestCategories).toHaveBeenCalledTimes(2);
  const batches = vi
    .mocked(suggestCategories)
    .mock.calls.map(([batch]) => batch);
  for (const batch of batches)
    expect(batch).toMatchObject({
      categorization,
      householdId: "home",
      actorUserId: "actor",
      budgetKey: "run",
      deadlineMs: start + 60000,
    });
  expect(
    batches.map((b) => new Set(b.rows.map((r) => r.description)).size),
  ).toEqual([50, 2]);
  expect(batches[1]!.rows.map((r) => r.description)).toEqual([
    "Loja 50",
    "Loja 53",
  ]);
  for (const op of [...purchases, repeated, plan])
    expect(op.category).toEqual(choice);
  expect(refund.category.categoryId).toBeNull();
});

it("keeps failed batches uncategorized and still uses merchant memory after the time limit", async () => {
  vi.useFakeTimers();
  const rows = Array.from({ length: 101 }, (_, n) => purchase(n));
  vi.mocked(suggestCategories)
    .mockRejectedValueOnce(new Error())
    .mockImplementationOnce(async () => {
      vi.advanceTimersByTime(60000);
      return new Map();
    })
    .mockImplementationOnce(async ({ deadlineMs }) => {
      expect(deadlineMs).toBeLessThanOrEqual(Date.now());
      return new Map([["0", { categoryId: "known", subcategoryId: null }]]);
    });
  await categorizeCreations(context, "run", rows);
  expect(rows.map((r) => r.category.categoryId)).toEqual([
    ...Array.from({ length: 100 }, () => null),
    "known",
  ]);
});

it("leaves purchases uncategorized when the catalogue cannot be loaded", async () => {
  vi.mocked(loadCategorization).mockRejectedValue(new Error());
  const row = purchase(1);
  await categorizeCreations(context, "run", [row]);
  expect(row.category.categoryId).toBeNull();
  expect(suggestCategories).not.toHaveBeenCalled();
});

it("loads no catalogue when there is nothing to categorize", async () => {
  await categorizeCreations(context, "run", []);
  expect(loadCategorization).not.toHaveBeenCalled();
});
