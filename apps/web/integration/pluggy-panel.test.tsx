// @vitest-environment jsdom

import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AppSupabaseClient, SyncInfo } from "@family-finance/db";

import {
  checkClosedBillAction,
  confirmSyncedEntryAction,
  connectPluggyAction,
  deleteSyncedPlanAction,
  previewPluggySyncAction,
  resolvePluggyConflictsAction,
  runPluggySyncAction,
  type ConflictItem,
  type SyncPreview,
  type SyncSummary,
} from "../app/(app)/cards/pluggy-actions";
import CardsPage from "../app/(app)/cards/page";
import { PluggyPanel } from "../app/(app)/cards/pluggy-panel";
import {
  loadPluggyView,
  type PluggyConnectionView,
} from "../app/(app)/cards/pluggy-view";
import { DeleteSyncedPlan, SyncLabels } from "../app/(app)/cards/synced-entry";
import { TransactionsTable } from "../app/(app)/transactions/transactions-table";
import { ToastProvider } from "../components/ui/toast";
import { requireAuthorizedUser } from "../lib/auth";
import { FakeSupabaseStore, createFakeSupabaseClient } from "./fake-supabase";

const refresh = vi.hoisted(() => vi.fn());
let client: AppSupabaseClient;

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("../lib/auth", () => ({ requireAuthorizedUser: vi.fn() }));
vi.mock("../lib/supabase", () => ({
  createServerSupabaseClient: async () => client,
}));
vi.mock("../app/(app)/cards/pluggy-actions", () => ({
  checkClosedBillAction: vi.fn(),
  connectPluggyAction: vi.fn(),
  previewPluggySyncAction: vi.fn(),
  runPluggySyncAction: vi.fn(),
  resolvePluggyConflictsAction: vi.fn(),
  confirmSyncedEntryAction: vi.fn(),
  deleteSyncedPlanAction: vi.fn(),
}));

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const HOUSEHOLD = "00000000-0000-0000-0000-000000000001";
const USER = "11111111-1111-1111-1111-111111111111";
const NOW = new Date("2030-07-10T12:00:00Z");
const RECONNECT = "Reconecte o banco na Pluggy para continuar sincronizando.";
const ENV = {
  NEXT_PUBLIC_SUPABASE_URL: "http://localhost:1",
  NEXT_PUBLIC_SUPABASE_ANON_KEY: "fake",
  PLUGGY_CLIENT_ID: "fake-client",
  PLUGGY_CLIENT_SECRET: "fake-secret",
  PLUGGY_HOUSEHOLD_ID: HOUSEHOLD,
};

const NOTHING: SyncSummary = {
  created: 0,
  linked: 0,
  updated: 0,
  removed: 0,
  conflicts: 0,
  skippedPayments: 0,
  refunds: 0,
  withoutBill: 0,
  invalid: 0,
};
const PREVIEW: SyncPreview = {
  ...NOTHING,
  created: 3,
  conflicts: 1,
  skippedPayments: 2,
  refunds: 1,
  bills: [{ month: "2030-08", bankCents: 12345, appCents: 10000 }],
};

const single: ConflictItem = {
  key: "one",
  description: "Padaria Inventada",
  amountCents: 1234,
  occurredOn: "2030-07-05",
  installmentCount: null,
  candidates: [
    {
      type: "transaction",
      id: "tx-1",
      description: "Pão",
      amountCents: 1200,
      occurredOn: "2030-07-04",
    },
  ],
};
const several: ConflictItem = {
  key: "many",
  description: "Loja Fictícia",
  amountCents: 30000,
  occurredOn: "2030-07-01",
  installmentCount: 3,
  candidates: [
    {
      type: "plan",
      id: "plan-1",
      description: "Cadeira",
      amountCents: 30000,
      occurredOn: "2030-07-01",
    },
    {
      type: "convert",
      id: "tx-2",
      description: "Cadeira nova",
      amountCents: 30000,
      occurredOn: "2030-07-02",
    },
  ],
};

