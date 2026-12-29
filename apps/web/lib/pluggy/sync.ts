import "server-only";

import {
  applyPluggySync,
  beginPluggySync,
  connectPluggy,
  failPluggySync,
  findCardBillClosures,
  getCardBillCharges,
  getPluggyCard,
  getPluggyCardRows,
  getPluggyConnection,
  getPluggyImportClaims,
  getPluggyRecords,
  type AppSupabaseClient,
  type CreditCardRow,
  type PluggyRecordRow,
} from "@family-finance/db";
import {
  addMonthsYm,
  currentHouseholdDate,
  currentHouseholdMonth,
  firstOpenInvoiceMonth,
  isCardBillClosed,
} from "@family-finance/domain";
import { sha256Hex } from "@family-finance/importers";

import { suggestCategories } from "../import-categorization";
import {
  createPluggyClient,
  type PluggyClient,
  type PluggyTransaction,
} from "./client";
import {
  findCandidates,
  parcelOperations,
  planTotal,
  reconcile,
  type AppEntry,
  type AppPlan,
  type Candidate,
  type Operation,
  type StoredRecord,
} from "./reconcile";
import {
  openBillMonth,
  transformCardTransactions,
  type BankEntry,
} from "./transform";

export type SyncSummary = {
  created: number;
  linked: number;
  updated: number;
  removed: number;
  conflicts: number;
  skippedPayments: number;
  refunds: number;
  withoutBill: number;
  invalid: number;
};
export type SyncPreview = SyncSummary & {
  bills: { month: string; bankCents: number; appCents: number }[];
};
export type ConflictItem = {
  key: string;
  description: string;
  amountCents: number;
  occurredOn: string;
  installmentCount: number | null;
  candidates: (Candidate & {
    description: string;
    amountCents: number;
    occurredOn: string;
  })[];
};
export type ConflictDecision = {
  key: string;
  action: "link" | "keep" | "delete";
  candidate?: Candidate;
};

type Context = {
  client: AppSupabaseClient;
  householdId: string;
  actorUserId: string;
};
type BankContext = Context & { clientId: string; clientSecret: string };
type Connection = Awaited<ReturnType<typeof getPluggyConnection>>;
type CardRows = Awaited<ReturnType<typeof getPluggyCardRows>>;

const errors = {
  INVALID_ITEM: "Conexão não encontrada na Pluggy. Confira o ID.",
  CARD_COUNT: "Essa conexão precisa ter exatamente um cartão de crédito.",
  RECONNECT: "Reconecte o banco na Pluggy para continuar sincronizando.",
  BUSY: "Já existe uma sincronização em andamento.",
  OUTDATED: "Os lançamentos mudaram. Revise os conflitos de novo.",
  PARCEL_EXISTS:
    "Uma das parcelas já existe no app. Escolha excluir a cobrança repetida.",
  IMPORTED_PLAN:
    "Essa compra também veio de uma fatura importada e não pode ser excluída aqui.",
};

export class PluggySyncError extends Error {
  constructor(readonly code: keyof typeof errors) {
    super(errors[code]);
  }
}

export function syncWindowStart(startBillMonth: string) {
  const previous = addMonthsYm(currentHouseholdMonth(), -1);
  return (
    addMonthsYm(startBillMonth > previous ? startBillMonth : previous, -2) +
    "-01"
  );
}

// Both fields are open strings. UPDATING and progress stages still permit
// reading the last snapshot, unless the other field signals a failure.
function needsReconnection(value: string) {
  const status = value.trim().toUpperCase();
  return (
    /(?:^|_)(ERROR|FAILED|FAILURE)(?:_|$)/.test(status) ||
    status.startsWith("INVALID_CREDENTIALS") ||
    [
      "OUTDATED",
      "WAITING_USER_INPUT",
      "WAITING_FOR_USER_INPUT",
      "USER_INPUT_REQUIRED",
      "INVALID_MFA",
      "USER_INPUT_TIMEOUT",
      "ACCOUNT_LOCKED",
      "SITE_NOT_AVAILABLE",
      "ACCESS_DENIED",
      "AUTHORIZATION_DENIED",
      "USER_AUTHORIZATION_DENIED",
      "PARTIAL_SUCCESS",
    ].includes(status)
  );
}

