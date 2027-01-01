/**
 * Pluggy card sync against the local database and a fake Pluggy, through the
 * UI. One story in order: each test starts from the state the previous one left.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
} from "@playwright/test";

import {
  nubankOfxFixture,
  ofxTransaction,
} from "../../../packages/importers/src/__fixtures__/nubank-ofx";
import { storageStateFor } from "../../../e2e/lib/session";
import { startFakePluggy, type FakeBank } from "./fake-pluggy";
import { localMemberClient, localSupabaseConfig } from "./local-db";
import { addMonths, E2E_PASSWORD, monthLabel, todaySp } from "./local-env";
import {
  PLUGGY_CARD_ACCOUNT_ID,
  PLUGGY_FIXTURE_PATH,
  PLUGGY_ITEM_ID,
} from "./pluggy-env";
import type { PluggyFixture } from "./pluggy-fixtures";

const SCREENSHOTS =
  process.env.E2E_SCREENSHOT_DIR ?? join("test-results", "pluggy-screens");
const DESKTOP = { width: 1280, height: 900 };

const today = todaySp();
const month = today.slice(0, 7);
const billsUrl = `/cards?fatura=${month}`;
const transactionsUrl = `/transactions?month=${month}`;

/** `n` days before today, without leaving the current month. */
function daysAgo(n: number): string {
  const day = Math.max(1, Number(today.slice(8, 10)) - n);
  return `${month}-${String(day).padStart(2, "0")}`;
}

/** The due date of the bill that closes `offset` months from now. */
function dueDate(offset: number): string {
  return `${addMonths(month, offset + 1)}-05T00:00:00.000Z`;
}

function bankRow(
  id: string,
  description: string,
  cents: number,
  extra: Partial<FakeBank["transactions"][number]> = {},
): FakeBank["transactions"][number] {
  return {
    id,
    description,
    amount: cents / 100,
    date: `${daysAgo(2)}T12:00:00.000Z`,
    currencyCode: "BRL",
    type: "DEBIT",
    status: "PENDING",
    creditCardMetadata: { billForecastDate: dueDate(0) },
    ...extra,
  };
}

function parcel(
  plan: string,
  description: string,
  number: number,
  count: number,
  cents: number,
  purchasedOn: string,
) {
  return bankRow(
    `${plan}-${number}`,
    `${description} - Parcela ${number}/${count}`,
    cents,
    {
      creditCardMetadata: {
        billForecastDate: dueDate(number - (plan === "loja" ? 2 : 1)),
        purchaseDate: `${purchasedOn}T12:00:00.000Z`,
        installmentNumber: number,
        totalInstallments: count,
      },
    },
  );
}

const lojaPurchasedOn = new Date(Date.parse(today) - 40 * 86_400_000)
  .toISOString()
  .slice(0, 10);

const bank: FakeBank = {
  status: "UPDATED",
  bills: [
    { id: "bill-open", dueDate: dueDate(0) },
    { id: "bill-previous", dueDate: dueDate(-1) },
  ],
  transactions: [
    bankRow("padaria", "Padaria Pluggy", 1250),
    bankRow("farmacia", "Farmácia Pluggy", 4590, {
      status: "POSTED",
      creditCardMetadata: { billId: "bill-open" },
    }),
    bankRow("cinema", "Cinema Pluggy", 3300),
    bankRow("academia", "Academia Pluggy", 8800),
    bankRow("restaurante", "Restaurante Pluggy", 6400),
    bankRow("livro", "Livro Pluggy", 2100),
    bankRow("uber", "Uber Pluggy", 2300),
    bankRow("mercado", "Mercado Pluggy A", 5005),
    bankRow("posto", "Posto Pluggy B", 7005),
    bankRow("livraria", "Livraria Pluggy C", 9005),
    bankRow("payment", "Pagamento recebido", 100000, { type: "CREDIT" }),
    // Parcel 1 closed last month, before sync starts.
    bankRow("loja-1", "Loja Pluggy - Parcela 1/4", 10000, {
      status: "POSTED",
      creditCardMetadata: {
        billId: "bill-previous",
        purchaseDate: `${lojaPurchasedOn}T12:00:00.000Z`,
        installmentNumber: 1,
        totalInstallments: 4,
      },
    }),
    parcel("loja", "Loja Pluggy", 2, 4, 10000, lojaPurchasedOn),
    parcel("loja", "Loja Pluggy", 3, 4, 10000, lojaPurchasedOn),
    parcel("loja", "Loja Pluggy", 4, 4, 10000, lojaPurchasedOn),
    parcel("notebook", "Notebook Pluggy", 1, 3, 10000, daysAgo(2)),
    parcel("notebook", "Notebook Pluggy", 2, 3, 10000, daysAgo(2)),
    parcel("notebook", "Notebook Pluggy", 3, 3, 10000, daysAgo(2)),
  ],
};