const active: PluggyConnectionView = {
  id: "connection-1",
  cardName: "Roxinho",
  bankName: "Banco Inventado",
  active: true,
  reconnect: false,
  lastSyncedAt: "09/07/2030, 08:00",
  bankUpdatedAt: "08/07/2030, 11:00",
  conflicts: [],
};
const inactive = { ...active, active: false, lastSyncedAt: null };

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function render(node: ReactNode) {
  await act(async () => root.render(<ToastProvider>{node}</ToastProvider>));
}

const renderPanel = (
  connections: PluggyConnectionView[],
  freeCards: { id: string; name: string }[] = [],
) => render(<PluggyPanel view={{ connections, freeCards }} />);

const findButton = (label: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent === label);

function button(label: string): HTMLButtonElement {
  const found = findButton(label);
  if (!found) throw new Error(`Missing button: ${label}`);
  return found;
}

const click = (label: string) => act(async () => button(label).click());
const dialog = () => host.querySelector("dialog")!;
const row = (text: string) =>
  [...host.querySelectorAll<HTMLElement>(".ff-conflict")].find((el) =>
    el.textContent?.includes(text),
  )!;
const check = (input: Element | null) =>
  act(async () => (input as HTMLInputElement).click());
const select = (text: string) =>
  check(row(text).querySelector('input[type="checkbox"]'));
const selectAll = () => check(host.querySelector(".ff-conflicts__all input"));

function tables(connection: Record<string, unknown> = {}) {
  return {
    household_members: [
      { household_id: HOUSEHOLD, user_id: USER, is_active: true },
    ],
    credit_cards: [
      { id: "card-1", household_id: HOUSEHOLD, name: "Roxinho" },
      { id: "card-2", household_id: HOUSEHOLD, name: "Azulzinho" },
    ].map((card) => ({ ...card, closing_day: 28, due_day: 5 })),
    pluggy_connections: [
      {
        id: "connection-1",
        household_id: HOUSEHOLD,
        owner_user_id: USER,
        item_id: "private-item",
        bank_name: "Banco Inventado",
        bank_updated_at: "2030-07-08T14:00:00Z",
        consent_expires_at: null,
        activated_at: "2030-07-01T12:00:00Z",
        last_synced_at: "2030-07-10T01:30:00Z",
        last_error: null,
        created_at: "2030-07-01T12:00:00Z",
        ...connection,
      },
    ],
    pluggy_accounts: [
      {
        id: "account-1",
        household_id: HOUSEHOLD,
        connection_id: "connection-1",
        pluggy_account_id: "private-account",
        credit_card_id: "card-1",
        account_id: null,
        start_bill_month: "2030-07",
      },
    ],
  };
}

const fakeClient = (data: Record<string, Record<string, unknown>[]>) =>
  createFakeSupabaseClient(
    new FakeSupabaseStore(data),
  ) as unknown as AppSupabaseClient;

const CARDS = [
  { id: "card-1", name: "Roxinho" },
  { id: "card-2", name: "Azulzinho" },
];

function stubEnv(overrides: Record<string, string> = {}) {
  for (const [name, value] of Object.entries({ ...ENV, ...overrides }))
    vi.stubEnv(name, value);
}