async function checkItem(bank: PluggyClient, itemId: string) {
  const item = await bank.item(itemId).catch((error: unknown) => {
    if (
      error instanceof Error &&
      /^Pluggy \/items: HTTP (400|404|422)\b/.test(error.message)
    )
      throw new PluggySyncError("INVALID_ITEM");
    throw error;
  });
  if (item.id !== itemId) throw new PluggySyncError("INVALID_ITEM");
  if ([item.status, item.executionStatus].some(needsReconnection))
    throw new PluggySyncError("RECONNECT");
  return item;
}

async function currentCardMonth(
  { client, householdId }: Context,
  card: CreditCardRow,
) {
  const todaySp = currentHouseholdDate();
  const start = todaySp.slice(0, 7);
  const months = Array.from({ length: 25 }, (_, n) => addMonthsYm(start, n));
  const closures = await findCardBillClosures(client, householdId, months);
  return firstOpenInvoiceMonth(start, (month) =>
    isCardBillClosed({
      closingDay: card.closing_day,
      todaySp,
      month,
      override:
        closures.find((c) => c.creditCardId === card.id && c.month === month)
          ?.state ?? null,
    }),
  );
}

export async function connectCard(
  context: BankContext,
  itemId: string,
  cardId: string,
) {
  const { client, householdId, clientId, clientSecret } = context;
  const card = await getPluggyCard(client, householdId, cardId);
  const bank = await createPluggyClient({ clientId, clientSecret });
  const item = await checkItem(bank, itemId);
  const accounts = (await bank.accounts(itemId)).filter(
    (a) => a.type === "CREDIT",
  );
  if (accounts.length !== 1) throw new PluggySyncError("CARD_COUNT");
  const account = accounts[0]!;
  const current = await currentCardMonth(context, card);
  const transactions = await bank.transactions(
    account.id,
    syncWindowStart(current),
  );
  await connectPluggy(client, {
    target_household_id: householdId,
    target_item_id: itemId,
    target_bank_name: item.connector?.name ?? card.name,
    target_pluggy_account_id: account.id,
    target_credit_card_id: cardId,
    target_start_bill_month: openBillMonth(transactions) ?? current,
  });
}

function storedRecord(r: PluggyRecordRow): StoredRecord {
  return {
    id: r.id,
    pluggyTransactionId: r.pluggy_transaction_id,
    state: r.state,
    transactionId: r.transaction_id,
    installmentId: r.installment_id,
    kind: r.kind,
    status: r.status,
    pluggyBillId: r.pluggy_bill_id,
    amountCents: r.amount_cents,
    occurredOn: r.occurred_on,
    billMonth: r.bill_month,
    descriptionKey: r.description_key,
    planKey: r.plan_key,
    installmentNumber: r.installment_number,
    verified: r.verified_at !== null,
    missing: r.missing_since !== null,
  };
}

function appState(rows: CardRows, records: PluggyRecordRow[]) {
  const links = [...records, ...rows.otherLinks];
  const txIds = new Set(links.map((r) => r.transaction_id));
  const parcelIds = new Set(links.map((r) => r.installment_id));
  const appEntries: AppEntry[] = [];
  for (const t of rows.transactions) {
    if (t.kind === "transfer") continue;
    appEntries.push({
      id: t.id,
      kind: t.kind,
      amountCents: t.amount_cents,
      occurredOn: t.occurred_on,
      description: t.description,
      linked: txIds.has(t.id),
    });
  }
  const byGroup = new Map<string, AppPlan["parcels"]>();
  for (const i of rows.installments) {
    const parcels = byGroup.get(i.installment_group_id) ?? [];
    parcels.push({
      id: i.id,
      number: i.number,
      amountCents: i.amount_cents,
      dueMonth: i.due_month,
      linked: parcelIds.has(i.id),
    });
    byGroup.set(i.installment_group_id, parcels);
  }
  const appPlans: AppPlan[] = rows.groups.map((g) => {
    const parcels = byGroup.get(g.id) ?? [];
    return {
      groupId: g.id,
      description: g.description,
      purchasedOn: g.purchased_on,
      installmentCount: g.installment_count,
      totalAmountCents: g.total_amount_cents,
      linked: parcels.some((p) => p.linked),
      parcels,
    };
  });
  return { appEntries, appPlans };
}

function fiveDaysBefore(date: string) {
  const day = new Date(date);
  day.setUTCDate(day.getUTCDate() - 5);
  return day.toISOString().slice(0, 10);
}

