import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import {
  nubankOfxFixture,
  ofxTransaction,
} from "../../../packages/importers/src/__fixtures__/nubank-ofx";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  findInstallmentPurchasesFiltered,
  findTransactionsFiltered,
  getCardPressure,
  getCardPressureForCard,
  getCardBillCharges,
  type AppSupabaseClient,
} from "@family-finance/db";
import { requireAuthorizedUser } from "../lib/auth";
import { suggestCategories } from "../lib/import-categorization";
import { listPluggyConflicts } from "../lib/pluggy/sync";
import type { PluggyTransaction } from "../lib/pluggy/client";
import {
  checkClosedBillAction as checkBill,
  connectPluggyAction,
  previewPluggySyncAction as preview,
  runPluggySyncAction as run,
  resolvePluggyConflictsAction as resolve,
  confirmSyncedEntryAction as confirm,
  deleteSyncedPlanAction as deletePlan,
} from "../app/(app)/cards/pluggy-actions";
import { createFakeSupabaseClient, FakeSupabaseStore } from "./fake-supabase";

vi.mock("../lib/auth", () => ({ requireAuthorizedUser: vi.fn() }));
vi.mock("../lib/supabase", () => ({
  createServerSupabaseClient: async () => client,
}));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));
vi.mock("../lib/import-categorization", () => ({ suggestCategories: vi.fn() }));

const home = randomUUID(),
  user = randomUUID(),
  card = randomUUID(),
  connection = randomUUID(),
  category = randomUUID(),
  itemId = randomUUID();
const scope = { household_id: home, credit_card_id: card };
const idle = { status: "idle" } as const;
const outdated = {
  ok: false,
  message: "Os lançamentos mudaram. Revise os conflitos de novo.",
};
const reconnect = "Reconecte o banco na Pluggy para continuar sincronizando.";
const env = {
  PLUGGY_CLIENT_ID: "fake",
  PLUGGY_CLIENT_SECRET: "test",
  PLUGGY_HOUSEHOLD_ID: home,
};
const item = {
  id: itemId,
  status: "UPDATED",
  executionStatus: "SUCCESS",
  lastUpdatedAt: "2030-07-01T14:00:00Z",
  consentExpiresAt: "2032-02-03",
  connector: { name: "Banco Inventado" },
};
const account = { type: "CREDIT", id: "credit" };
const choice = { categoryId: category, subcategoryId: null };
const tx = (
  id: string,
  amount = 23,
  extra: Partial<NonNullable<PluggyTransaction>> = {},
): NonNullable<PluggyTransaction> => ({
  id,
  amount,
  date: "2030-07-05",
  description: "Loja " + id,
  currencyCode: "BRL",
  type: "DEBIT",
  status: "PENDING",
  creditCardMetadata: { billForecastDate: "2030-08-10" },
  ...extra,
});
const parcel = (number: number, amount = 12) =>
  tx("parcel-" + number, amount, {
    description: "Oficina Fictícia",
    creditCardMetadata: {
      installmentNumber: number,
      totalInstallments: 3,
      purchaseDate: "2030-01-05",
      billForecastDate: number === 3 ? "2030-09-10" : "2030-08-10",
    },
  });
const manual = (
  amount_cents: number,
  occurred_on = "2030-07-06",
  kind = "expense",
) => ({
  ...scope,
  id: randomUUID(),
  amount_cents,
  occurred_on,
  kind,
  invoice_month: "2030-07",
  description: "Manual",
  category_id: category,
  responsibility_scope: "user",
  responsible_user_id: user,
});
function fixture() {
  const store = new FakeSupabaseStore({
    household_members: [{ household_id: home, user_id: user, is_active: true }],
    credit_cards: [{ household_id: home, id: card, closing_day: 20 }],
    categories: [{ household_id: home, id: category, is_active: true }],
    pluggy_connections: [
      {
        household_id: home,
        id: connection,
        item_id: itemId,
        sync_run_id: null,
      },
    ],
    pluggy_accounts: [
      {
        ...scope,
        id: randomUUID(),
        connection_id: connection,
        pluggy_account_id: account.id,
        start_bill_month: "2030-07",
      },
    ],
  });
  const fake = createFakeSupabaseClient(store);
  const api = {
    rows: [] as PluggyTransaction[],
    item: { ...item },
    accounts: [account],
    failure: "",
  };
  const events: string[] = [];
  const fetch = vi.fn(async (url: URL) => {
    const path = url.pathname;
    events.push(path);
    if (
      path === api.failure ||
      (api.failure === "page2" && url.searchParams.has("after"))
    )
      return Response.json({ code: "FAIL" }, { status: 404 });
    switch (path) {
      case "/auth":
        return Response.json({ apiKey: "fake" });
      case "/accounts":
        return Response.json({ results: api.accounts });
      case "/bills":
        return Response.json({ results: [] });
      case "/items/" + itemId:
        return Response.json(api.item);
      case "/v2/transactions":
        return Response.json({
          results: api.rows,
          next: api.failure === "page2" ? "?after=x" : null,
        });
      default:
        throw new Error("Unexpected request");
    }
  });
  vi.stubGlobal("fetch", fetch);
  const rpc = vi.fn((name: string, args: Record<string, unknown>) => {
    events.push(name);
    return fake.rpc(name, args);
  });
  const auth = {
    getUser: vi.fn(async () => ({
      data: { user: { id: user } as { id: string } | null },
      error: null,
    })),
  };
  const client = {
    ...fake,
    rpc,
    auth,
    from: (name: string) => {
      events.push(name);
      return fake.from(name);
    },
  } as unknown as AppSupabaseClient;
  return { store, client, api, auth, events, fetch, rpc };
}
let f: ReturnType<typeof fixture>, client: AppSupabaseClient;
const table = (name: string) => f.store.table(name);
const records = () => table("pluggy_records");
const conflicts = () => listPluggyConflicts(client, home, connection);
const purchases = () => findInstallmentPurchasesFiltered(client, home);
const ledger = async () =>
  (await findTransactionsFiltered(client, home, {})).rows;