describe("loadPluggyView", () => {
  const load = (connection?: Record<string, unknown>) =>
    loadPluggyView(fakeClient(tables(connection)), HOUSEHOLD, CARDS, NOW);

  it("describes each connection and the cards still free, without calling Pluggy", async () => {
    stubEnv();
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const view = await load();
    expect(view).toEqual({
      connections: [
        {
          id: "connection-1",
          cardName: "Roxinho",
          bankName: "Banco Inventado",
          active: true,
          reconnect: false,
          lastSyncedAt: "09/07/2030, 22:30",
          bankUpdatedAt: "08/07/2030, 11:00",
          conflicts: [],
        },
      ],
      freeCards: [{ id: "card-2", name: "Azulzinho" }],
    });
    expect(JSON.stringify(view)).not.toContain("private");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["a client id", { PLUGGY_CLIENT_ID: "" }],
    ["a secret", { PLUGGY_CLIENT_SECRET: "" }],
    ["a household", { PLUGGY_HOUSEHOLD_ID: "" }],
    ["this household", { PLUGGY_HOUSEHOLD_ID: USER }],
    ["a valid environment", { NEXT_PUBLIC_SUPABASE_URL: "" }],
  ])("is absent without %s", async (_, overrides) => {
    stubEnv(overrides);
    expect(await load()).toBeNull();
  });

  it.each([
    [{ last_error: "RECONNECT" }, true],
    [{ last_error: "SYNC_FAILED" }, false],
    [{ consent_expires_at: "2030-07-17T12:00:00Z" }, true],
    [{ consent_expires_at: "2030-07-01T12:00:00Z" }, true],
    [{ consent_expires_at: "2030-07-17T12:00:01Z" }, false],
  ])("with %o asks to reconnect: %s", async (connection, reconnect) => {
    stubEnv();
    expect((await load(connection))?.connections[0]?.reconnect).toBe(reconnect);
  });
});

describe("cards page", () => {
  const plan = {
    id: "plan-1",
    household_id: HOUSEHOLD,
    description: "Cadeira",
    purchase_description: null,
    purchased_on: "2030-07-01",
    total_amount_cents: 30000,
    installment_count: 3,
    credit_card_id: "card-1",
    category_id: null,
    subcategory_id: null,
    responsibility_scope: "household",
    responsible_user_id: null,
    created_by_user_id: USER,
  };
  const page = async () => {
    vi.mocked(requireAuthorizedUser).mockResolvedValue({} as never);
    client = fakeClient({ ...tables(), installment_groups: [plan] });
    return renderToStaticMarkup(
      <ToastProvider>
        {await CardsPage({ searchParams: Promise.resolve({}) })}
      </ToastProvider>,
    );
  };

  it("looks the same as before without the Pluggy variables", async () => {
    stubEnv({
      PLUGGY_CLIENT_ID: "",
      PLUGGY_CLIENT_SECRET: "",
      PLUGGY_HOUSEHOLD_ID: "",
    });
    const html = await page();
    expect(html).toContain("Cadeira");
    expect(html).not.toContain('role="alert"');
    expect(html).not.toContain("Sincroniza");
    expect(html).not.toContain("ff-sync");
  });

  it("shows the panel to the configured household", async () => {
    stubEnv();
    const html = await page();
    expect(html).toContain("Banco Inventado");
    expect(html).toContain("ID da conexão Pluggy");
  });
});

describe("connect form", () => {
  it("sends the item and the chosen card, and keeps the ID after an error", async () => {
    vi.mocked(connectPluggyAction).mockResolvedValue({
      status: "error",
      message: "Conexão não encontrada na Pluggy. Confira o ID.",
    });
    await renderPanel([], CARDS);
    const item = host.querySelector<HTMLInputElement>('[name="itemId"]')!;
    // A GET before hydration would put the ID in the URL.
    expect(item.form!.method).toBe("post");
    item.value = "fake-item";
    host.querySelector<HTMLSelectElement>('[name="creditCardId"]')!.value =
      "card-2";
    await click("Conectar");
    const data = vi.mocked(connectPluggyAction).mock.calls[0]![1];
    expect(Object.fromEntries(data)).toEqual({
      itemId: "fake-item",
      creditCardId: "card-2",
    });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "Conexão não encontrada na Pluggy. Confira o ID.",
    );
    expect(item.value).toBe("fake-item");
  });

  it("is absent when every card is connected", async () => {
    await renderPanel([active]);
    expect(findButton("Conectar")).toBeUndefined();
  });
});