async function loadCard(
  context: Pick<Context, "client" | "householdId">,
  source: Connection,
  records: PluggyRecordRow[],
  entries: BankEntry[],
  windowStart: string,
) {
  let earliest = windowStart;
  for (const entry of entries) {
    const date = entry.installment?.purchasedOn;
    if (date && date < earliest) earliest = date;
  }
  const rows = await getPluggyCardRows(
    context.client,
    context.householdId,
    source.card.id,
    source.account.pluggy_account_id,
    fiveDaysBefore(earliest),
  );
  return { rows, ...appState(rows, records) };
}

// Only a settled item with a fully readable list proves that a purchase left
// the bank. During a refresh, the list may be temporarily short.
function protectSkipped(
  operations: Operation[],
  transactions: PluggyTransaction[],
  records: PluggyRecordRow[],
  settled: boolean,
) {
  const malformed = transactions.includes(null);
  const present = new Set(transactions.map((tx) => tx?.id));
  const ids = new Map(records.map((r) => [r.id, r.pluggy_transaction_id]));
  return operations.filter(
    (op) =>
      op.type !== "missing" ||
      (settled && !malformed && !present.has(ids.get(op.recordId))),
  );
}

async function prepare(context: BankContext, source: Connection) {
  const { connection, account, card } = source;
  const { client, householdId, clientId, clientSecret } = context;
  const bank = await createPluggyClient({ clientId, clientSecret });
  const item = await checkItem(bank, connection.item_id);
  const windowStart = syncWindowStart(account.start_bill_month);
  const [bills, transactions] = await Promise.all([
    bank.bills(account.pluggy_account_id),
    bank.transactions(account.pluggy_account_id, windowStart),
  ]);
  const { entries, skipped } = transformCardTransactions({
    transactions,
    bills,
    creditCardId: card.id,
    startBillMonth: account.start_bill_month,
  });
  const records = await getPluggyRecords(
    client,
    householdId,
    account.pluggy_account_id,
  );
  const { rows, appEntries, appPlans } = await loadCard(
    context,
    source,
    records,
    entries,
    windowStart,
  );
  const operations = reconcile({
    entries,
    records: records.map(storedRecord),
    appEntries,
    appPlans,
    windowStart,
  });
  return {
    records,
    entries,
    rows,
    operations: protectSkipped(
      operations,
      transactions,
      records,
      item.status.trim().toUpperCase() === "UPDATED",
    ),
    bankUpdatedAt: item.lastUpdatedAt ?? null,
    consentExpiresAt: item.consentExpiresAt ?? null,
    stats: {
      skippedPayments: skipped.payments,
      refunds: entries.filter((e) => e.kind === "income").length,
      withoutBill: skipped.withoutBill,
      invalid: skipped.invalid,
    },
  };
}

type Creation = Extract<
  Operation,
  { type: "create_transaction" | "create_plan" }
>;
function* categoryBatches(operations: Operation[]) {
  const descriptions = new Set<string>();
  let batch: { op: Creation; entry: BankEntry }[] = [];
  for (const op of operations) {
    if (op.type !== "create_transaction" && op.type !== "create_plan") continue;
    const entry = op.type === "create_plan" ? op.entries[0]! : op.entry;
    if (entry.kind !== "expense") continue;
    if (descriptions.size === 50 && !descriptions.has(entry.description)) {
      yield batch;
      batch = [];
      descriptions.clear();
    }
    descriptions.add(entry.description);
    batch.push({ op, entry });
  }
  if (batch.length) yield batch;
}

export async function categorizeCreations(
  { client, actorUserId, householdId }: Context,
  budgetKey: string,
  operations: Operation[],
) {
  const deadlineMs = Date.now() + 60_000;
  for (const batch of categoryBatches(operations)) {
    const rows = batch.map(({ entry }, index) => ({
      key: String(index),
      description: entry.description,
      amountCents: entry.amountCents,
      occurredOn: entry.occurredOn,
    }));
    try {
      const choices = await suggestCategories({
        client,
        actorUserId,
        householdId,
        budgetKey,
        deadlineMs,
        rows,
      });
      for (const [index, { op }] of batch.entries()) {
        const choice = choices.get(String(index));
        if (choice) op.category = choice;
      }
    } catch {
      // The catalogue and suggestion service are both optional for a sync.
    }
  }
}

