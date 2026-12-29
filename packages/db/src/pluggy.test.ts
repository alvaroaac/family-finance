import { expect, it, vi } from "vitest";
import {
  getPluggyRecords,
  getPluggyCardRows,
  verifyPluggyRecords,
} from "./pluggy.js";
import type { AppSupabaseClient } from "./repositories.js";

it("pages all account records and the card's groups, parcels and transaction window in stable order", async () => {
  const queries: { table: string; filters: unknown[]; start: number }[] = [];
  const client = {
    from(table: string) {
      const filters: unknown[] = [];
      const query = {
        select: () => query,
        eq(column: string, value: string) {
          filters.push([column, value]);
          return query;
        },
        neq(column: string, value: string) {
          filters.push(["neq", column, value]);
          return query;
        },
        gte(column: string, value: string) {
          filters.push([column, value]);
          return query;
        },
        order(column: string) {
          filters.push(["order", column]);
          return query;
        },
        range(start: number, end: number) {
          queries.push({ table, filters, start });
          const data = Array.from(
            { length: Math.min(end + 1, 1003) - start },
            (_, n) => ({ id: String(n + start) }),
          );
          return Promise.resolve({ data, error: null });
        },
      };
      return query;
    },
  } as unknown as AppSupabaseClient;
  expect(await getPluggyRecords(client, "home", "bank")).toHaveLength(1003);
  const rows = await getPluggyCardRows(
    client,
    "home",
    "card",
    "bank",
    "2030-03-27",
  );
  for (const list of [rows.transactions, rows.groups, rows.installments])
    expect(list).toHaveLength(1003);
  const otherLinks = queries.filter((q) =>
    q.filters.some((f) => Array.isArray(f) && f[0] === "neq"),
  );
  expect(otherLinks.map((q) => q.start)).toEqual([0, 1000]);
  expect(otherLinks[0]?.filters).toEqual([
    ["household_id", "home"],
    ["neq", "pluggy_account_id", "bank"],
    ["state", "linked"],
    ["order", "id"],
  ]);
  for (const table of [
    "transactions",
    "installment_groups",
    "installments",
    "pluggy_records",
  ]) {
    const calls = queries.filter(
      (q) => q.table === table && !otherLinks.includes(q),
    );
    expect(calls.map((q) => q.start)).toEqual([0, 1000]);
    for (const call of calls) {
      expect(call.filters).toEqual([
        ["household_id", "home"],
        table === "pluggy_records"
          ? ["pluggy_account_id", "bank"]
          : ["credit_card_id", "card"],
        ...(table === "transactions" ? [["occurred_on", "2030-03-27"]] : []),
        ["order", "id"],
      ]);
    }
  }
});

it("uses the verification source and refuses missing or foreign ids before writing", async () => {
  const rpc = vi.fn().mockResolvedValue({ data: 1, error: null });
  const client = {
    rpc,
    from: () => {
      const query = {
        select: () => query,
        eq: () => query,
        in: () => query,
        order: () => query,
        range: async () => ({ data: [{ id: "local" }], error: null }),
      };
      return query;
    },
  } as unknown as AppSupabaseClient;
  await expect(
    verifyPluggyRecords(client, "home", ["local", "foreign"], "user"),
  ).rejects.toThrow();
  expect(rpc).not.toHaveBeenCalled();
  expect(await verifyPluggyRecords(client, "home", ["local"], "ofx")).toBe(1);
  expect(rpc).toHaveBeenCalledWith("pluggy_verify_records", {
    target_household_id: "home",
    record_ids: ["local"],
    source: "ofx",
  });
});