describe("activation", () => {
  beforeEach(() => {
    vi.mocked(previewPluggySyncAction).mockResolvedValue({
      ok: true,
      value: PREVIEW,
    });
  });

  it("offers activation only after a preview with counts and bill totals", async () => {
    await renderPanel([inactive]);
    expect(findButton("Ativar sincronização")).toBeUndefined();
    expect(findButton("Sincronizar")).toBeUndefined();
    await click("Ver prévia");
    expect(host.textContent).toContain(
      "3 criados · 1 conflito · 2 pagamentos ignorados · 1 estorno",
    );
    const table = host.querySelector("table")!;
    expect(table.textContent).toMatch(
      /Banco.*No app.*08\/2030.*R\$\s123,45.*R\$\s100,00/,
    );
    expect(runPluggySyncAction).not.toHaveBeenCalled();
    vi.mocked(runPluggySyncAction).mockResolvedValue({
      ok: true,
      value: NOTHING,
    });
    await click("Ativar sincronização");
    expect(runPluggySyncAction).toHaveBeenCalledWith("connection-1");
  });

  it("requires a new preview after a failed activation", async () => {
    vi.mocked(runPluggySyncAction).mockResolvedValue({
      ok: false,
      message: "Os lançamentos mudaram. Revise os conflitos de novo.",
    });
    await renderPanel([inactive]);
    await click("Ver prévia");
    await click("Ativar sincronização");
    expect(host.textContent).toContain("Os lançamentos mudaram.");
    expect(findButton("Ativar sincronização")).toBeUndefined();
    await click("Ver prévia");
    expect(button("Ativar sincronização").disabled).toBe(false);
    expect(host.querySelector('[role="alert"]')).toBeNull();
  });

  it("requires a new preview after the page data changes", async () => {
    await renderPanel([inactive]);
    await click("Ver prévia");
    await renderPanel([{ ...inactive }]);
    expect(findButton("Ativar sincronização")).toBeUndefined();
  });

  it("drops the previous preview when a new one fails", async () => {
    await renderPanel([inactive]);
    await click("Ver prévia");
    vi.mocked(previewPluggySyncAction).mockResolvedValue({
      ok: false,
      message: "Não foi possível gerar a prévia da sincronização.",
    });
    await click("Ver prévia");
    expect(findButton("Ativar sincronização")).toBeUndefined();
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "Não foi possível gerar a prévia da sincronização.",
    );
  });

  it("blocks both buttons while activating", async () => {
    const sync = deferred<Awaited<ReturnType<typeof runPluggySyncAction>>>();
    vi.mocked(runPluggySyncAction).mockReturnValue(sync.promise);
    await renderPanel([inactive]);
    await click("Ver prévia");
    await click("Ativar sincronização");
    expect(button("Sincronizando…").disabled).toBe(true);
    expect(button("Ver prévia").disabled).toBe(true);
    await act(async () => sync.resolve({ ok: true, value: NOTHING }));
  });
});