async function withRun<T>(
  context: Context,
  connectionId: string,
  work: (source: Connection, runId: string) => Promise<T>,
) {
  const { client, householdId } = context;
  const source = await getPluggyConnection(client, householdId, connectionId);
  const runId = await beginPluggySync(client, connectionId);
  if (!runId) throw new PluggySyncError("BUSY");
  try {
    return await work(source, runId);
  } catch (error) {
    const code = error instanceof PluggySyncError ? error.code : "SYNC_FAILED";
    await failPluggySync(client, connectionId, runId, code).catch(() => {
      /* Keep the original failure. */
    });
    throw error;
  }
}

export function runSync(
  context: BankContext,
  connectionId: string,
): Promise<SyncSummary> {
  return withRun(context, connectionId, async (source, runId) => {
    const { operations, stats, bankUpdatedAt, consentExpiresAt } =
      await prepare(context, source);
    await categorizeCreations(context, runId, operations);
    const counts = await applyPluggySync(context.client, connectionId, runId, {
      complete: true,
      bankUpdatedAt,
      consentExpiresAt,
      operations,
    });
    return { ...counts, ...stats };
  });
}

// _pluggy_fingerprint hashes Postgres jsonb arrays of scalars, with a space
// after each separator. JSON.stringify on the whole array would omit it.
function fingerprint(...values: unknown[]) {
  return sha256Hex(
    "[" + values.map((v) => JSON.stringify(v ?? null)).join(", ") + "]",
  );
}

async function removableRecords(
  context: Context,
  rows: CardRows,
  records: PluggyRecordRow[],
) {
  const claims = await getPluggyImportClaims(
    context.client,
    context.householdId,
  );
  const claimedTx = new Set(claims.map((c) => c.transaction_id));
  const claimedGroups = new Set(claims.map((c) => c.installment_group_id));
  const hashes = new Map<string, string>();
  for (const t of rows.transactions) {
    if (!claimedTx.has(t.id))
      hashes.set(
        t.id,
        fingerprint(
          t.amount_cents,
          t.occurred_on,
          t.description,
          t.category_id,
          t.subcategory_id,
          t.responsibility_scope,
          t.responsible_user_id,
          t.kind,
          t.credit_card_id,
        ),
      );
  }
  const groups = new Map(rows.groups.map((g) => [g.id, g]));
  for (const i of rows.installments) {
    const g = groups.get(i.installment_group_id);
    if (g && !claimedGroups.has(g.id))
      hashes.set(
        i.id,
        fingerprint(
          i.amount_cents,
          i.due_month,
          i.description,
          i.category_id,
          i.subcategory_id,
          i.responsibility_scope,
          i.responsible_user_id,
          g.id,
          g.purchased_on,
          g.description,
          g.purchase_description,
          g.category_id,
          g.subcategory_id,
          g.responsibility_scope,
          g.responsible_user_id,
        ),
      );
  }
  const removable = new Set<string>();
  for (const r of records) {
    const id = r.transaction_id ?? r.installment_id;
    if (
      id &&
      r.state === "linked" &&
      !r.verified_at &&
      r.applied_fingerprint === hashes.get(id)
    )
      removable.add(r.id);
  }
  return removable;
}

// A record keeps its original plan fields, so a change there is not an update.
function onlyIdChanged(r: PluggyRecordRow, e: BankEntry) {
  return (
    !r.missing_since &&
    r.status === e.status &&
    r.pluggy_bill_id === e.pluggyBillId &&
    r.kind === e.kind &&
    r.amount_cents === e.amountCents &&
    r.occurred_on === e.occurredOn &&
    r.bill_month === e.billMonth &&
    r.description_key === e.descriptionKey &&
    (r.state !== "conflict" || r.held_description === e.description)
  );
}