/** Typed by the member before the card was connected. */
const TYPED = [
  ["Uber digitado", 2300],
  ["Mercado digitado A", 5000],
  ["Posto digitado B", 7000],
  ["Livraria digitada C", 9000],
  ["Notebook digitado", 30000],
] as const;

// The first visit to each route also compiles it in `next dev`.
test.describe.configure({ mode: "serial", timeout: 90_000 });

let fixture: PluggyFixture;
let fake: Awaited<ReturnType<typeof startFakePluggy>>;
let member: Awaited<ReturnType<typeof localMemberClient>>;
let context: BrowserContext;
let page: Page;
/** Loaded before activation and never reloaded: it keeps "Ver prévia". */
let stale: Page;

async function signedInContext(
  browser: Browser,
  email: string,
  origin: string,
) {
  return browser.newContext({
    baseURL: origin,
    viewport: DESKTOP,
    storageState: await storageStateFor(email, E2E_PASSWORD, origin),
  });
}

async function rows(table: string, client = member) {
  const { data, error } = await client.from(table).select("*").order("id");
  if (error) throw error;
  return data as Record<string, unknown>[];
}

async function appRows() {
  const [transactions, groups, installments, records] = await Promise.all([
    rows("transactions"),
    rows("installment_groups"),
    rows("installments"),
    rows("pluggy_records"),
  ]);
  return { transactions, groups, installments, records };
}

async function counts() {
  const data = await appRows();
  return {
    transactions: data.transactions.length,
    groups: data.groups.length,
    installments: data.installments.length,
  };
}

async function described(table: string, description: string) {
  return (await rows(table)).filter((row) => row.description === description);
}

async function record(pluggyTransactionId: string) {
  return (await rows("pluggy_records")).find(
    (row) => row.pluggy_transaction_id === pluggyTransactionId,
  );
}

async function shot(target: Page, name: string) {
  // Toasts cover the content; they leave on their own.
  await expect(target.locator(".ff-toast")).toHaveCount(0, { timeout: 15_000 });
  for (const width of [375, 1280]) {
    await target.setViewportSize({ width, height: DESKTOP.height });
    await target.screenshot({
      path: join(SCREENSHOTS, `${name}-${width}.png`),
      fullPage: true,
    });
  }
  await target.setViewportSize(DESKTOP);
}

function result(target: Page): Locator {
  return target.locator(".ff-pluggy__result:not(details *)");
}

async function sync(expected: string) {
  const button = page.getByRole("button", { name: "Sincronizar", exact: true });
  await button.click();
  await expect(result(page)).toHaveText(expected);
  await expect(button).toBeEnabled();
}

async function preview(target: Page, expected: string) {
  const button = target.getByRole("button", { name: "Ver prévia" });
  await button.click();
  await expect(result(target).locator("p")).toHaveText(expected);
  await expect(button).toBeEnabled();
}

async function expectBillTotal(billMonth: string, total: string) {
  await page.goto(`/cards?fatura=${billMonth}`);
  const block = page.locator(".ff-fatura").filter({
    hasText: `Fatura ${monthLabel(billMonth)}`,
  });
  await expect(
    block
      .locator(".ff-fatura__figure")
      .filter({ hasText: "Total" })
      .locator("dd"),
  ).toHaveText(brl(total));
}

/** The UI separates "R$" from the digits with a non-breaking space. */
function brl(value: string): RegExp {
  return new RegExp(`^R\\$\\s${value.replace(".", "\\.")}$`);
}

/** A table row on wide screens, a card below that: whichever is showing. */
function transactionRow(description: string): Locator {
  return page
    .locator(".ff-txlist :is(.ff-row, .ff-rowcard)")
    .filter({ hasText: description, visible: true });
}