describe("active connection", () => {
  const syncWith = async (summary: Partial<SyncSummary>) => {
    vi.mocked(runPluggySyncAction).mockResolvedValue({
      ok: true,
      value: { ...NOTHING, ...summary },
    });
    await click("Sincronizar");
  };

  it("shows when it last synced and how old the bank data is", async () => {
    await renderPanel([active]);
    expect(host.textContent).toContain(
      "Última sincronização: 09/07/2030, 08:00",
    );
    expect(host.textContent).toContain("Dados do banco de: 08/07/2030, 11:00");
    expect(findButton("Ver prévia")).toBeUndefined();
  });

  it.each([
    [
      { created: 3, linked: 2, updated: 1 },
      "3 criados · 2 vinculados · 1 atualizado",
    ],
    [{ created: 1, removed: 2 }, "1 criado · 2 removidos"],
    [{ withoutBill: 1, invalid: 2 }, "1 sem fatura · 2 inválidos"],
    [{ skippedPayments: 1, refunds: 1 }, "Tudo em dia."],
    [{}, "Tudo em dia."],
  ])("summarises %o", async (summary, text) => {
    await renderPanel([active]);
    await syncWith(summary);
    expect(host.querySelector(".ff-pluggy__result")?.textContent).toBe(text);
  });

  it("disables the button while syncing", async () => {
    const sync = deferred<Awaited<ReturnType<typeof runPluggySyncAction>>>();
    vi.mocked(runPluggySyncAction).mockReturnValue(sync.promise);
    await renderPanel([active]);
    await click("Sincronizar");
    expect(button("Sincronizando…").disabled).toBe(true);
    await click("Sincronizando…");
    expect(runPluggySyncAction).toHaveBeenCalledTimes(1);
    await act(async () => sync.resolve({ ok: true, value: NOTHING }));
    expect(button("Sincronizar").disabled).toBe(false);
  });

  it("shows a failure, also when the request itself breaks", async () => {
    await renderPanel([active]);
    vi.mocked(runPluggySyncAction).mockRejectedValue(new Error("offline"));
    await click("Sincronizar");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "Não foi possível falar com o servidor. Tente de novo.",
    );
    expect(button("Sincronizar").disabled).toBe(false);
  });

  it("asks to reconnect once and still allows a sync", async () => {
    await renderPanel([{ ...active, reconnect: true }]);
    vi.mocked(runPluggySyncAction).mockResolvedValue({
      ok: false,
      message: RECONNECT,
    });
    await click("Sincronizar");
    expect(host.textContent?.split(RECONNECT)).toHaveLength(2);
    expect(button("Sincronizar").disabled).toBe(false);
  });

  it("opens the conflicts from the count, or by itself after a sync that found some", async () => {
    await renderPanel([{ ...active, conflicts: [single, several] }]);
    expect(dialog().open).toBe(false);
    await click("2 conflitos para resolver");
    expect(dialog().open).toBe(true);
    await act(async () =>
      dialog().querySelector<HTMLElement>(".ff-dialog__close")!.click(),
    );
    expect(dialog().open).toBe(false);
    expect(resolvePluggyConflictsAction).not.toHaveBeenCalled();
    await syncWith({ conflicts: 2 });
    expect(dialog().open).toBe(true);
    expect(host.textContent).not.toContain("Tudo em dia.");
  });
});