function previewCounts(
  operations: Operation[],
  records: PluggyRecordRow[],
  removable: Set<string>,
) {
  const byId = new Map(records.map((r) => [r.id, r]));
  const held = new Map(
    records
      .filter((r) => r.state === "conflict")
      .map((r) => [r.pluggy_transaction_id, r.plan_key]),
  );
  const links = new Set<string>(),
    updates = new Set<string>();
  let created = 0,
    linked = 0,
    updated = 0,
    removed = 0;
  for (const op of operations) {
    switch (op.type) {
      case "create_transaction":
      case "create_plan":
        created++;
        break;
      case "link_transaction":
      case "convert_transaction":
        linked++;
        break;
      case "link_parcel":
        links.add(op.entry.installment!.planKey);
        break;
      case "update":
      case "replace_id":
      case "add_parcel": {
        if (op.type === "replace_id") {
          const old = byId.get(op.recordId)!;
          if (held.delete(old.pluggy_transaction_id))
            held.set(op.entry.pluggyTransactionId, old.plan_key);
          if (onlyIdChanged(old, op.entry)) break;
        }
        if (op.entry.installment) updates.add(op.entry.installment.planKey);
        else updated++;
        break;
      }
      case "hold":
        for (const e of op.entries)
          held.set(e.pluggyTransactionId, e.installment?.planKey ?? null);
        break;
      case "dismiss":
        for (const id of op.pluggyTransactionIds) held.delete(id);
        break;
      case "missing":
        held.delete(byId.get(op.recordId)!.pluggy_transaction_id);
        if (removable.has(op.recordId)) removed++;
        break;
    }
  }
  const conflicts = new Set(
    [...held].map(([id, plan]) =>
      plan === null ? "single:" + id : "plan:" + plan,
    ),
  ).size;
  return {
    created,
    linked: linked + links.size,
    updated: updated + updates.size,
    removed,
    conflicts,
  };
}

export async function previewSync(
  context: BankContext,
  connectionId: string,
): Promise<SyncPreview> {
  const { client, householdId } = context;
  const source = await getPluggyConnection(client, householdId, connectionId);
  const { operations, records, rows, entries, stats } = await prepare(
    context,
    source,
  );
  const removable = operations.some((op) => op.type === "missing")
    ? await removableRecords(context, rows, records)
    : new Set<string>();
  const months = new Map<string, number>();
  for (const entry of entries) {
    const cents =
      entry.kind === "income" ? -entry.amountCents : entry.amountCents;
    months.set(entry.billMonth, (months.get(entry.billMonth) ?? 0) + cents);
  }
  const bills = await Promise.all(
    [...months.keys()].sort().map(async (month) => ({
      month,
      bankCents: months.get(month)!,
      appCents: await getCardBillCharges(
        client,
        householdId,
        source.card.id,
        month,
      ),
    })),
  );
  return { ...previewCounts(operations, records, removable), ...stats, bills };
}

function heldEntry(r: PluggyRecordRow): BankEntry {
  return {
    pluggyTransactionId: r.pluggy_transaction_id,
    pluggyBillId: r.pluggy_bill_id,
    status: r.status,
    kind: r.kind,
    amountCents: r.amount_cents,
    occurredOn: r.occurred_on,
    billMonth: r.bill_month,
    description: r.held_description!,
    descriptionKey: r.description_key,
    installment:
      r.plan_key === null
        ? null
        : {
            planKey: r.plan_key,
            number: r.installment_number!,
            count: r.installment_count!,
            purchasedOn: r.purchased_on!,
          },
  };
}

function groupHeld(records: PluggyRecordRow[]) {
  const groups = new Map<string, BankEntry[]>();
  for (const record of records) {
    if (record.state !== "conflict") continue;
    const key = record.plan_key ?? record.pluggy_transaction_id;
    const group = groups.get(key) ?? [];
    group.push(heldEntry(record));
    groups.set(key, group);
  }
  for (const entries of groups.values())
    entries.sort(
      (a, b) => (a.installment?.number ?? 0) - (b.installment?.number ?? 0),
    );
  return groups;
}

async function conflictState(
  client: AppSupabaseClient,
  householdId: string,
  source: Connection,
) {
  const records = await getPluggyRecords(
    client,
    householdId,
    source.account.pluggy_account_id,
  );
  const groups = groupHeld(records);
  const entries = [...groups.values()].flat();
  // A conflict may have been left open longer than the normal fetch window.
  let earliest = syncWindowStart(source.account.start_bill_month);
  for (const e of entries) if (e.occurredOn < earliest) earliest = e.occurredOn;
  const { appEntries, appPlans } = await loadCard(
    { client, householdId },
    source,
    records,
    entries,
    earliest,
  );
  return { groups, records, appEntries, appPlans };
}
type ConflictState = Awaited<ReturnType<typeof conflictState>>;