/**
 * A retry runs `beforeAll` again, on top of what the failed run saved. No API
 * role may delete Pluggy rows, so this goes straight to the local database.
 */
function clearSyncHousehold() {
  const container = `supabase_db_${process.env.E2E_STACK_ID ?? "ff-e2e-local"}`;
  // Deleting the connection cascades to its accounts and records.
  const sql = [
    "pluggy_connections",
    "installments",
    "installment_groups",
    "transactions",
    "card_bill_closures",
  ]
    .map((table) => `delete from ${table} where household_id = :'household';`)
    .join("\n");
  execFileSync(
    "docker",
    [
      ...["exec", "-i", container, "psql", "-X", "-1", "-U", "postgres"],
      ...["-v", "ON_ERROR_STOP=1"],
      ...["-v", `household=${fixture.sync.householdId}`],
    ],
    { input: sql },
  );
}

test.beforeAll(async ({ browser }, testInfo) => {
  fixture = JSON.parse(readFileSync(PLUGGY_FIXTURE_PATH, "utf8"));
  const { url, anonKey } = localSupabaseConfig();
  process.env.NEXT_PUBLIC_SUPABASE_URL = url;
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = anonKey;
  fake = await startFakePluggy(bank);
  clearSyncHousehold();
  member = await localMemberClient(fixture.sync.email, E2E_PASSWORD);
  const { error } = await member.from("transactions").insert(
    TYPED.map(([description, cents]) => ({
      household_id: fixture.sync.householdId,
      kind: "expense",
      amount_cents: cents,
      occurred_on: daysAgo(2),
      description,
      credit_card_id: fixture.sync.cardId,
      created_by_user_id: fixture.sync.userId,
    })),
  );
  if (error) throw error;
  const connected = await member.rpc("pluggy_connect", {
    target_household_id: fixture.sync.householdId,
    target_item_id: PLUGGY_ITEM_ID,
    target_bank_name: "Banco E2E",
    target_pluggy_account_id: PLUGGY_CARD_ACCOUNT_ID,
    target_credit_card_id: fixture.sync.cardId,
    target_start_bill_month: month,
  });
  if (connected.error) throw connected.error;
  context = await signedInContext(
    browser,
    fixture.sync.email,
    testInfo.project.use.baseURL!,
  );
  page = await context.newPage();
});

test.afterAll(async () => {
  await context?.close();
  fake?.close();
});

test("previews without saving anything", async () => {
  const before = await appRows();

  await page.goto("/cards");
  await expect(page.getByRole("button", { name: "Ver prévia" })).toBeVisible();

  stale = await context.newPage();
  await stale.goto("/cards");
  await expect(stale.getByRole("button", { name: "Ver prévia" })).toBeVisible();

  await preview(
    page,
    "7 criados · 1 vinculado · 4 conflitos · 1 pagamento ignorado",
  );
  const bill = result(page)
    .locator("tbody tr")
    .filter({
      hasText: monthLabel(month),
    });
  await expect(bill.locator("td")).toHaveText([brl("697,55"), brl("533,00")]);
  await shot(page, "01-preview");

  expect(await appRows()).toEqual(before);
  const [connection] = await rows("pluggy_connections");
  expect(connection).toMatchObject({
    activated_at: null,
    last_synced_at: null,
    sync_run_id: null,
  });
  // Every list came in pages.
  expect(fake.requests).toEqual(
    expect.arrayContaining([
      "POST /auth",
      expect.stringMatching(/^GET \/bills\?.*page=2/),
      expect.stringMatching(/^GET \/v2\/transactions\?.*after=4/),
    ]),
  );
});