describe("conflicts dialog", () => {
  const open = async (conflicts: ConflictItem[]) => {
    await renderPanel([{ ...active, conflicts }]);
    await click(
      conflicts.length === 1
        ? "1 conflito para resolver"
        : `${conflicts.length} conflitos para resolver`,
    );
  };

  beforeEach(() => {
    vi.mocked(resolvePluggyConflictsAction).mockResolvedValue({
      ok: true,
      value: { resolved: 1 },
    });
  });

  it("shows each bank entry beside its candidates, preselecting only a single one", async () => {
    await open([single, several]);
    expect(host.querySelector("h2.ff-dialog__title")?.textContent).toBe(
      "Conflitos da sincronização",
    );
    expect(row("Padaria Inventada").textContent).toMatch(/Pão.*R\$\s12,00/);
    expect(
      row("Padaria Inventada").querySelectorAll('[type="radio"]:checked'),
    ).toHaveLength(1);
    expect(row("Loja Fictícia").textContent).toContain(
      "Transformar em compra parcelada",
    );
    expect(
      row("Loja Fictícia").querySelectorAll('[type="radio"]:checked'),
    ).toHaveLength(0);
  });

  it("links a selected row, sending only the candidate's type and id", async () => {
    await open([single, several]);
    expect(button("Vincular").disabled).toBe(true);
    await select("Padaria Inventada");
    await click("Vincular");
    expect(resolvePluggyConflictsAction).toHaveBeenCalledWith("connection-1", [
      {
        key: "one",
        action: "link",
        candidate: { type: "transaction", id: "tx-1" },
      },
    ]);
  });

  it("disables only Vincular while a selected row has no candidate", async () => {
    await open([single, several]);
    await selectAll();
    expect(button("Vincular").disabled).toBe(true);
    expect(button("Manter os dois").disabled).toBe(false);
    expect(button("Excluir do sync").disabled).toBe(false);
    await check(row("Loja Fictícia").querySelector('[type="radio"]'));
    expect(button("Vincular").disabled).toBe(false);
  });

  it("does not link two rows to the same purchase", async () => {
    await open([single, { ...single, key: "two", description: "Outra" }]);
    await selectAll();
    expect(button("Vincular").disabled).toBe(true);
    expect(dialog().textContent).toContain(
      "Duas linhas apontam para a mesma compra do app.",
    );
  });

  it.each([
    ["Manter os dois", "keep"],
    ["Excluir do sync", "delete"],
  ])("%s resolves every selected row", async (label, action) => {
    await open([single, several]);
    await selectAll();
    await click(label);
    expect(resolvePluggyConflictsAction).toHaveBeenCalledWith("connection-1", [
      { key: "one", action },
      { key: "many", action },
    ]);
  });

  it("keeps the unresolved rows open and closes when none is left", async () => {
    await open([single, several]);
    await select("Padaria Inventada");
    await click("Vincular");
    await renderPanel([{ ...active, conflicts: [several] }]);
    expect(row("Padaria Inventada")).toBeUndefined();
    expect(row("Loja Fictícia")).toBeDefined();
    expect(dialog().open).toBe(true);
    expect(button("Manter os dois").disabled).toBe(true);
    await renderPanel([active]);
    expect(dialog().open).toBe(false);
  });

  it("keeps the rows and choices after an error, and refreshes the list", async () => {
    vi.mocked(resolvePluggyConflictsAction).mockResolvedValue({
      ok: false,
      message: "Os lançamentos mudaram. Revise os conflitos de novo.",
    });
    await open([single]);
    await select("Padaria Inventada");
    await click("Vincular");
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(
      "Os lançamentos mudaram. Revise os conflitos de novo.",
    );
    expect(row("Padaria Inventada")).toBeDefined();
    expect(refresh).toHaveBeenCalledOnce();
  });

  it("forgets a chosen candidate that no longer exists", async () => {
    await open([several]);
    await select("Loja Fictícia");
    await check(row("Loja Fictícia").querySelector('[type="radio"]'));
    const third = { ...several.candidates[1]!, id: "tx-3" };
    await renderPanel([
      {
        ...active,
        conflicts: [
          { ...several, candidates: [several.candidates[1]!, third] },
        ],
      },
    ]);
    expect(button("Vincular").disabled).toBe(true);
  });

  it("disables every action while resolving", async () => {
    const result =
      deferred<Awaited<ReturnType<typeof resolvePluggyConflictsAction>>>();
    vi.mocked(resolvePluggyConflictsAction).mockReturnValue(result.promise);
    await open([single]);
    await select("Padaria Inventada");
    await click("Manter os dois");
    for (const label of ["Vincular", "Salvando…", "Excluir do sync"])
      expect(button(label).disabled).toBe(true);
    expect(resolvePluggyConflictsAction).toHaveBeenCalledTimes(1);
    await act(async () => result.resolve({ ok: true, value: { resolved: 1 } }));
  });
});