function describeCandidate(
  candidate: Candidate,
  { appPlans, appEntries }: ConflictState,
) {
  if (candidate.type === "plan") {
    const plan = appPlans.find((p) => p.groupId === candidate.id)!;
    return {
      ...candidate,
      description: plan.description,
      amountCents: plan.totalAmountCents,
      occurredOn: plan.purchasedOn,
    };
  }
  const { description, amountCents, occurredOn } = appEntries.find(
    (t) => t.id === candidate.id,
  )!;
  return { ...candidate, description, amountCents, occurredOn };
}

export async function listPluggyConflicts(
  client: AppSupabaseClient,
  householdId: string,
  connectionId: string,
): Promise<ConflictItem[]> {
  const source = await getPluggyConnection(client, householdId, connectionId);
  const state = await conflictState(client, householdId, source);
  return [...state.groups].map(([key, entries]) => {
    const first = entries[0]!;
    return {
      key,
      description: first.description,
      amountCents: first.installment ? planTotal(entries) : first.amountCents,
      occurredOn: first.installment?.purchasedOn ?? first.occurredOn,
      installmentCount: first.installment?.count ?? null,
      candidates: findCandidates(entries, state.appEntries, state.appPlans).map(
        (c) => describeCandidate(c, state),
      ),
    };
  });
}

function keepPurchase(entries: BankEntry[], state: ConflictState): Operation[] {
  const entry = entries[0]!;
  const category = { categoryId: null, subcategoryId: null };
  if (!entry.installment)
    return [{ type: "create_transaction", entry, category }];
  const key = entry.installment.planKey;
  const live = new Set(
    state.records
      .filter((r) => r.plan_key === key && r.state === "linked")
      .map((r) => r.installment_id),
  );
  const plan = state.appPlans.find((p) =>
    p.parcels.some((i) => live.has(i.id)),
  );
  if (plan) return parcelOperations(entries, plan);
  return [
    {
      type: "create_plan",
      entries,
      totalAmountCents: planTotal(entries),
      category,
    },
  ];
}

function resolutionOperations(
  state: ConflictState,
  decisions: ConflictDecision[],
) {
  const used = new Set<string>();
  const seen = new Set<string>();
  return decisions.flatMap(({ key, action, candidate }): Operation[] => {
    const entries = state.groups.get(key);
    if (!entries || seen.has(key)) throw new PluggySyncError("OUTDATED");
    seen.add(key);
    if (action === "delete")
      return [
        {
          type: "dismiss",
          pluggyTransactionIds: entries.map((e) => e.pluggyTransactionId),
        },
      ];
    if (action === "keep") {
      const operations = keepPurchase(entries, state);
      if (operations.some((op) => op.type === "hold"))
        throw new PluggySyncError("PARCEL_EXISTS");
      return operations;
    }
    if (
      !candidate ||
      !findCandidates(entries, state.appEntries, state.appPlans).some(
        (c) => c.type === candidate.type && c.id === candidate.id,
      )
    )
      throw new PluggySyncError("OUTDATED");
    // Link and convert compete for the very same transaction.
    const target =
      (candidate.type === "plan" ? "plan:" : "transaction:") + candidate.id;
    if (used.has(target)) throw new PluggySyncError("OUTDATED");
    used.add(target);
    if (candidate.type === "plan")
      return parcelOperations(
        entries,
        state.appPlans.find((p) => p.groupId === candidate.id)!,
      );
    if (candidate.type === "convert")
      return [
        {
          type: "convert_transaction",
          entries,
          transactionId: candidate.id,
          totalAmountCents: planTotal(entries),
        },
      ];
    return [
      {
        type: "link_transaction",
        entry: entries[0]!,
        transactionId: candidate.id,
      },
    ];
  });
}

export function resolveConflicts(
  context: Context,
  connectionId: string,
  decisions: ConflictDecision[],
) {
  return withRun(context, connectionId, async (source, runId) => {
    const state = await conflictState(
      context.client,
      context.householdId,
      source,
    );
    const operations = resolutionOperations(state, decisions);
    await categorizeCreations(context, runId, operations);
    await applyPluggySync(context.client, connectionId, runId, {
      complete: false,
      bankUpdatedAt: null,
      consentExpiresAt: null,
      operations,
    });
    return { resolved: decisions.length };
  });
}