test("activates: entries and future parcels land in their months", async () => {
  await page.getByRole("button", { name: "Ativar sincronização" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.locator("li.ff-conflict")).toHaveCount(4);
  await shot(page, "02-conflicts");
  await dialog.getByRole("button", { name: "Fechar" }).click();
  await expect(result(page)).toHaveText("7 criados · 1 vinculado");
  await expect(
    page.getByRole("button", { name: "4 conflitos para resolver" }),
  ).toBeVisible();
  await shot(page, "03-panel-after-sync");

  const { transactions, groups, installments } = await appRows();
  expect(transactions).toHaveLength(TYPED.length + 6);
  expect(
    transactions.filter((t) => t.bank_invoice_month === month),
  ).toHaveLength(7);
  expect(groups).toMatchObject([
    {
      description: "Loja Pluggy",
      total_amount_cents: 40000,
      installment_count: 4,
      purchased_on: lojaPurchasedOn,
    },
  ]);
  expect(
    installments
      .map((i) => [i.number, i.due_month])
      .sort((a, b) => Number(a[0]) - Number(b[0])),
  ).toEqual([
    [2, month],
    [3, addMonths(month, 1)],
    [4, addMonths(month, 2)],
  ]);
  expect(await record("uber")).toMatchObject({
    state: "linked",
    verified_by: "link",
  });

  await expectBillTotal(month, "897,40");
  await expectBillTotal(addMonths(month, 1), "100,00");
  await expectBillTotal(addMonths(month, 2), "100,00");
});

test("syncing again changes nothing", async () => {
  await page.goto(billsUrl);
  const before = await counts();
  await sync("");
  await expect(
    page.getByRole("button", { name: "4 conflitos para resolver" }),
  ).toBeVisible();
  expect(await counts()).toEqual(before);
});

test("the conflicts dialog works by keyboard, and Escape saves nothing", async () => {
  await page.goto(billsUrl);
  const before = await appRows();
  const open = page.getByRole("button", { name: "4 conflitos para resolver" });
  const dialog = page.getByRole("dialog");
  const row = dialog
    .locator("li.ff-conflict")
    .filter({ hasText: "Mercado Pluggy A" });

  await open.focus();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeVisible();
  // Tab reaches the row's checkbox from wherever the dialog put the focus.
  const checkbox = row.getByRole("checkbox");
  for (let i = 0; i < 20; i++) {
    if (await checkbox.evaluate((node) => node === document.activeElement))
      break;
    await page.keyboard.press("Tab");
  }
  await expect(checkbox).toBeFocused();
  await page.keyboard.press("Space");
  await expect(checkbox).toBeChecked();
  await expect(dialog.getByRole("button", { name: "Vincular" })).toBeEnabled();

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(open).toBeVisible();
  expect(await appRows()).toEqual(before);
});

test("resolves a conflict with each action and none comes back", async () => {
  await page.goto(billsUrl);
  await page.getByRole("button", { name: "4 conflitos para resolver" }).click();
  const dialog = page.getByRole("dialog");

  async function resolve(description: string, action: string) {
    const row = dialog.locator("li.ff-conflict").filter({
      hasText: description,
    });
    await row.getByRole("checkbox").check();
    await dialog.getByRole("button", { name: action }).click();
    await expect(row).toHaveCount(0);
  }

  // The first on a phone, where the dialog fills the width.
  await page.setViewportSize({ width: 375, height: 812 });
  await resolve("Mercado Pluggy A", "Vincular");
  await page.setViewportSize(DESKTOP);
  await resolve("Posto Pluggy B", "Manter os dois");
  await resolve("Livraria Pluggy C", "Excluir do sync");
  await expect(
    dialog.getByText("Transformar em compra parcelada"),
  ).toBeVisible();
  await resolve("Notebook Pluggy", "Vincular");
  await expect(dialog).toBeHidden();

  expect(await record("mercado")).toMatchObject({
    state: "linked",
    verified_by: "link",
  });
  const [linked] = await described("transactions", "Mercado digitado A");
  expect(linked).toMatchObject({
    amount_cents: 5000,
    bank_invoice_month: month,
  });
  expect(await described("transactions", "Posto digitado B")).toHaveLength(1);
  expect(await described("transactions", "Posto Pluggy B")).toHaveLength(1);
  expect(await record("livraria")).toMatchObject({ state: "dismissed" });
  expect(await described("transactions", "Livraria Pluggy C")).toHaveLength(0);
  expect(await described("transactions", "Notebook digitado")).toHaveLength(0);
  expect(
    await described("installment_groups", "Notebook digitado"),
  ).toMatchObject([{ total_amount_cents: 30000, installment_count: 3 }]);

  const before = await counts();
  await sync("Tudo em dia.");
  await expect(page.getByRole("button", { name: /para resolver/ })).toHaveCount(
    0,
  );
  expect(await counts()).toEqual(before);
  await expectBillTotal(month, "767,45");
});

test("labels synced entries and confirms one", async () => {
  await page.goto("/cards");
  await expect(
    page.locator(".ff-card-purchase").filter({ hasText: "Loja Pluggy" }),
  ).toContainText("Sincronizado · não verificado");
  await shot(page, "04-labels-cards");

  await page.goto(transactionsUrl);
  await expect(transactionRow("Padaria Pluggy")).toContainText(
    "Sincronizado · não verificado",
  );
  await expect(transactionRow("Mercado digitado A")).toContainText(
    /Valor no banco: R\$\s50,05/,
  );
  await shot(page, "05-labels-transactions");

  const row = transactionRow("Padaria Pluggy");
  await row.getByRole("button", { name: "Confirmar" }).click();
  await expect(row.getByRole("button", { name: "Confirmar" })).toHaveCount(0);
  await expect(row).not.toContainText("não verificado");
  expect(await record("padaria")).toMatchObject({ verified_by: "user" });
});

test("a deleted synced entry stays deleted", async () => {
  await page.goto(transactionsUrl);
  const row = transactionRow("Academia Pluggy");
  await row.getByRole("button", { name: "Categorizar" }).click();
  await row.getByRole("button", { name: "excluir", exact: true }).click();
  await row.getByRole("button", { name: "Excluir", exact: true }).click();
  await expect(page.getByText("Lançamento excluído.")).toBeVisible();

  await page.goto(billsUrl);
  await sync("Tudo em dia.");
  expect(await described("transactions", "Academia Pluggy")).toHaveLength(0);
});

test("an edited amount stays, with the bank's beside it", async () => {
  await page.goto(transactionsUrl);
  const row = transactionRow("Restaurante Pluggy");
  await row.getByTitle("Clique para editar o valor").click();
  await page.getByRole("textbox", { name: "Editar valor" }).fill("70,00");
  await page.getByRole("textbox", { name: "Editar valor" }).press("Enter");
  await expect(page.getByText("Alteração salva.")).toBeVisible();

  bank.transactions.find((t) => t.id === "restaurante")!.amount = 66;
  await page.goto(billsUrl);
  await sync("1 atualizado");

  const [entry] = await described("transactions", "Restaurante Pluggy");
  expect(entry).toMatchObject({ amount_cents: 7000 });
  await page.goto(transactionsUrl);
  await expect(row.getByTitle("Clique para editar o valor")).toHaveText(
    /R\$\s70,00/,
  );
  await expect(row).toContainText(/Valor no banco: R\$\s66,00/);
});

test("the preview counts removals that the sync then makes", async () => {
  bank.transactions = bank.transactions.filter((t) => t.id !== "cinema");
  await page.goto(billsUrl);
  const before = await appRows();

  // The button is gone after activation; only a page left open still has it.
  await preview(stale, "1 removido · 1 pagamento ignorado");
  expect(await appRows()).toEqual(before);

  await sync("1 removido");
  expect(await described("transactions", "Cinema Pluggy")).toHaveLength(0);
  expect(await record("cinema")).toBeUndefined();
});

test("removes nothing while the bank is still updating", async () => {
  const livro = bank.transactions.find((t) => t.id === "livro")!;
  bank.transactions = bank.transactions.filter((t) => t !== livro);
  bank.status = "UPDATING";
  await preview(stale, "1 pagamento ignorado");

  await page.goto(billsUrl);
  await sync("Tudo em dia.");
  expect(await described("transactions", "Livro Pluggy")).toHaveLength(1);
  expect(await record("livro")).toMatchObject({ missing_since: null });

  bank.status = "UPDATED";
  bank.transactions.push(livro);
});

test("a refund lowers the bill total", async () => {
  // 767,45 - 33,00 removed - 88,00 deleted + 6,00 from the typed-over amount.
  await expectBillTotal(month, "652,45");
  bank.transactions.push(
    bankRow("refund", "Estorno Padaria", 700, { type: "CREDIT" }),
  );
  await sync("1 criado");
  await expectBillTotal(month, "645,45");
});

test("deleting a synced purchase removes every parcel for good", async () => {
  await page.goto("/cards");
  const purchase = page
    .locator(".ff-card-purchase")
    .filter({ hasText: "Loja Pluggy" });
  await purchase.getByRole("button", { name: "Excluir Loja Pluggy" }).click();
  await purchase.getByRole("button", { name: "Excluir", exact: true }).click();
  await expect(purchase).toHaveCount(0);

  await sync("Tudo em dia.");
  expect(await described("installment_groups", "Loja Pluggy")).toHaveLength(0);
});

test("checks the closed bill against the bank's OFX file", async () => {
  const line = (id: string, memo: string, amount: string) =>
    ofxTransaction({
      FITID: id,
      MEMO: memo,
      TRNAMT: amount,
      DTPOSTED: `${daysAgo(2).replaceAll("-", "")}000000[-3:BRT]`,
    });
  const file = {
    name: "fatura.ofx",
    mimeType: "application/x-ofx",
    buffer: Buffer.from(
      nubankOfxFixture(
        [
          line("ofx-1", "Farmácia Pluggy", "-45.90"),
          line("ofx-2", "Notebook Pluggy - Parcela 1/3", "-100.00"),
          line("ofx-3", "Mercado Pluggy A", "-50.05"),
          line("ofx-4", "Compra só no banco", "-999.00"),
        ].join("\n"),
        `${month.replace("-", "")}28`,
      ),
      "latin1", // the file declares Windows-1252
    ),
  };
  await page.goto(billsUrl);
  await page.getByText("Conferir fatura com OFX").click();
  await page.getByLabel("Fatura", { exact: true }).fill(month);
  await page.getByLabel("Arquivo OFX").setInputFiles(file);
  const check = page.getByRole("button", { name: "Conferir", exact: true });
  await check.click();
  await expect(
    page.getByText("Só dá para conferir uma fatura fechada."),
  ).toBeVisible();

  const bill = page.locator(".ff-fatura").filter({
    hasText: `Fatura ${monthLabel(month)}`,
  });
  await bill.getByRole("button", { name: "Fechar fatura" }).click();
  await bill.getByRole("button", { name: "Confirmar fechamento" }).click();
  await expect(page.getByText("Fatura fechada.")).toBeVisible();

  await check.click();
  const report = page.locator("details .ff-pluggy__result");
  await expect(report).toContainText("2 lançamentos conferidos.");
  const list = (title: string) =>
    report.locator(`h3:text-is("${title}") + ul > li`);
  await expect(list("Só no banco")).toHaveCount(1);
  await expect(list("Só no banco")).toContainText("Compra só no banco");
  await expect(list("Valor diferente")).toContainText(/Banco: R\$\s50,05/);
  await expect(list("Valor diferente")).toContainText(/No app: R\$\s50,00/);
  await expect(list("Só no app").first()).toBeVisible();
  await shot(page, "06-ofx-check");

  expect(await record("farmacia")).toMatchObject({ verified_by: "ofx" });
  // Not in the file, and confirmed by the member: both stay as they were.
  expect(await record("livro")).toMatchObject({ verified_at: null });
  expect(await record("padaria")).toMatchObject({ verified_by: "user" });
});

test("a second household sees no rows and no panel", async ({ browser }) => {
  const outsider = await localMemberClient(fixture.other.email, E2E_PASSWORD);
  for (const table of [
    "pluggy_connections",
    "pluggy_accounts",
    "pluggy_records",
  ]) {
    expect(await rows(table), `${table} has rows to hide`).not.toHaveLength(0);
    expect(await rows(table, outsider), table).toEqual([]);
    const write = await outsider.from(table).delete().not("id", "is", null);
    expect(write.error?.code, `${table} delete`).toBe("42501");
  }

  const other = await signedInContext(
    browser,
    fixture.other.email,
    new URL(page.url()).origin,
  );
  const otherPage = await other.newPage();
  await otherPage.goto("/cards");
  await expect(
    otherPage.getByRole("heading", { name: "Cartões", level: 1 }),
  ).toBeVisible();
  await expect(
    otherPage.getByText(fixture.other.cardName).first(),
  ).toBeVisible();
  await expect(
    otherPage.getByRole("heading", { name: "Sincronização" }),
  ).toHaveCount(0);
  await other.close();
});