describe("synced entry", () => {
  const sync: SyncInfo = {
    verified: false,
    missing: false,
    bankAmountCents: null,
    bankOccurredOn: null,
    recordIds: ["record-1", "record-2"],
    createdBySync: true,
  };

  it("shows nothing for an entry that never came from sync", async () => {
    await render(<SyncLabels sync={null} />);
    expect(host.querySelector(".ff-sync")).toBeNull();
  });

  it("confirms an entry that was not verified", async () => {
    vi.mocked(confirmSyncedEntryAction).mockResolvedValue({
      status: "success",
      message: "Lançamento confirmado.",
    });
    await render(<SyncLabels sync={sync} />);
    expect(host.textContent).toContain("Sincronizado · não verificado");
    await click("Confirmar");
    expect(confirmSyncedEntryAction).toHaveBeenCalledWith([
      "record-1",
      "record-2",
    ]);
  });

  it("shows the bank values that differ and a missing entry", async () => {
    await render(
      <SyncLabels
        sync={{
          ...sync,
          verified: true,
          missing: true,
          bankAmountCents: 1234,
          bankOccurredOn: "2030-01-12",
        }}
      />,
    );
    expect(host.textContent).not.toContain("não verificado");
    expect(findButton("Confirmar")).toBeUndefined();
    expect(host.textContent).toMatch(
      /Sincronizado.*Valor no banco: R\$\s12,34.*Data no banco: 12\/01.*Não aparece mais no banco/,
    );
  });

  it("deletes a synced plan only after the confirmation", async () => {
    vi.mocked(deleteSyncedPlanAction).mockResolvedValue({
      status: "error",
      message: "Não foi possível excluir a compra.",
    });
    await render(<DeleteSyncedPlan groupId="plan-1" description="Cadeira" />);
    await click("Excluir");
    expect(host.textContent).toContain(
      "Excluir esta compra e todas as parcelas? Ela não volta na próxima sincronização.",
    );
    expect(deleteSyncedPlanAction).not.toHaveBeenCalled();
    await click("Deixa pra lá");
    await click("Excluir");
    await click("Excluir");
    expect(deleteSyncedPlanAction).toHaveBeenCalledWith("plan-1");
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(
      "Não foi possível excluir a compra.",
    );
  });

  it("deletes a synced plan from the transactions list", async () => {
    vi.mocked(deleteSyncedPlanAction).mockResolvedValue({
      status: "success",
      message: "Compra excluída.",
    });
    await render(
      <TransactionsTable
        rows={[
          {
            itemType: "installment_purchase",
            sync,
            id: "plan-1",
            householdId: HOUSEHOLD,
            description: "Cadeira",
            purchaseDescription: null,
            purchasedOn: "2030-07-01",
            totalAmountCents: 30000,
            installmentCount: 3,
            creditCardId: "card-1",
            categoryId: null,
            subcategoryId: null,
            responsibilityScope: "household",
            responsibleUserId: null,
            createdByUserId: USER,
            firstDueMonth: "2030-08",
            lastDueMonth: "2030-10",
            firstInstallmentCents: 10000,
          },
        ]}
        categories={[]}
        subcategories={[]}
        responsibles={[]}
        accounts={[]}
        cards={CARDS}
      />,
    );
    await check(host.querySelector('[aria-label="Excluir Cadeira"]'));
    expect(host.textContent).toContain(
      "Excluir esta compra e todas as parcelas? Ela não volta na próxima sincronização.",
    );
    await click("Excluir");
    expect(deleteSyncedPlanAction).toHaveBeenCalledWith("plan-1");
    expect(document.body.textContent).toContain("Compra excluída.");
  });
});