function connect(id: string = itemId, cardId: string = card) {
  const form = new FormData();
  form.set("itemId", id);
  form.set("creditCardId", cardId);
  return connectPluggyAction(idle, form);
}
function disconnect() {
  table("pluggy_connections").length = 0;
  table("pluggy_accounts").length = 0;
}
function seedPlan(numbers: number[]) {
  const id = randomUUID();
  table("installment_groups").push({
    ...scope,
    id,
    purchased_on: "2030-01-06",
    installment_count: 3,
    total_amount_cents: 3600,
    description: "Manual",
  });
  for (const number of numbers)
    table("installments").push({
      ...scope,
      id: randomUUID(),
      installment_group_id: id,
      installment_count: 3,
      number,
      amount_cents: 1200,
      due_month: "2030-07",
    });
  return id;
}
beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.useFakeTimers().setSystemTime(new Date("2030-07-12T10:00:00Z"));
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.invalid");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "fake");
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  vi.mocked(requireAuthorizedUser).mockResolvedValue({
    userId: user,
    householdId: home,
    email: "test@example.invalid",
  });
  f = fixture();
  client = f.client;
  vi.mocked(suggestCategories).mockImplementation(async ({ rows }) => {
    f.events.push("categories");
    return new Map(rows.map((row) => [row.key, choice]));
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

it.each([0, 2])("rejects %i credit accounts", async (n) => {
  disconnect();
  f.api.accounts = Array.from({ length: n }, () => account);
  expect(await connect()).toEqual({
    status: "error",
    message: "Essa conexão precisa ter exatamente um cartão de crédito.",
  });
  expect(f.rpc).not.toHaveBeenCalled();
});
it("rejects invalid or unknown items", async () => {
  disconnect();
  f.api.failure = "/items/" + itemId;
  for (const id of [" ", itemId])
    expect(await connect(id)).toEqual({
      status: "error",
      message: "Conexão não encontrada na Pluggy. Confira o ID.",
    });
  expect(f.rpc).not.toHaveBeenCalled();
});
it.each([true, false])(
  "connects at the open forecast or current card month (pending %s)",
  async (pending) => {
    disconnect();
    f.api.accounts.push({ id: "checking", type: "BANK" });
    f.api.rows = [
      tx("future", 10, {
        status: pending ? "PENDING" : "POSTED",
        creditCardMetadata: { billForecastDate: "2030-10-10" },
      }),
    ];
    expect(await connect()).toMatchObject({ status: "success" });
    expect(table("pluggy_accounts")).toMatchObject([
      {
        ...scope,
        start_bill_month: pending ? "2030-09" : "2030-07",
        pluggy_account_id: "credit",
      },
    ]);
    expect(table("pluggy_connections")).toMatchObject([
      { item_id: itemId, bank_name: item.connector.name, owner_user_id: user },
    ]);
  },
);

it("previews net bills and grouped counts, locks before reads, saves once and replays cleanly", async () => {
  const linked = manual(2300);
  table("transactions").push(
    linked,
    manual(4000, undefined, "income"),
    manual(9000, undefined, "transfer"),
    manual(4501),
  );
  f.api.rows = [
    tx("single"),
    tx("held", 45),
    tx("credit", 80, { type: "CREDIT" }),
    parcel(2),
    parcel(3),
    tx("payment", 10, { type: "CREDIT", description: "Pagamento recebido" }),
    tx("unknown", 2, { creditCardMetadata: null }),
    null,
  ];
  const summary = {
    created: 2,
    linked: 1,
    updated: 0,
    removed: 0,
    conflicts: 1,
    refunds: 1,
    skippedPayments: 1,
    withoutBill: 1,
    invalid: 1,
  };
  expect(await preview(connection)).toEqual({
    ok: true,
    value: {
      ...summary,
      bills: [
        { month: "2030-07", bankCents: 0, appCents: 2801 },
        { month: "2030-08", bankCents: 1200, appCents: 0 },
      ],
    },
  });
  expect(f.rpc).not.toHaveBeenCalled();
  expect(suggestCategories).not.toHaveBeenCalled();
  expect(records()).toHaveLength(0);
  expect(table("transactions")).toHaveLength(4);
  f.events.length = 0;
  expect(await run(connection)).toEqual({ ok: true, value: summary });
  const lock = f.events.indexOf("pluggy_begin_sync");
  for (const step of [
    "/auth",
    "transactions",
    "pluggy_records",
    "installments",
    "installment_groups",
  ])
    expect(f.events.indexOf(step)).toBeGreaterThan(lock);
  expect(f.events.slice(-2)).toEqual(["categories", "pluggy_apply_sync"]);
  const apply = f.rpc.mock.calls.at(-1)![1];
  expect(apply.payload).toMatchObject({
    complete: true,
    bankUpdatedAt: item.lastUpdatedAt,
    consentExpiresAt: item.consentExpiresAt,
  });
  expect(suggestCategories).toHaveBeenCalledWith(
    expect.objectContaining({
      actorUserId: user,
      budgetKey: apply.target_run_id,
      rows: [expect.objectContaining({ amountCents: 1200 })],
    }),
  );
  expect(
    f.fetch.mock.calls
      .find(([url]) => url.pathname === "/v2/transactions")![0]
      .searchParams.get("dateFrom"),
  ).toBe("2030-04-26");
  expect(await purchases()).toMatchObject([
    {
      totalAmountCents: 3600,
      categoryId: category,
      sync: {
        createdBySync: true,
        verified: false,
        bankOccurredOn: null,
        bankAmountCents: null,
      },
    },
  ]);
  expect((await ledger()).find((t) => t.id === linked.id)?.sync).toMatchObject({
    verified: true,
    createdBySync: false,
    bankOccurredOn: null,
  });
  expect(table("transactions").at(-1)).toMatchObject({
    category_id: null,
    kind: "income",
  });
  expect(await run(connection)).toEqual({
    ok: true,
    value: { ...summary, created: 0, linked: 0 },
  });
  expect(f.rpc.mock.calls.at(-1)![1].payload).toMatchObject({ operations: [] });
  expect(table("installments")).toHaveLength(2);
  expect(table("pluggy_connections")[0]).toMatchObject({
    last_error: null,
    sync_run_id: null,
    last_synced_at: expect.any(String),
    activated_at: expect.any(String),
  });
});

it.each(["/auth", "/items", "/bills", "page2"])(
  "releases lock and applies nothing on failure at %s",
  async (failure) => {
    f.api.rows = [tx("safe")];
    await run(connection);
    f.rpc.mockClear();
    f.api.rows = [tx("partial", 16)];
    f.api.failure = failure === "/items" ? "/items/" + itemId : failure;
    expect(await run(connection)).toMatchObject({ ok: false });
    expect(f.rpc.mock.calls.map(([name]) => name)).toEqual([
      "pluggy_begin_sync",
      "pluggy_fail_sync",
    ]);
    expect(table("pluggy_connections")[0]).toMatchObject({
      sync_run_id: null,
      last_error: expect.stringMatching(/^[A-Z_]{1,32}$/),
    });
    expect(records().map((r) => r.pluggy_transaction_id)).toEqual(["safe"]);
  },
);

it("rolls back a failed apply, releases the lock and does not leak errors", async () => {
  f.api.rows = [tx("new"), parcel(1)];
  vi.mocked(suggestCategories).mockImplementationOnce(
    async ({ rows }) =>
      new Map([[rows.at(-1)!.key, { ...choice, categoryId: randomUUID() }]]),
  );
  expect(await run(connection)).toEqual({
    ok: false,
    message: "Não foi possível sincronizar o cartão.",
  });
  expect(f.rpc.mock.calls.map(([name]) => name)).toEqual([
    "pluggy_begin_sync",
    "pluggy_apply_sync",
    "pluggy_fail_sync",
  ]);
  expect(records()).toEqual([]);
  expect(table("transactions")).toEqual([]);
  expect(table("installment_groups")).toEqual([]);
});
it.each([
  ["LOGIN_ERROR", "SUCCESS"],
  ["WAITING_USER_INPUT", "SUCCESS"],
  ["OUTDATED", "SUCCESS"],
  ["UPDATED", "ERROR"],
  ["UPDATING", "WAITING_USER_INPUT"],
  ["UPDATED", "INVALID_CREDENTIALS"],
])(
  "asks for reconnection on %s / %s even if cleanup fails",
  async (status, executionStatus) => {
    Object.assign(f.api.item, { status, executionStatus });
    f.rpc
      .mockImplementationOnce(createFakeSupabaseClient(f.store).rpc)
      .mockRejectedValueOnce(new Error("private"));
    expect(await run(connection)).toEqual({ ok: false, message: reconnect });
    expect(f.rpc.mock.calls.at(-1)?.[0]).toBe("pluggy_fail_sync");
    expect(await preview(connection)).toEqual({
      ok: false,
      message: reconnect,
    });
  },
);
it("allows an updating item and saves uncategorized on a suggestion failure", async () => {
  Object.assign(f.api.item, {
    status: "UPDATING",
    executionStatus: "DOWNLOADING",
  });
  f.api.rows = [tx("safe")];
  vi.mocked(suggestCategories).mockRejectedValueOnce(new Error());
  expect(await run(connection)).toMatchObject({
    ok: true,
    value: { created: 1 },
  });
  expect(table("transactions")[0]).toMatchObject({ category_id: null });
});
it("removes nothing while the bank is still refreshing", async () => {
  f.api.rows = [tx("kept")];
  await run(connection);
  f.api.rows = [];
  f.api.item.status = "UPDATING";
  expect(await preview(connection)).toMatchObject({ value: { removed: 0 } });
  expect(await run(connection)).toMatchObject({ value: { removed: 0 } });
  expect(table("transactions")).toHaveLength(1);
  expect(records()).toMatchObject([{ missing_since: null }]);
  f.api.item.status = "UPDATED";
  expect(await run(connection)).toMatchObject({ value: { removed: 1 } });
  expect(table("transactions")).toHaveLength(0);
});
it("refuses a busy connection without a fetch or releasing another run", async () => {
  Object.assign(table("pluggy_connections")[0]!, {
    sync_run_id: randomUUID(),
    sync_started_at: new Date().toISOString(),
  });
  expect(await run(connection)).toEqual({
    ok: false,
    message: "Já existe uma sincronização em andamento.",
  });
  expect(f.fetch).not.toHaveBeenCalled();
  expect(f.rpc).toHaveBeenCalledTimes(1);
});
it("protects skipped IDs and suppresses all missing operations on malformed input", async () => {
  f.api.rows = [tx("vanish"), tx("skipped")];
  await run(connection);
  f.api.rows = [null, tx("skipped", 23, { creditCardMetadata: null })];
  expect(await run(connection)).toMatchObject({
    ok: true,
    value: { removed: 0, invalid: 1 },
  });
  expect(f.rpc.mock.calls.at(-1)![1].payload).toMatchObject({
    complete: true,
    operations: [],
  });
  f.api.rows.shift();
  expect(await run(connection)).toMatchObject({
    ok: true,
    value: { removed: 1 },
  });
  expect(records()).toMatchObject([
    { pluggy_transaction_id: "skipped", missing_since: null },
  ]);
});
it("previews only eligible removals, keeps edits, verified and claimed entries, and clears vanished holds", async () => {
  f.api.rows = [
    tx("a"),
    tx("b", 26),
    tx("c", 28),
    tx("d", 32),
    tx("e", 33),
    parcel(2),
    parcel(3),
  ];
  table("transactions").push(manual(3301));
  await run(connection);
  const created = table("transactions").find((t) => t.amount_cents === 2600)!;
  Object.assign(created, { amount_cents: 3100, occurred_on: "2030-07-07" });
  const record = records().find((r) => r.pluggy_transaction_id === "c")!;
  expect(await confirm([String(record.id)])).toMatchObject({
    status: "success",
  });
  table("import_item_claims").push({
    id: randomUUID(),
    household_id: home,
    transaction_id: records().find((r) => r.pluggy_transaction_id === "d")!
      .transaction_id,
  });
  table("installments")[0]!.description = "Alterada";
  f.api.rows = [];
  expect(await preview(connection)).toMatchObject({
    ok: true,
    value: { removed: 2, conflicts: 0 },
  });
  expect(await run(connection)).toMatchObject({
    ok: true,
    value: { removed: 2, conflicts: 0 },
  });
  expect((await ledger()).find((t) => t.id === created.id)?.sync).toMatchObject(
    {
      bankAmountCents: 2600,
      bankOccurredOn: "2030-07-05",
      missing: true,
      createdBySync: true,
    },
  );
  expect(await purchases()).toMatchObject([{ sync: { missing: true } }]);
});
it("counts plan updates once and ID-only replacements zero, preserves user edits", async () => {
  f.api.rows = [tx("old"), parcel(2), parcel(3)];
  await run(connection);
  table("transactions")[0]!.amount_cents = 3333;
  f.api.rows = [
    tx("replacement", 23, { description: "Loja old" }),
    parcel(2, 14),
    parcel(3, 13),
  ];
  expect(await preview(connection)).toMatchObject({
    ok: true,
    value: { updated: 1 },
  });
  expect(await run(connection)).toMatchObject({
    ok: true,
    value: { updated: 1 },
  });
  expect(table("transactions")[0]!.amount_cents).toBe(3333);
  expect(await purchases()).toMatchObject([{ totalAmountCents: 4050 }]);
  f.api.rows[0] = tx("replacement", 25, { date: "2030-07-08" });
  expect(await run(connection)).toMatchObject({
    ok: true,
    value: { updated: 1 },
  });
  expect((await ledger())[0]?.sync).toMatchObject({
    bankAmountCents: 2500,
    bankOccurredOn: null,
  });
});

it("groups held purchases, reloads candidates, refuses stale choices and resolves all single actions offline", async () => {
  const one = manual(2301),
    two = manual(3101),
    three = manual(4101);
  table("transactions").push(one, two, three);
  f.api.rows = [tx("link"), tx("keep", 31), tx("delete", 41)];
  expect(await run(connection)).toMatchObject({ value: { conflicts: 3 } });
  f.fetch.mockClear();
  const candidate = { id: one.id, type: "transaction" as const };
  expect(await conflicts()).toContainEqual(
    expect.objectContaining({
      key: "link",
      amountCents: 2300,
      candidates: [
        {
          ...candidate,
          description: "Manual",
          amountCents: 2301,
          occurredOn: one.occurred_on,
        },
      ],
    }),
  );
  table("transactions").shift();
  expect((await conflicts()).find((c) => c.key === "link")?.candidates).toEqual(
    [],
  );
  const decisions = [
    { key: "keep", action: "keep" },
    { key: "delete", action: "delete" },
    { key: "link", action: "link", candidate },
  ] as const;
  expect(await resolve(connection, [...decisions])).toEqual(outdated);
  expect(records().every((r) => r.state === "conflict")).toBe(true);
  table("transactions").push(one);
  const previous = table("pluggy_connections")[0]!.last_synced_at;
  vi.advanceTimersByTime(10000);
  expect(await resolve(connection, [...decisions])).toEqual({
    ok: true,
    value: { resolved: 3 },
  });
  expect(f.rpc.mock.calls.at(-1)![1].payload).toMatchObject({
    complete: false,
  });
  expect(table("pluggy_connections")[0]!.last_synced_at).toBe(previous);
  expect(f.fetch).not.toHaveBeenCalled();
  expect(
    records().find((r) => r.pluggy_transaction_id === "link"),
  ).toMatchObject({ verified_by: "link", held_description: null });
  expect((await ledger()).find((t) => t.id === one.id)?.sync).toMatchObject({
    bankAmountCents: 2300,
    bankOccurredOn: null,
  });
  expect(table("transactions").at(-1)).toMatchObject({
    category_id: category,
    description: "Loja keep",
  });
  expect(
    records().find((r) => r.pluggy_transaction_id === "delete"),
  ).toMatchObject({ state: "dismissed", held_description: null });
  expect(await run(connection)).toMatchObject({
    value: { created: 0, conflicts: 0 },
  });
});
it("rejects competing decisions for the same typed transaction", async () => {
  const typed = manual(2300);
  table("transactions").push(typed);
  f.api.rows = [tx("a"), tx("b")];
  await run(connection);
  expect(
    await resolve(
      connection,
      ["a", "b"].map((key) => ({
        key,
        action: "link",
        candidate: { type: "transaction", id: typed.id },
      })),
    ),
  ).toEqual(outdated);
  expect(f.rpc.mock.calls.at(-1)?.[0]).toBe("pluggy_fail_sync");
  expect(records().every((r) => r.state === "conflict")).toBe(true);
});
it.each(["convert", "plan", "keep"] as const)(
  "resolves an older grouped conflict via %s",
  async (mode) => {
    const typed = manual(3600, "2029-12-31");
    table("transactions").push(typed);
    const id = seedPlan([2, 3]);
    f.api.rows = [parcel(3), parcel(2)];
    expect(await run(connection)).toMatchObject({ value: { conflicts: 1 } });
    const [group] = await conflicts();
    expect(group).toMatchObject({
      description: "Oficina Fictícia",
      amountCents: 3600,
      occurredOn: "2030-01-05",
      installmentCount: 3,
    });
    expect(group!.candidates.map((c) => c.type)).toEqual(["plan", "convert"]);
    const decision =
      mode === "keep"
        ? { action: "keep" as const }
        : {
            action: "link" as const,
            candidate: { type: mode, id: mode === "plan" ? id : typed.id },
          };
    expect(
      await resolve(connection, [{ key: group!.key, ...decision }]),
    ).toEqual({ ok: true, value: { resolved: 1 } });
    expect(
      records().every(
        (r) =>
          r.held_description === null &&
          r.verified_by === (mode === "keep" ? null : "link"),
      ),
    ).toBe(true);
    expect(table("transactions")).toHaveLength(mode === "convert" ? 0 : 1);
    expect(table("installment_groups")).toHaveLength(mode === "plan" ? 1 : 2);
    if (mode === "convert")
      expect(table("installment_groups").at(-1)).toMatchObject({
        description: "Manual",
        responsible_user_id: user,
        category_id: category,
      });
    if (mode === "keep")
      expect(table("installment_groups").at(-1)).toMatchObject({
        category_id: category,
      });
    expect(await deletePlan(id)).toMatchObject({ status: "error" });
  },
);
it("keeps later held parcels on a living plan, verifies any parcel and deletes sync-created plans permanently", async () => {
  f.api.rows = [parcel(1), parcel(2), parcel(3)];
  await run(connection);
  const [group] = await purchases();
  const ids = group!.sync!.recordIds;
  expect(await confirm([ids[0]!])).toMatchObject({ status: "success" });
  expect((await purchases())[0]!.sync?.verified).toBe(true);
  // Two held records with one existing unlinked number and one missing number.
  for (const r of records().filter((r) => r.installment_number !== 1))
    Object.assign(r, {
      state: "conflict",
      held_description: "Oficina Fictícia",
      installment_id: null,
      applied_occurred_on: null,
    });
  table("installments").pop();
  const [held] = await conflicts();
  expect(
    await resolve(connection, [{ key: held!.key, action: "keep" }]),
  ).toMatchObject({ ok: true });
  expect(
    (
      f.rpc.mock.calls.at(-1)![1].payload as { operations: { type: string }[] }
    ).operations.map((op) => op.type),
  ).toEqual(["link_parcel", "add_parcel"]);
  expect(await deletePlan(group!.id)).toMatchObject({ status: "success" });
  expect(table("installments")).toHaveLength(0);
  expect(await run(connection)).toMatchObject({
    value: { created: 0, conflicts: 0 },
  });
});
it("explains that an imported plan cannot be deleted and keeps it", async () => {
  f.api.rows = [parcel(1)];
  await run(connection);
  const [group] = await purchases();
  table("import_item_claims").push({
    household_id: home,
    id: randomUUID(),
    installment_group_id: group!.id,
  });
  expect(await deletePlan(group!.id)).toEqual({
    status: "error",
    message:
      "Essa compra também veio de uma fatura importada e não pode ser excluída aqui.",
  });
  expect(await purchases()).toHaveLength(1);
  expect(records()).toMatchObject([{ state: "linked" }]);
});
it("explains when a held parcel is already in the app, and lets the user delete it", async () => {
  f.api.rows = [parcel(1), parcel(2)];
  await run(connection);
  const second = records().find((r) => r.installment_number === 2)!;
  records().push({
    ...second,
    id: randomUUID(),
    pluggy_transaction_id: "parcel-2-again",
    state: "conflict",
    held_description: "Oficina Fictícia",
    installment_id: null,
    applied_occurred_on: null,
    missing_since: null,
  });
  const key = (await conflicts())[0]!.key;
  expect(await resolve(connection, [{ key, action: "keep" }])).toEqual({
    ok: false,
    message:
      "Uma das parcelas já existe no app. Escolha excluir a cobrança repetida.",
  });
  expect(table("installments")).toHaveLength(2);
  expect(await resolve(connection, [{ key, action: "delete" }])).toMatchObject({
    ok: true,
  });
  expect(await conflicts()).toHaveLength(0);
  expect(table("installments")).toHaveLength(2);
});
it("links a returned purchase to the entry its old charge still holds", async () => {
  f.api.rows = [tx("old")];
  await run(connection);
  const old = records()[0]!;
  await confirm([String(old.id)]);
  f.api.rows = [];
  await run(connection);
  expect(records()).toMatchObject([{ missing_since: expect.any(String) }]);
  f.api.rows = [tx("again", 23, { description: "Loja old" })];
  expect(await run(connection)).toMatchObject({ value: { conflicts: 1 } });
  const candidate = {
    id: String(old.transaction_id),
    type: "transaction" as const,
  };
  expect(await conflicts()).toMatchObject([{ candidates: [candidate] }]);
  expect(
    await resolve(connection, [{ key: "again", action: "link", candidate }]),
  ).toMatchObject({ ok: true });
  expect(table("transactions")).toHaveLength(1);
  expect(records()).toMatchObject([
    {
      pluggy_transaction_id: "again",
      state: "linked",
      transaction_id: old.transaction_id,
    },
  ]);
});
it("follows a saved entry into a bill before the start instead of removing it", async () => {
  f.api.rows = [tx("moved")];
  await run(connection);
  f.api.rows = [
    tx("moved", 23, { creditCardMetadata: { billForecastDate: "2030-07-10" } }),
    tx("too-old", 24, {
      creditCardMetadata: { billForecastDate: "2030-07-10" },
    }),
  ];
  expect(await run(connection)).toMatchObject({
    value: { created: 0, updated: 1, removed: 0 },
  });
  expect(table("transactions")).toMatchObject([{ invoice_month: "2030-06" }]);
});
it("gives a returned parcel back the installment its old charge still holds", async () => {
  f.api.rows = [parcel(1), parcel(2)];
  await run(connection);
  const old = records().find((r) => r.installment_number === 2)!;
  old.missing_since = "2030-07-11T10:00:00Z";
  records().push({
    ...old,
    id: randomUUID(),
    pluggy_transaction_id: "parcel-2-again",
    state: "conflict",
    held_description: "Oficina Fictícia",
    installment_id: null,
    applied_occurred_on: null,
    missing_since: null,
  });
  const key = (await conflicts())[0]!.key;
  expect(await resolve(connection, [{ key, action: "keep" }])).toMatchObject({
    ok: true,
  });
  expect(table("installments")).toHaveLength(2);
  expect(records().map((r) => r.id)).not.toContain(old.id);
  expect(
    records().find((r) => r.pluggy_transaction_id === "parcel-2-again"),
  ).toMatchObject({
    state: "linked",
    installment_id: old.installment_id,
    applied_occurred_on: old.applied_occurred_on,
  });
});
it("keeps syncing a parcel whose installment data changes, and previews it as unchanged", async () => {
  f.api.rows = [parcel(1), parcel(2)];
  await run(connection);
  const plan = records().map((r) => [r.plan_key, r.installment_number]);
  const lost = tx("parcel-2", 14, { description: "Oficina Fictícia" });
  f.api.rows = [parcel(1), lost];
  expect(await run(connection)).toMatchObject({ value: { updated: 1 } });
  expect(records().map((r) => [r.plan_key, r.installment_number])).toEqual(
    plan,
  );
  const unchanged = { value: { created: 0, updated: 0, conflicts: 0 } };
  expect(await preview(connection)).toMatchObject(unchanged);
  expect(await run(connection)).toMatchObject(unchanged);
  // Re-issued with a new ID and another purchase date: only the ID changes.
  const moved = parcel(1);
  moved.id = "parcel-1-again";
  moved.creditCardMetadata!.purchaseDate = "2030-01-07";
  f.api.rows = [moved, lost];
  const shown = await preview(connection);
  expect(shown).toMatchObject(unchanged);
  expect(await run(connection)).toMatchObject(unchanged);
  expect(records().map((r) => r.pluggy_transaction_id)).toContain(
    "parcel-1-again",
  );
});

async function expectAllDenied() {
  const results = await Promise.all([
    connect(),
    preview(connection),
    run(connection),
    resolve(connection, [{ key: "x", action: "keep" }]),
    confirm([randomUUID()]),
    deletePlan(randomUUID()),
    checkBill(connection, "2030-06", upload()),
  ]);
  for (const result of results)
    expect("ok" in result ? result.ok : result.status === "success").toBe(
      false,
    );
  expect(f.fetch).not.toHaveBeenCalled();
  expect(f.rpc).not.toHaveBeenCalled();
}
it.each([...Object.keys(env), "foreign", "signed-out", "inactive"])(
  "refuses all actions with %s",
  async (condition) => {
    if (condition === "foreign")
      vi.stubEnv("PLUGGY_HOUSEHOLD_ID", randomUUID());
    else if (condition === "signed-out")
      f.auth.getUser.mockResolvedValue({ data: { user: null }, error: null });
    else if (condition === "inactive")
      table("household_members")[0]!.is_active = false;
    else vi.stubEnv(condition, " ");
    await expectAllDenied();
  },
);
it("checks actual ownership and validates action inputs before contacting Pluggy", async () => {
  const other = randomUUID();
  table("credit_cards")[0]!.household_id = other;
  table("pluggy_connections")[0]!.household_id = other;
  const id = randomUUID();
  records().push({ id, household_id: other });
  table("installment_groups").push({ id, household_id: other });
  await expectAllDenied();
  expect(await confirm([id])).toMatchObject({ status: "error" });
  expect(await deletePlan(id)).toMatchObject({ status: "error" });
  expect(await preview("bad")).toMatchObject({ ok: false });
  expect(await resolve(connection, [])).toMatchObject({ ok: false });
  expect(await confirm([])).toMatchObject({ status: "error" });
  expect(f.rpc).not.toHaveBeenCalled();
});
it("includes all net charges and excludes transfers across all pressure and invoice reads", async () => {
  table("transactions").push(
    ...Array.from({ length: 1001 }, () => manual(1)),
    manual(2000, undefined, "income"),
    manual(800, undefined, "transfer"),
  );
  expect((await getCardPressure(client, home, "2030-07")).totalCents).toBe(
    -999,
  );
  expect(
    (await getCardPressureForCard(client, home, card, "2030-07")).totalCents,
  ).toBe(-999);
  expect(await getCardBillCharges(client, home, card, "2030-07")).toBe(-999);
});

it("counts multiple linked parcels once and excludes a partially linked plan from new candidates", async () => {
  seedPlan([1, 2, 3]);
  f.api.rows = [parcel(1), parcel(2)];
  expect(await preview(connection)).toMatchObject({
    value: { created: 0, linked: 1 },
  });
  expect(await run(connection)).toMatchObject({
    value: { created: 0, linked: 1 },
  });
  f.api.rows.push({
    ...parcel(3),
    id: "unrelated",
    description: "Outra compra",
  });
  expect(await run(connection)).toMatchObject({
    value: { created: 1, linked: 0 },
  });
  expect(table("installment_groups")).toHaveLength(2);
  expect(
    (await purchases()).find((p) => p.description === "Manual")?.sync,
  ).toMatchObject({
    verified: true,
    createdBySync: false,
    bankOccurredOn: null,
  });
});

it("does not re-use a transaction moved from a different connected card", async () => {
  const moved = manual(2300);
  table("transactions").push(moved);
  records().push({
    id: randomUUID(),
    household_id: home,
    pluggy_account_id: "other-account",
    pluggy_transaction_id: "other-charge",
    transaction_id: moved.id,
    state: "linked",
  });
  f.api.rows = [tx("new")];
  expect(await run(connection)).toMatchObject({
    ok: true,
    value: { linked: 0, created: 1 },
  });
});

it("refuses a convert and a single link competing for the same transaction", async () => {
  const typed = manual(3600, "2030-01-05");
  table("transactions").push(typed);
  f.api.rows = [
    parcel(2),
    parcel(3),
    tx("single", 36, { date: typed.occurred_on }),
  ];
  expect(await run(connection)).toMatchObject({ value: { conflicts: 2 } });
  const plan = (await conflicts()).find((c) => c.installmentCount === 3)!;
  expect(
    await resolve(connection, [
      {
        key: plan.key,
        action: "link",
        candidate: { type: "convert", id: typed.id },
      },
      {
        key: "single",
        action: "link",
        candidate: { type: "transaction", id: typed.id },
      },
    ]),
  ).toEqual(outdated);
  expect(table("transactions")).toHaveLength(1);
  expect(table("installment_groups")).toHaveLength(0);
});

it("fails the run and never applies when reading the app snapshot fails", async () => {
  const from = client.from.bind(client);
  vi.spyOn(client, "from").mockImplementation((name) => {
    if (name === "pluggy_records") throw new Error("private");
    return from(name);
  });
  expect(await run(connection)).toEqual({
    ok: false,
    message: "Não foi possível sincronizar o cartão.",
  });
  expect(f.rpc.mock.calls.map(([name]) => name)).toEqual([
    "pluggy_begin_sync",
    "pluggy_fail_sync",
  ]);
});

it("checks the linked card and mapping even for a valid household connection", async () => {
  table("pluggy_accounts")[0]!.household_id = randomUUID();
  expect(await run(connection)).toMatchObject({ ok: false });
  table("pluggy_accounts")[0]!.household_id = home;
  table("credit_cards")[0]!.household_id = randomUUID();
  expect(await preview(connection)).toMatchObject({ ok: false });
  expect(f.fetch).not.toHaveBeenCalled();
  expect(f.rpc).not.toHaveBeenCalled();
});

it("handles a closed current calendar month with no pending forecast", async () => {
  disconnect();
  vi.setSystemTime(new Date("2030-07-24T10:00:00Z"));
  expect(await connect()).toMatchObject({ status: "success" });
  expect(table("pluggy_accounts")[0]?.start_bill_month).toBe("2030-08");
});

it("preserves a held group when one parcel disappears, then dismisses the whole remaining conflict", async () => {
  seedPlan([1, 2, 3]);
  table("installments")[0]!.amount_cents = 1201;
  f.api.rows = [parcel(1), parcel(2), parcel(3)];
  expect(await run(connection)).toMatchObject({ value: { conflicts: 1 } });
  f.api.rows.pop();
  expect(await preview(connection)).toMatchObject({
    value: { removed: 0, conflicts: 1 },
  });
  expect(await run(connection)).toMatchObject({
    value: { removed: 0, conflicts: 1 },
  });
  const [held] = await conflicts();
  expect(
    await resolve(connection, [{ key: held!.key, action: "delete" }]),
  ).toMatchObject({ ok: true, value: { resolved: 1 } });
  expect(records().map((r) => r.state)).toEqual(["dismissed", "dismissed"]);
});

it("rejects malformed input for every action before the lock or bank request", async () => {
  const form = new FormData();
  form.set("creditCardId", card);
  form.set("itemId", itemId);
  expect(
    await connectPluggyAction(
      { status: "bad" } as unknown as typeof idle,
      form,
    ),
  ).toMatchObject({ status: "error" });
  expect(await connect(itemId, "not-a-card")).toMatchObject({
    status: "error",
  });
  expect(await run("bad")).toMatchObject({ ok: false });
  expect(await preview("bad")).toMatchObject({ ok: false });
  expect(
    await resolve(connection, [
      { key: "bad", action: "link", candidate: { type: "plan", id: "bad" } },
    ]),
  ).toMatchObject({ ok: false });
  expect(await confirm(["bad"])).toMatchObject({ status: "error" });
  expect(await deletePlan("bad")).toMatchObject({ status: "error" });
  expect(f.fetch).not.toHaveBeenCalled();
  expect(f.rpc).not.toHaveBeenCalled();
});

const unreadable = {
  ok: false,
  message: "Não foi possível ler o arquivo OFX.",
};
const checkFailed = {
  ok: false,
  message: "Não foi possível conferir a fatura.",
};
const limit = 1024 * 1024;
const upload = (
  body: BlobPart = nubankOfxFixture(),
  name = "fatura.OFX",
  type = "application/x-ofx",
) => new File([body], name, { type });

function closeJuly() {
  table("card_bill_closures").push({
    ...scope,
    bill_month: "2030-07",
    state: "closed",
  });
}

it("uses the selected card's closed flag, including a reopened bill, before reading the file", async () => {
  table("card_bill_closures").push(
    { ...scope, bill_month: "2030-06", state: "open" },
    {
      ...scope,
      credit_card_id: randomUUID(),
      bill_month: "2030-07",
      state: "closed",
    },
  );
  const file = upload("broken");
  const read = vi.spyOn(file, "arrayBuffer");
  for (const month of ["2030-06", "2030-07"])
    expect(await checkBill(connection, month, file)).toEqual({
      ok: false,
      message: "Só dá para conferir uma fatura fechada.",
    });
  expect(read).not.toHaveBeenCalled();
  expect(f.rpc).not.toHaveBeenCalled();
});

it("rejects invalid IDs, months and another household's connection without reading the upload", async () => {
  const file = upload();
  const read = vi.spyOn(file, "arrayBuffer");
  for (const month of ["2030-13", "2030-00", "2030-6", "2030-06-01"])
    expect(await checkBill(connection, month, file)).toEqual(checkFailed);
  expect(await checkBill("bad", "2030-06", file)).toEqual(checkFailed);
  table("pluggy_connections")[0]!.household_id = randomUUID();
  expect(await checkBill(connection, "2030-06", file)).toEqual(checkFailed);
  expect(read).not.toHaveBeenCalled();
  expect(f.rpc).not.toHaveBeenCalled();
});

it("checks every charge once, verifies only fresh exact links, and returns only display fields", async () => {
  f.api.rows = [
    tx("single"),
    tx("confirmed", 30),
    tx("near", 50),
    parcel(2),
    parcel(3),
  ];
  expect(await run(connection)).toMatchObject({ ok: true });
  const record = (id: string) =>
    records().find((r) => r.pluggy_transaction_id === id)!;
  const confirmed = record("confirmed");
  await confirm([String(confirmed.id)]);
  const prior = { ...confirmed };
  const manualRefund = manual(700, "2030-06-30", "income");
  table("transactions").push(
    manualRefund,
    manual(1700),
    manual(8000, undefined, "transfer"),
    { ...manual(1200), installment_id: record("parcel-2").installment_id },
    { ...manual(4000), invoice_month: "2030-08" },
    { ...manual(4000), credit_card_id: randomUUID() },
    { ...manual(4000), household_id: randomUUID() },
  );
  closeJuly();
  const rows = [
    ofxTransaction({ TRNAMT: "-23", DTPOSTED: "20300705" }),
    ofxTransaction({ TRNAMT: "-30", DTPOSTED: "20300705" }),
    ofxTransaction({ TRNAMT: "-50.09", DTPOSTED: "20300706", MEMO: "Quase" }),
    ofxTransaction({
      TRNAMT: "-12",
      DTPOSTED: "20300705",
      MEMO: "Teste - Parcela 2/3",
    }),
    ofxTransaction({ TRNAMT: "7", TRNTYPE: "CREDIT", DTPOSTED: "20300701" }),
    ofxTransaction({
      TRNAMT: "80",
      TRNTYPE: "CREDIT",
      MEMO: "Pagamento recebido",
    }),
    ofxTransaction({ TRNAMT: "-39", DTPOSTED: "20300707", MEMO: "Extra" }),
  ];
  const file = upload(nubankOfxFixture(rows.join(""), "20300801"));
  const before = structuredClone([
    table("transactions"),
    table("installments"),
    table("installment_groups"),
  ]);
  vi.clearAllMocks();
  const result = await checkBill(connection, "2030-07", file);
  expect(result).toEqual({
    ok: true,
    value: {
      matched: 4,
      onlyInBank: [
        { description: "Extra", occurredOn: "2030-07-07", amountCents: 3900 },
      ],
      onlyInApp: [
        { description: "Manual", occurredOn: "2030-07-06", amountCents: 1700 },
      ],
      differentAmount: [
        {
          description: "Quase",
          occurredOn: "2030-07-06",
          bankAmountCents: 5009,
          appAmountCents: 5000,
        },
      ],
    },
  });
  expect(f.rpc).toHaveBeenCalledTimes(1);
  expect(f.rpc).toHaveBeenCalledWith("pluggy_verify_records", {
    target_household_id: home,
    source: "ofx",
    record_ids: expect.arrayContaining([
      record("single").id,
      record("parcel-2").id,
    ]),
  });
  expect(f.rpc.mock.calls[0]![1].record_ids).toHaveLength(2);
  expect(record("single").verified_by).toBe("ofx");
  expect(record("parcel-2").verified_by).toBe("ofx");
  expect(record("confirmed")).toEqual(prior);
  expect(record("near").verified_at).toBeNull();
  expect(record("parcel-3").verified_at).toBeNull();
  expect(revalidatePath).toHaveBeenCalledWith("/cards");
  expect(await checkBill(connection, "2030-07", file)).toEqual(result);
  expect(f.rpc).toHaveBeenCalledTimes(1);
  expect([
    table("transactions"),
    table("installments"),
    table("installment_groups"),
  ]).toEqual(before);
  expect(f.fetch).not.toHaveBeenCalled();
  expect(console.error).not.toHaveBeenCalled();
});

it("reads past the first page of charges, parcel dates and links", async () => {
  closeJuly();
  for (let i = 1000; i >= 0; i--) {
    const id = String(i).padStart(4, "0");
    table("transactions").push({
      ...manual(i === 1000 ? 2550 : 500, "2030-07-05"),
      description: "Compra " + id,
      id,
    });
    table("installment_groups").push({
      ...scope,
      id,
      purchased_on: "2030-01-01",
    });
    table("installments").push({
      ...scope,
      id: "p" + id,
      installment_group_id: id,
      due_month: "2030-07",
      number: 2,
      installment_count: 3,
      amount_cents: 200,
      description: "Parcela " + id,
    });
    records().push({
      id: "r" + id,
      household_id: home,
      pluggy_account_id: account.id,
      state: "linked",
      transaction_id: id,
      verified_at: null,
    });
  }
  const result = await checkBill(
    connection,
    "2030-07",
    upload(
      nubankOfxFixture(ofxTransaction({ DTPOSTED: "20300705" }), "20300801"),
    ),
  );
  if (!result.ok) throw new Error(result.message);
  expect(result.value.matched).toBe(1);
  expect(result.value.onlyInApp).toHaveLength(2001);
  expect(result.value.onlyInApp[0]?.description).toBe("Compra 0000");
  expect(result.value.onlyInApp.at(-1)).toEqual({
    description: "Parcela 1000",
    occurredOn: "2030-01-01",
    amountCents: 200,
  });
  expect(records()[0]?.verified_by).toBe("ofx");
});

it.each([
  ["2030-06", "20300630", true],
  ["2030-06", "20300701", true],
  ["2030-06", "20300531", false],
  ["2030-06", "20300801", false],
])("checks bill %s against a file ending %s: %s", async (month, end, fits) => {
  const file = upload(nubankOfxFixture(ofxTransaction(), end));
  expect(await checkBill(connection, month, file)).toMatchObject(
    fits
      ? { ok: true }
      : {
          ok: false,
          message:
            "Esse arquivo OFX é de outra fatura. Escolha o arquivo do mês certo.",
        },
  );
  expect(f.rpc).not.toHaveBeenCalled();
});

it("accepts the 1 MiB boundary and declared Windows-1252 text on an automatically closed bill", async () => {
  const body = nubankOfxFixture(ofxTransaction({ MEMO: "Café" }), "20300701");
  const bytes = Buffer.from(body.padEnd(limit), "latin1");
  const result = await checkBill(
    connection,
    "2030-06",
    upload(bytes, "teste.ofx", "text/plain"),
  );
  expect(result).toMatchObject({
    ok: true,
    value: { matched: 0, onlyInBank: [{ description: "Café" }] },
  });
  expect(f.rpc).not.toHaveBeenCalled();
});

it("refuses the entire upload on any file or adapter error without leaking data or verifying a valid row", async () => {
  const entry = { ...manual(2550, "2026-08-15"), invoice_month: "2026-08" };
  table("transactions").push(entry);
  records().push({
    ...scope,
    id: randomUUID(),
    pluggy_account_id: account.id,
    transaction_id: entry.id,
    state: "linked",
    verified_at: null,
  });
  const valid = nubankOfxFixture();
  const broken = upload();
  vi.spyOn(broken, "arrayBuffer").mockRejectedValue(
    new Error("Loja teste -25.50"),
  );
  const invalidEncoding = Buffer.from(
    valid
      .replace("CHARSET:1252", "CHARSET:UTF-8")
      .replace("Loja teste", "Café"),
    "latin1",
  );
  for (const file of [
    null as unknown as File,
    upload(invalidEncoding),
    broken,
    upload(""),
    upload("broken"),
    upload(valid.padEnd(limit + 1)),
    upload(valid, "wrong.csv"),
    upload(valid, "wrong.ofx", "image/png"),
    upload(valid + "\0"),
    upload(nubankOfxFixture("")),
    upload(
      nubankOfxFixture(
        ofxTransaction({
          TRNTYPE: "CREDIT",
          TRNAMT: "30",
          MEMO: "Pagamento recebido",
        }),
      ),
    ),
    upload(
      nubankOfxFixture(ofxTransaction() + ofxTransaction({ TRNAMT: "broken" })),
    ),
  ])
    expect(await checkBill(connection, "2026-08", file)).toEqual(unreadable);
  expect(records()[0]!.verified_at).toBeNull();
  expect(f.rpc).not.toHaveBeenCalled();
  expect(f.fetch).not.toHaveBeenCalled();
  expect(revalidatePath).not.toHaveBeenCalled();
  expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toMatch(
    /Loja teste|25.50|OFXHEADER/,
  );
});

it("returns the generic error on a failed verification without logging the backend message", async () => {
  f.api.rows = [tx("single")];
  expect(await run(connection)).toMatchObject({ ok: true });
  closeJuly();
  vi.clearAllMocks();
  f.rpc.mockRejectedValueOnce(new Error("Loja single -23.00"));
  const file = upload(
    nubankOfxFixture(
      ofxTransaction({ DTPOSTED: "20300705", TRNAMT: "-23" }),
      "20300801",
    ),
  );
  expect(await checkBill(connection, "2030-07", file)).toEqual(checkFailed);
  expect(f.rpc).toHaveBeenCalledTimes(1);
  expect(records()[0]!.verified_at).toBeNull();
  expect(revalidatePath).not.toHaveBeenCalled();
  expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toMatch(
    /Loja|23\.00|OFXHEADER/,
  );
});