describe("OFX check", () => {
  const empty = {
    matched: 0,
    onlyInApp: [],
    onlyInBank: [],
    differentAmount: [],
  };
  const status = () => host.querySelector('details [role="status"]')!;
  async function submit(file = new File(["fake"], "fatura.ofx")) {
    const form = host.querySelector("details form")!;
    const input = form.querySelector('input[type="file"]')!;
    Object.defineProperty(input, "files", {
      value: [file],
      configurable: true,
    });
    await act(async () => {
      form.dispatchEvent(
        new Event("submit", { bubbles: true, cancelable: true }),
      );
    });
  }

  it("only offers active connections the previous São Paulo month and keeps the result after refresh", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2030-02-01T01:30:00Z"));
      await renderPanel([inactive]);
      expect(host.querySelector("details")).toBeNull();
      await renderPanel([active]);
    } finally {
      vi.useRealTimers();
    }
    const summary = host.querySelector("details summary")!;
    expect(summary.textContent).toBe("Conferir fatura com OFX");
    await check(summary);
    const month = host.querySelector<HTMLInputElement>(
      'input[type="month"][aria-label="Fatura"]',
    )!;
    expect(month.value).toBe("2029-12");
    expect(
      host.querySelector<HTMLInputElement>(
        'input[type="file"][aria-label="Arquivo OFX"]',
      )!.accept,
    ).toBe(".ofx");
    expect(button("Conferir").disabled).toBe(false);
    month.value = "2029-09";
    const file = new File(["fake"], "teste.ofx");
    const request =
      deferred<Awaited<ReturnType<typeof checkClosedBillAction>>>();
    vi.mocked(checkClosedBillAction).mockReturnValueOnce(request.promise);
    await submit(file);
    expect(checkClosedBillAction).toHaveBeenCalledWith(
      active.id,
      "2029-09",
      file,
    );
    expect(button("Conferindo…").disabled).toBe(true);
    await act(async () =>
      request.resolve({ ok: true, value: { ...empty, matched: 12 } }),
    );
    await renderPanel([{ ...active }]);
    expect(host.querySelector("details")!.open).toBe(true);
    expect(status().textContent).toContain("12 lançamentos conferidos.");
    expect(status().textContent).toContain("A fatura confere com o banco.");
    expect(status().querySelector("li")).toBeNull();
    expect(status().textContent).not.toMatch(
      /Só no banco|Só no app|Valor diferente/,
    );
  });

  it("announces the count and only nonempty lists with formatted amounts", async () => {
    const row = {
      description: "Loja",
      occurredOn: "2030-03-14",
      amountCents: 1234,
    };
    vi.mocked(checkClosedBillAction).mockResolvedValueOnce({
      ok: true,
      value: {
        matched: 1,
        onlyInBank: [row],
        onlyInApp: [{ ...row, description: "Feira" }],
        differentAmount: [
          {
            description: "Café",
            occurredOn: row.occurredOn,
            bankAmountCents: 1234,
            appAmountCents: 1230,
          },
        ],
      },
    });
    await renderPanel([active]);
    await submit();
    const text = status().textContent!;
    expect(text).toContain("1 lançamento conferido.");
    expect(text).not.toContain("A fatura confere");
    expect(text).toMatch(/Só no banco.*Só no app.*Valor diferente/);
    const rows = [...status().querySelectorAll("li")].map(
      (li) => li.textContent,
    );
    expect(rows).toHaveLength(3);
    for (const [index, name] of ["Loja", "Feira", "Café"].entries()) {
      expect(rows[index]).toContain("14/03/2030");
      expect(rows[index]).toContain(name);
      expect(rows[index]).toMatch(/R\$\s12,34/);
    }
    expect(rows[2]).toMatch(/Banco: R\$\s12,34.*No app: R\$\s12,30/);
    vi.mocked(checkClosedBillAction).mockResolvedValueOnce({
      ok: true,
      value: { ...empty, onlyInBank: [row] },
    });
    await submit();
    expect(status().textContent).toContain("Nenhum lançamento conferido.");
    expect(status().textContent).toContain("Só no banco");
    expect(status().textContent).not.toMatch(
      /Só no app|Valor diferente|A fatura confere/,
    );
  });

  it("shows panel alerts for oversized uploads, action failures and rejected requests", async () => {
    await renderPanel([active]);
    const alert = () =>
      host.querySelector('details .ff-alert.ff-alert--negative[role="alert"]')
        ?.textContent;
    await submit(new File([new Uint8Array(1024 * 1024 + 1)], "large.ofx"));
    expect(alert()).toBe("Não foi possível ler o arquivo OFX.");
    expect(checkClosedBillAction).not.toHaveBeenCalled();
    vi.mocked(checkClosedBillAction).mockResolvedValueOnce({
      ok: false,
      message: "Só dá para conferir uma fatura fechada.",
    });
    await submit();
    expect(alert()).toBe("Só dá para conferir uma fatura fechada.");
    vi.mocked(checkClosedBillAction).mockRejectedValueOnce(
      new Error("private"),
    );
    await submit();
    expect(alert()).toBe("Não foi possível conferir a fatura.");
  });
});
