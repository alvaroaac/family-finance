/**
 * RLS-aware repository functions named around domain concepts.
 *
 * These functions take an already-authenticated Supabase client (one carrying
 * the user's JWT). They never pass a household id that bypasses RLS — the
 * database policies in 0001_initial_schema.sql ensure a caller can only read or
 * write rows of households they are an active member of. Repositories therefore
 * stay thin: they translate between the domain contracts and the table rows.
 *
 * The pure mapping/query-builder helpers (`*Insert`, `mapTransactionRow`,
 * `summarizeMonth`) carry no I/O and are unit-tested without a live database.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  brl,
  addMonthsYm,
  cardBillClosingDate,
  isCardBillClosed,
  summarizeCardBill,
  firstOpenInvoiceMonth,
  cardFaturaPair,
  shiftInstallmentPlan,
  type CardBillSummary,
  currentHouseholdMonth,
  paidKey,
  parseHouseholdTheme,
  projectObligations,
  type HouseholdTheme,
  type MoneyAmount,
  type TransactionDraft,
  type TransactionKind,
  type AccountKind,
  slugifyBucketName,
  type InstallmentPlan,
  type ObligationDraft,
  type ProjectableObligation,
  type ProjectedEntry,
  type CardBillSettlementDraft,
} from "@family-finance/domain";
import type {
  Database,
  PluggyRecordRow,
  TransactionRow,
  TransactionInsert,
  CategoryRow,
  SubcategoryRow,
  CategorizationMemoryRow,
  CategorizationMemoryInsert,
  BotInteractionRow,
  BotInteractionInsert,
  ImportBatchRow,
  ImportBatchInsert,
  ConfirmImportBatchPayload,
  ConfirmImportRowPayload,
  ConfirmImportResult,
  ConfirmImportV2BatchPayload,
  ConfirmImportV2Item,
  ConfirmImportV2Result,
  AccountRow,
  InvestmentBucketRow,
  CreditCardRow,
  CardBillClosureRow,
  InstallmentGroupRow,
  InstallmentRow,
  InstallmentGroupInsertPayload,
  InstallmentInsertPayload,
  HouseholdMemberRow,
  ResponsibilityScope,
  BotConversationRow,
  ObligationRow,
  ObligationInsert,
  ObligationStatus,
  MaterializeObligationPaymentResult,
  SettleCardBillResult,
  ImportSource,
  SourceCategoryMappingRow,
  ImportItemClaimRow,
  ImportRowRow,
} from "./types.js";

export type AppSupabaseClient = SupabaseClient<Database>;

// ---------------------------------------------------------------------------
// Pure mappers / query builders (no I/O — unit-testable).
// ---------------------------------------------------------------------------

/**
 * Build the insert payload for a transaction from a validated domain draft.
 *
 * Pure: performs no I/O. Money is taken straight from the draft's integer
 * cents, payment is mapped to the account/card column pair, and responsibility
 * is split into scope + optional user id to match the table's CHECK constraint.
 */
export function transactionInsertFromDraft(
  draft: TransactionDraft,
  options: { importBatchId?: string; installmentId?: string } = {},
): TransactionInsert {
  const isUser = draft.responsibility.scope === "user";
  return {
    household_id: draft.householdId,
    kind: draft.kind,
    amount_cents: draft.amount.cents,
    occurred_on: draft.occurredOn,
    description: draft.description,
    category_id: draft.category.categoryId ?? null,
    subcategory_id: draft.category.subcategoryId ?? null,
    account_id:
      draft.payment.type === "account" ? draft.payment.accountId : null,
    credit_card_id:
      draft.payment.type === "card" ? draft.payment.creditCardId : null,
    installment_id: options.installmentId ?? null,
    responsibility_scope: isUser ? "user" : "household",
    responsible_user_id:
      draft.responsibility.scope === "user"
        ? draft.responsibility.userId
        : null,
    created_by_user_id: draft.createdByUserId,
    import_batch_id: options.importBatchId ?? null,
  };
}

/** A persisted transaction with money surfaced as a domain `MoneyAmount`. */
export type PersistedTransaction = {
  id: string;
  householdId: string;
  kind: TransactionKind;
  amount: MoneyAmount;
  occurredOn: string;
  description: string;
  categoryId: string | null;
  subcategoryId: string | null;
  createdByUserId: string;
};

/** Map a raw transaction row back to a domain-shaped object. Pure. */
export function mapTransactionRow(row: TransactionRow): PersistedTransaction {
  return {
    id: row.id,
    householdId: row.household_id,
    kind: row.kind,
    amount: brl(row.amount_cents),
    occurredOn: row.occurred_on,
    description: row.description,
    categoryId: row.category_id,
    subcategoryId: row.subcategory_id,
    createdByUserId: row.created_by_user_id,
  };
}

/** Inclusive ISO date bounds (YYYY-MM-DD) for a `YYYY-MM` month. Pure. */
export function monthDateRange(month: string): { start: string; end: string } {
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month);
  if (match === null) {
    throw new Error(`Invalid month "${month}", expected YYYY-MM`);
  }
  const year = Number.parseInt(match[1] as string, 10);
  const monthNum = Number.parseInt(match[2] as string, 10);
  const start = `${month}-01`;
  // Last day of the month: day 0 of next month.
  const lastDay = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
  const end = `${month}-${String(lastDay).padStart(2, "0")}`;
  return { start, end };
}

export type MonthlySummary = {
  month: string;
  incomeCents: number;
  expenseCents: number;
  /** income - expense, in integer cents (can be negative). */
  balanceCents: number;
};

/**
 * Reduce a set of transaction rows into a monthly income/expense/balance
 * summary. Pure: callers fetch the month's rows (via RLS) and pass them here,
 * which keeps the aggregation logic testable without a database. `transfer`
 * rows are ignored for the income/expense totals, and a card refund reduces
 * expenses instead of counting as income.
 */
export function summarizeMonth(
  month: string,
  rows: Pick<TransactionRow, "kind" | "amount_cents" | "credit_card_id">[],
): MonthlySummary {
  let incomeCents = 0;
  let expenseCents = 0;
  for (const row of rows) {
    if (row.kind === "expense") {
      expenseCents += row.amount_cents;
    } else if (row.kind === "income" && row.credit_card_id !== null) {
      expenseCents -= row.amount_cents;
    } else if (row.kind === "income") {
      incomeCents += row.amount_cents;
    }
  }
  return {
    month,
    incomeCents,
    expenseCents,
    balanceCents: incomeCents - expenseCents,
  };
}

// ---------------------------------------------------------------------------
// Dashboard aggregation (Task 10).
//
// The monthly dashboard is deliberately simple (no charts/projections). These
// pure reducers turn RLS-scoped row sets into the numbers the dashboard cards
// show, so the aggregation stays unit-testable without a database.
// ---------------------------------------------------------------------------

/** Current Casa `YYYY-MM` month string. Pure given `now`. */
export function currentMonth(now: Date = new Date()): string {
  return currentHouseholdMonth(now);
}

export type CardPressure = {
  month: string;
  /** Sum of this month's card transactions booked directly on a card. */
  directCents: number;
  /** Sum of this month's installment parcels (due_month === month). */
  installmentCents: number;
  /** directCents + installmentCents — the month's total card pressure. */
  totalCents: number;
};

/**
 * Reduce this month's card-paid transactions and due installments into a single
 * card-pressure figure. Pure: callers fetch the rows (RLS-scoped) and pass them
 * here. Refunds reduce direct charges. Bill payments are transfers.
 */
export function summarizeCardPressure(
  month: string,
  cardTransactions: Pick<TransactionRow, "kind" | "amount_cents">[],
  dueInstallments: Pick<InstallmentRow, "amount_cents">[],
): CardPressure {
  let directCents = 0;
  for (const tx of cardTransactions) {
    if (tx.kind === "expense") {
      directCents += tx.amount_cents;
    } else if (tx.kind === "income") {
      directCents -= tx.amount_cents;
    }
  }
  let installmentCents = 0;
  for (const parcel of dueInstallments) {
    installmentCents += parcel.amount_cents;
  }
  return {
    month,
    directCents,
    installmentCents,
    totalCents: directCents + installmentCents,
  };
}

/** One upcoming installment parcel, surfaced for the dashboard. */
export type UpcomingInstallment = {
  id: string;
  description: string;
  number: number;
  installmentCount: number;
  amountCents: number;
  dueMonth: string;
  creditCardId: string;
};

/** Pure: map an installment row to the dashboard's upcoming-parcel shape. */
export function mapUpcomingInstallment(
  row: Pick<
    InstallmentRow,
    | "id"
    | "description"
    | "number"
    | "installment_count"
    | "amount_cents"
    | "due_month"
    | "credit_card_id"
  >,
): UpcomingInstallment {
  return {
    id: row.id,
    description: row.description,
    number: row.number,
    installmentCount: row.installment_count,
    amountCents: row.amount_cents,
    dueMonth: row.due_month,
    creditCardId: row.credit_card_id,
  };
}

/** A transaction surfaced in the dashboard's "recent" / "pending review" lists. */
export type DashboardTransaction = {
  id: string;
  kind: TransactionKind;
  amountCents: number;
  occurredOn: string;
  description: string;
  hasCategory: boolean;
  onCard: boolean;
};

/** Pure: map a transaction row to the dashboard's list shape. */
export function mapDashboardTransaction(
  row: Pick<
    TransactionRow,
    | "id"
    | "kind"
    | "amount_cents"
    | "occurred_on"
    | "description"
    | "category_id"
    | "credit_card_id"
  >,
): DashboardTransaction {
  return {
    id: row.id,
    kind: row.kind,
    amountCents: row.amount_cents,
    occurredOn: row.occurred_on,
    description: row.description,
    hasCategory: row.category_id !== null,
    onCard: row.credit_card_id !== null,
  };
}

/** An expense surfaced in the bot's latest-registered list. */
export type RecentExpense = {
  id: string;
  amountCents: number;
  occurredOn: string;
  description: string;
  categoryId: string | null;
  subcategoryId: string | null;
  accountId: string | null;
  creditCardId: string | null;
  responsibleUserId: string | null;
};

/** Pure: map a transaction row to the bot's recent-expense shape. */
export function mapRecentExpense(
  row: Pick<
    TransactionRow,
    | "id"
    | "amount_cents"
    | "occurred_on"
    | "description"
    | "category_id"
    | "subcategory_id"
    | "account_id"
    | "credit_card_id"
    | "responsible_user_id"
  >,
): RecentExpense {
  return {
    id: row.id,
    amountCents: row.amount_cents,
    occurredOn: row.occurred_on,
    description: row.description,
    categoryId: row.category_id,
    subcategoryId: row.subcategory_id,
    accountId: row.account_id,
    creditCardId: row.credit_card_id,
    responsibleUserId: row.responsible_user_id,
  };
}

/**
 * Decide whether a transaction needs review. In the MVP an item "needs review"
 * when it has no macro category yet (imports and quick bot entries can land
 * uncategorized). Pure so the rule lives in one place. `transfer` rows are not
 * surfaced for review.
 */
export function needsReview(
  row: Pick<TransactionRow, "kind" | "category_id">,
): boolean {
  return row.kind !== "transfer" && row.category_id === null;
}

// ---------------------------------------------------------------------------
// Repository functions (I/O — require an authenticated client).
// ---------------------------------------------------------------------------

/**
 * PostgREST caps every response at `max_rows` (1000 in the Supabase stack), so
 * a single `.select()` silently truncates once a query matches more rows than
 * that. For money TOTALS summed client-side (a month's transactions, a card's
 * charges) that truncation would under-report without any error. This helper
 * pages through with `.range()` until a short page proves the set is
 * exhausted, so the sums stay correct at any scale.
 *
 * `pageQuery(from, to)` must return the SAME filtered query with `.range`
 * applied — an awaitable `{ data, error }`. The fake stores used in tests
 * implement `.range()`, so this is exercised offline too.
 */
const PAGE_SIZE = 1000;

type RowPage<T> = PromiseLike<{
  data: T[] | null;
  error: { message: string } | null;
}>;

export async function fetchAllRows<T>(
  label: string,
  pageQuery: (from: number, to: number) => RowPage<T>,
): Promise<T[]> {
  const all: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await pageQuery(from, from + PAGE_SIZE - 1);
    if (error !== null) {
      throw new Error(`${label} failed: ${error.message}`);
    }
    const rows = data ?? [];
    all.push(...rows);
    if (rows.length < PAGE_SIZE) {
      break;
    }
  }
  return all;
}

/**
 * Persist a transaction from a validated domain draft and return the stored
 * row mapped back to a domain shape. RLS guarantees the insert is rejected if
 * the caller is not a member of `draft.householdId`.
 */
export async function createTransaction(
  client: AppSupabaseClient,
  draft: TransactionDraft,
  options: { importBatchId?: string; installmentId?: string } = {},
): Promise<PersistedTransaction> {
  const payload = transactionInsertFromDraft(draft, options);
  const { data, error } = await client
    .from("transactions")
    .insert(payload)
    .select("*")
    .single();
  if (error !== null) {
    throw new Error(`createTransaction failed: ${error.message}`);
  }
  return mapTransactionRow(data as TransactionRow);
}

/**
 * Look up active macro categories for a household, ordered by name. RLS scopes
 * the result to households the caller belongs to.
 */
export async function findCategoriesByHousehold(
  client: AppSupabaseClient,
  householdId: string,
): Promise<CategoryRow[]> {
  const { data, error } = await client
    .from("categories")
    .select("*")
    .eq("household_id", householdId)
    .eq("is_active", true)
    .order("name", { ascending: true });
  if (error !== null) {
    throw new Error(`findCategoriesByHousehold failed: ${error.message}`);
  }
  return (data ?? []) as CategoryRow[];
}

/** Look up active subcategories under one macro category. */
export async function findSubcategoriesByCategory(
  client: AppSupabaseClient,
  householdId: string,
  categoryId: string,
): Promise<SubcategoryRow[]> {
  const { data, error } = await client
    .from("subcategories")
    .select("*")
    .eq("household_id", householdId)
    .eq("category_id", categoryId)
    .eq("is_active", true)
    .order("name", { ascending: true });
  if (error !== null) {
    throw new Error(`findSubcategoriesByCategory failed: ${error.message}`);
  }
  return (data ?? []) as SubcategoryRow[];
}

/**
 * Read the current-month income/expense/balance summary for a household.
 * Fetches the month's transaction rows (RLS-scoped) and reduces them with the
 * pure `summarizeMonth` helper.
 */
export async function getMonthlySummary(
  client: AppSupabaseClient,
  householdId: string,
  month: string,
): Promise<MonthlySummary> {
  const { start, end } = monthDateRange(month);
  const rows = await fetchAllRows<
    Pick<TransactionRow, "kind" | "amount_cents" | "credit_card_id">
  >("getMonthlySummary", (from, to) =>
    client
      .from("transactions")
      .select("kind, amount_cents, credit_card_id")
      .eq("household_id", householdId)
      .gte("occurred_on", start)
      .lte("occurred_on", end)
      .order("id")
      .range(from, to),
  );
  return summarizeMonth(month, rows);
}

// ---------------------------------------------------------------------------
// Import batches (Task 5).
//
// We persist ONLY the batch metadata — source, status, and row counts — never
// the original file bytes (privacy decision: raw imports are not retained). The
// row-level `import_rows` table can carry minimal normalized fields, but the web
// action records just the summary batch by default. RLS scopes every write to
// the caller's household.
// ---------------------------------------------------------------------------

/**
 * List a household's accounts (checking + investment), ordered by name. Used by
 * the import UI to pick the target account for the batch. RLS scopes the result.
 */
export async function findAccountsByHousehold(
  client: AppSupabaseClient,
  householdId: string,
): Promise<AccountRow[]> {
  const { data, error } = await client
    .from("accounts")
    .select("*")
    .eq("household_id", householdId)
    .order("name", { ascending: true });
  if (error !== null) {
    throw new Error(`findAccountsByHousehold failed: ${error.message}`);
  }
  return (data ?? []) as AccountRow[];
}

/**
 * Persist an import batch summary and return the stored row. The caller passes
 * an explicit `household_id` (double-enforced by RLS) and the source/status plus
 * counts. The raw file is never part of this payload.
 */
export async function createImportBatch(
  client: AppSupabaseClient,
  payload: ImportBatchInsert,
): Promise<ImportBatchRow> {
  const { data, error } = await client
    .from("import_batches")
    .insert(payload)
    .select("*")
    .single();
  if (error !== null) {
    throw new Error(`createImportBatch failed: ${error.message}`);
  }
  return data as ImportBatchRow;
}

/**
 * Atomically confirm a reviewed import: create the import_batch, bulk-insert the
 * kept transactions linked to that batch via `import_batch_id`, and write the
 * per-row `import_rows` audit trail — all in ONE transaction. Returns the stored
 * batch plus the count of transactions actually written.
 *
 * Atomicity: this calls the `confirm_import` plpgsql function (see
 * supabase/migrations/0004_confirm_import.sql), whose body runs in a single
 * transaction — so the previous per-row insert LOOP (with the batch created
 * AFTER the rows, no import_batch_id link, and no audit trail) can no longer
 * leave transactions unlinked or the batch counts disagreeing with what was
 * written. The function is SECURITY DEFINER and re-asserts household membership
 * (via `is_household_member`) before writing, preserving the RLS/household
 * isolation the table policies enforce. The caller still validates each row into
 * a draft in TypeScript, so the domain rules + per-row error reporting stay in
 * the app; the parcels' batch link + audit `transaction_id` are set server-side.
 */
export async function confirmImport(
  client: AppSupabaseClient,
  batch: ConfirmImportBatchPayload,
  rows: ConfirmImportRowPayload[],
): Promise<ConfirmImportResult> {
  const { data, error } = await client.rpc("confirm_import", {
    batch_payload: batch,
    rows_payload: rows,
  });
  if (error !== null) {
    throw new Error(`confirmImport failed: ${error.message}`);
  }
  const result = data as ConfirmImportResult;
  return {
    batch: result.batch,
    imported_rows: result.imported_rows ?? 0,
  };
}

/**
 * Atomically confirm a retry-safe import containing flat transactions and/or
 * reconstructed installment purchases. The database owns claim acquisition,
 * duplicate disposition, artifact linkage, and all persisted counts.
 *
 * Reusing the same `(household_id, request_key)` with the same payload hash
 * returns the original result. Reusing it with another hash is rejected.
 */
export async function confirmImportV2(
  client: AppSupabaseClient,
  batch: ConfirmImportV2BatchPayload,
  items: ConfirmImportV2Item[],
): Promise<ConfirmImportV2Result> {
  const rpc = items.some(
    (item) => "replace_transaction" in item && item.replace_transaction,
  )
    ? "confirm_import_with_replacements"
    : "confirm_import_v2";
  const { data, error } = await client.rpc(rpc, {
    batch_payload: batch,
    items_payload: items,
  });
  if (error !== null) {
    throw new Error(`confirmImportV2 failed: ${error.message}`);
  }
  return data as ConfirmImportV2Result;
}

/** Atomically reserve the per-preview paid fallback cap. Replays receive zero. */
export async function reserveImportAiPaidItems(
  client: AppSupabaseClient,
  args: {
    householdId: string;
    budgetKey: string;
    attemptKey: string;
    requestedItems: number;
    previewMaxItems: number;
    createdByUserId: string;
  },
): Promise<number> {
  const { data, error } = await client.rpc("reserve_import_ai_paid_items", {
    target_household_id: args.householdId,
    target_budget_key: args.budgetKey,
    target_attempt_key: args.attemptKey,
    requested_items: args.requestedItems,
    preview_max_items: args.previewMaxItems,
    target_created_by_user_id: args.createdByUserId,
  });
  if (error !== null) {
    throw new Error(`reserveImportAiPaidItems failed: ${error.message}`);
  }
  return Number(data ?? 0);
}

/** Complete persisted telemetry for one paid fallback attempt. */
export async function recordImportAiPaidResult(
  client: AppSupabaseClient,
  args: {
    householdId: string;
    attemptKey: string;
    provider: string;
    model: string;
    outcome: "success" | "invalid_schema" | "error";
    resolvedItems: number;
    latencyMs: number;
  },
): Promise<void> {
  const { error } = await client.rpc("record_import_ai_paid_result", {
    target_household_id: args.householdId,
    target_attempt_key: args.attemptKey,
    target_provider: args.provider,
    target_model: args.model,
    target_outcome: args.outcome,
    target_resolved_items: args.resolvedItems,
    target_latency_ms: args.latencyMs,
  });
  if (error !== null) {
    throw new Error(`recordImportAiPaidResult failed: ${error.message}`);
  }
}

/** Atomically claim a short-lived internal-request nonce across bot replicas. */
export async function claimImportSuggestionNonce(
  client: AppSupabaseClient,
  nonce: string,
  expiresAt: Date,
): Promise<boolean> {
  const { data, error } = await client.rpc("claim_import_suggestion_nonce", {
    target_nonce: nonce,
    target_expires_at: expiresAt.toISOString(),
  });
  if (error !== null) {
    throw new Error(`claimImportSuggestionNonce failed: ${error.message}`);
  }
  return data === true;
}

/** Exact active claims used to mark already-imported rows during preview. */
export async function findImportItemClaims(
  client: AppSupabaseClient,
  householdId: string,
  source: ImportSource,
  fingerprintVersion: number,
  baseFingerprints: string[],
): Promise<ImportItemClaimRow[]> {
  const unique = [...new Set(baseFingerprints)];
  if (unique.length === 0) return [];
  const claims: ImportItemClaimRow[] = [];
  // Bound PostgREST URLs even for large statements with SHA-256 identities.
  const batchSize = 50;
  const concurrency = 4;
  for (
    let offset = 0;
    offset < unique.length;
    offset += batchSize * concurrency
  ) {
    const window = unique.slice(offset, offset + batchSize * concurrency);
    const results = await Promise.allSettled(
      Array.from({ length: Math.ceil(window.length / batchSize) }, (_, index) =>
        client
          .from("import_item_claims")
          .select("*")
          .eq("household_id", householdId)
          .eq("source", source)
          .eq("fingerprint_version", fingerprintVersion)
          .in(
            "base_fingerprint",
            window.slice(index * batchSize, (index + 1) * batchSize),
          ),
      ),
    );
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
      const { data, error } = result.value;
      if (error !== null) {
        throw new Error(`findImportItemClaims failed: ${error.message}`);
      }
      claims.push(...((data ?? []) as ImportItemClaimRow[]));
    }
  }
  return claims;
}

/** Prior audited dispositions for an exact raw-file replay (review context only). */
export async function findImportRowsByFileFingerprint(
  client: AppSupabaseClient,
  householdId: string,
  source: ImportSource,
  fileFingerprint: string,
): Promise<ImportRowRow[]> {
  const { data: batches, error: batchError } = await client
    .from("import_batches")
    .select("id")
    .eq("household_id", householdId)
    .eq("source", source)
    .eq("file_fingerprint", fileFingerprint);
  if (batchError !== null) {
    throw new Error(
      `findImportRowsByFileFingerprint failed: ${batchError.message}`,
    );
  }
  const batchIds = (batches ?? []).map((batch) => batch.id);
  if (batchIds.length === 0) return [];
  const { data, error } = await client
    .from("import_rows")
    .select("*")
    .eq("household_id", householdId)
    .in("import_batch_id", batchIds)
    .order("created_at", { ascending: false });
  if (error !== null) {
    throw new Error(`findImportRowsByFileFingerprint failed: ${error.message}`);
  }
  return (data ?? []) as ImportRowRow[];
}

export async function findImportBatchById(
  client: AppSupabaseClient,
  householdId: string,
  batchId: string,
): Promise<ImportBatchRow | null> {
  const { data, error } = await client
    .from("import_batches")
    .select("*")
    .eq("household_id", householdId)
    .eq("id", batchId)
    .maybeSingle();
  if (error !== null)
    throw new Error(`findImportBatchById failed: ${error.message}`);
  return (data as ImportBatchRow | null) ?? null;
}

/** Legacy-v1 duplicate bridge for artifacts created before item claims existed. */
export async function findTransactionsForInstrumentBetween(
  client: AppSupabaseClient,
  householdId: string,
  instrument: { type: "account" | "credit_card"; id: string },
  fromDate: string,
  toDate: string,
): Promise<TransactionRow[]> {
  let query = client
    .from("transactions")
    .select("*")
    .eq("household_id", householdId)
    .gte("occurred_on", fromDate)
    .lte("occurred_on", toDate);
  query =
    instrument.type === "account"
      ? query.eq("account_id", instrument.id)
      : query.eq("credit_card_id", instrument.id);
  const { data, error } = await query;
  if (error !== null) {
    throw new Error(
      `findTransactionsForInstrumentBetween failed: ${error.message}`,
    );
  }
  return (data ?? []) as TransactionRow[];
}

/** Paginate the full candidate set; never silently hide a second match. */
export async function findManualExpensesBetween(
  client: AppSupabaseClient,
  householdId: string,
  fromDate: string,
  toDate: string,
): Promise<TransactionRow[]> {
  const result: TransactionRow[] = [];
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await client
      .from("transactions")
      .select("*")
      .eq("household_id", householdId)
      .eq("kind", "expense")
      .is("installment_id", null)
      .is("import_batch_id", null)
      .is("obligation_id", null)
      .gte("occurred_on", fromDate)
      .lte("occurred_on", toDate)
      .order("id")
      .range(offset, offset + 499);
    if (error !== null)
      throw new Error(`findManualExpensesBetween failed: ${error.message}`);
    result.push(...(data ?? []));
    if ((data?.length ?? 0) < 500) return result;
  }
}

export async function listImportRowsByBatchId(
  client: AppSupabaseClient,
  householdId: string,
  batchId: string,
): Promise<ImportRowRow[]> {
  const { data, error } = await client
    .from("import_rows")
    .select("*")
    .eq("household_id", householdId)
    .eq("import_batch_id", batchId)
    .order("source_line", { ascending: true });
  if (error !== null)
    throw new Error(`listImportRowsByBatchId failed: ${error.message}`);
  return (data ?? []) as ImportRowRow[];
}

// ---------------------------------------------------------------------------
// Category cleanup + categorization memory (Task 6).
//
// These power the web "Categorias" cleanup UI: list (including archived)
// categories/subcategories, archive a category, merge one category into
// another, and manage explainable categorization-memory patterns. Every call
// is RLS-scoped by `household_id`; we also pass `household_id` explicitly so a
// caller can never widen the blast radius beyond a single household.
// ---------------------------------------------------------------------------

/**
 * Resolve the household from the authenticated caller's active membership.
 * A user has at most one active membership; RLS limits this query to it.
 */
export async function findHouseholdIdForCurrentUser(
  client: AppSupabaseClient,
): Promise<string | null> {
  const { data, error } = await client
    .from("household_members")
    .select("household_id")
    .eq("is_active", true)
    .limit(1)
    .maybeSingle();
  if (error !== null) {
    throw new Error(`findHouseholdIdForCurrentUser failed: ${error.message}`);
  }
  return data?.household_id ?? null;
}

export type CurrentHousehold = {
  id: string;
  name: string;
  theme: HouseholdTheme;
};

/**
 * The caller's household with its validated theme. RLS shows exactly the one
 * household of the caller's membership. An invalid theme document falls back
 * to Esmeralda and logs a warning naming the household.
 */
export async function getCurrentHousehold(
  client: AppSupabaseClient,
): Promise<CurrentHousehold> {
  const { data, error } = await client
    .from("households")
    .select("id, name, theme")
    .limit(1)
    .single();
  if (error !== null) {
    throw new Error(`getCurrentHousehold failed: ${error.message}`);
  }
  const { theme, valid } = parseHouseholdTheme(data.theme);
  if (!valid) {
    console.warn(`household ${data.id} has an invalid theme document`);
  }
  return { id: data.id, name: data.name, theme };
}

/** List ALL macro categories for a household (active and archived), by name. */
export async function listAllCategories(
  client: AppSupabaseClient,
  householdId: string,
): Promise<CategoryRow[]> {
  const { data, error } = await client
    .from("categories")
    .select("*")
    .eq("household_id", householdId)
    .order("name", { ascending: true });
  if (error !== null) {
    throw new Error(`listAllCategories failed: ${error.message}`);
  }
  return (data ?? []) as CategoryRow[];
}

/** List ALL subcategories for a household (active and archived), by name. */
export async function listAllSubcategories(
  client: AppSupabaseClient,
  householdId: string,
): Promise<SubcategoryRow[]> {
  const { data, error } = await client
    .from("subcategories")
    .select("*")
    .eq("household_id", householdId)
    .order("name", { ascending: true });
  if (error !== null) {
    throw new Error(`listAllSubcategories failed: ${error.message}`);
  }
  return (data ?? []) as SubcategoryRow[];
}

/**
 * Archive (soft-delete) a macro category by setting `is_active = false`. The
 * category is kept so historical transactions retain their reference; it just
 * disappears from active pickers. RLS scopes the update to the household.
 */
export async function archiveCategory(
  client: AppSupabaseClient,
  householdId: string,
  categoryId: string,
): Promise<void> {
  const { error } = await client
    .from("categories")
    .update({ is_active: false })
    .eq("household_id", householdId)
    .eq("id", categoryId);
  if (error !== null) {
    throw new Error(`archiveCategory failed: ${error.message}`);
  }
}

/** Re-activate an archived macro category. */
export async function restoreCategory(
  client: AppSupabaseClient,
  householdId: string,
  categoryId: string,
): Promise<void> {
  const { error } = await client
    .from("categories")
    .update({ is_active: true })
    .eq("household_id", householdId)
    .eq("id", categoryId);
  if (error !== null) {
    throw new Error(`restoreCategory failed: ${error.message}`);
  }
}

/** Re-activate an archived subcategory under its household. */
export async function restoreSubcategory(
  client: AppSupabaseClient,
  householdId: string,
  subcategoryId: string,
): Promise<void> {
  const { error } = await client
    .from("subcategories")
    .update({ is_active: true })
    .eq("household_id", householdId)
    .eq("id", subcategoryId);
  if (error !== null) {
    throw new Error(`restoreSubcategory failed: ${error.message}`);
  }
}

/**
 * Create a new ACTIVE macro category for a household. Used by the Telegram
 * bot's category-creation flows (AI proposal accept + "nova categoria"); the
 * bot dedupes case/accent-insensitively BEFORE calling this, so the repo stays
 * a plain insert. `is_active` is set explicitly: the design requires the new
 * category to be usable immediately, with no approval queue.
 */
export async function createCategory(
  client: AppSupabaseClient,
  householdId: string,
  name: string,
  kind: CategoryRow["kind"] = "expense",
): Promise<CategoryRow> {
  const { data, error } = await client
    .from("categories")
    // Defaults to expense: the bot only registers expenses.
    .insert({
      household_id: householdId,
      name,
      kind,
      is_active: true,
    })
    .select("*")
    .single();
  if (error !== null) {
    throw new Error(`createCategory failed: ${error.message}`);
  }
  return data as CategoryRow;
}

/**
 * Create a new ACTIVE subcategory under an existing macro category. The caller
 * is responsible for deduping names under the parent before inserting.
 */
export async function createSubcategory(
  client: AppSupabaseClient,
  householdId: string,
  categoryId: string,
  name: string,
): Promise<SubcategoryRow> {
  const { data, error } = await client
    .from("subcategories")
    .insert({
      household_id: householdId,
      category_id: categoryId,
      name,
      is_active: true,
    })
    .select("*")
    .single();
  if (error !== null) {
    throw new Error(`createSubcategory failed: ${error.message}`);
  }
  return data as SubcategoryRow;
}

/**
 * Merge `sourceCategoryId` into `targetCategoryId`: re-point every transaction,
 * installment group, installment, subcategory, and categorization-memory row
 * from the source onto the target, then archive the now-empty source category.
 * This consolidates an existing taxonomy instead of creating new categories —
 * the spec's anti-sprawl goal. All updates are household-scoped.
 *
 * Atomicity: this calls the `merge_category` plpgsql function (see
 * supabase/migrations/0003_merge_category.sql), whose body runs in a single
 * transaction — so a failure mid-merge can no longer leave a PARTIAL state with
 * some rows re-pointed and the source still active. The function is SECURITY
 * DEFINER and re-asserts household membership (via `is_household_member`) before
 * writing, preserving the RLS/household isolation the table policies enforce.
 */
export async function mergeCategory(
  client: AppSupabaseClient,
  householdId: string,
  sourceCategoryId: string,
  targetCategoryId: string,
): Promise<void> {
  if (sourceCategoryId === targetCategoryId) {
    throw new Error("mergeCategory: source and target must differ");
  }

  const { error } = await client.rpc("merge_category", {
    target_household_id: householdId,
    source_category_id: sourceCategoryId,
    target_category_id: targetCategoryId,
  });
  if (error !== null) {
    throw new Error(`mergeCategory failed: ${error.message}`);
  }
}

/** List all categorization-memory patterns for a household (active first). */
export async function listCategorizationMemory(
  client: AppSupabaseClient,
  householdId: string,
): Promise<CategorizationMemoryRow[]> {
  const { data, error } = await client
    .from("categorization_memory")
    .select("*")
    .eq("household_id", householdId)
    .order("is_active", { ascending: false })
    .order("pattern", { ascending: true });
  if (error !== null) {
    throw new Error(`listCategorizationMemory failed: ${error.message}`);
  }
  return (data ?? []) as CategorizationMemoryRow[];
}

/** Only the ACTIVE memory patterns for a household — used by the engine store. */
export async function listActiveCategorizationMemory(
  client: AppSupabaseClient,
  householdId: string,
): Promise<CategorizationMemoryRow[]> {
  const { data, error } = await client
    .from("categorization_memory")
    .select("*")
    .eq("household_id", householdId)
    .eq("is_active", true)
    .order("pattern", { ascending: true });
  if (error !== null) {
    throw new Error(`listActiveCategorizationMemory failed: ${error.message}`);
  }
  return (data ?? []) as CategorizationMemoryRow[];
}

/** Active, explicitly learned source-label mappings for import preview. */
export async function listSourceCategoryMappings(
  client: AppSupabaseClient,
  householdId: string,
  source: ImportSource,
  rowKind?: "expense" | "income",
): Promise<SourceCategoryMappingRow[]> {
  let query = client
    .from("source_category_mappings")
    .select("*")
    .eq("household_id", householdId)
    .eq("source", source)
    .eq("is_active", true);
  if (rowKind !== undefined) {
    query = query.eq("row_kind", rowKind);
  }
  const { data, error } = await query.order("normalized_label", {
    ascending: true,
  });
  if (error !== null) {
    throw new Error(`listSourceCategoryMappings failed: ${error.message}`);
  }
  return (data ?? []) as SourceCategoryMappingRow[];
}

/**
 * Insert a categorization-memory pattern (e.g. mapping an old/imported category
 * name to a current one, or recording a confirmed correction). `household_id`
 * is required on the payload and double-enforced by RLS.
 */
export async function createCategorizationMemory(
  client: AppSupabaseClient,
  payload: CategorizationMemoryInsert,
): Promise<CategorizationMemoryRow> {
  const { data, error } = await client
    .from("categorization_memory")
    .insert(payload)
    .select("*")
    .single();
  if (error !== null) {
    throw new Error(`createCategorizationMemory failed: ${error.message}`);
  }
  return data as CategorizationMemoryRow;
}

/** Enable/disable a memory pattern without deleting it (auditable history). */
export async function setCategorizationMemoryActive(
  client: AppSupabaseClient,
  householdId: string,
  memoryId: string,
  isActive: boolean,
): Promise<void> {
  const { error } = await client
    .from("categorization_memory")
    .update({ is_active: isActive })
    .eq("household_id", householdId)
    .eq("id", memoryId);
  if (error !== null) {
    throw new Error(`setCategorizationMemoryActive failed: ${error.message}`);
  }
}

// ---------------------------------------------------------------------------
// Bot interactions (auditing).
//
// Every bot turn is recorded for auditing (channel, who, what, the suggested
// confidence/explanation, and the resulting transaction id). The bot goes
// through this repository instead of writing the table directly so every write
// path stays in one place; `household_id` is required on the payload and
// double-enforced by RLS.
// ---------------------------------------------------------------------------

/**
 * Persist a bot interaction audit row and return the stored row. The caller
 * passes an explicit `household_id` (double-enforced by RLS) plus the channel,
 * input kind, and the optional suggestion/transaction details.
 */
export async function createBotInteraction(
  client: AppSupabaseClient,
  payload: BotInteractionInsert,
): Promise<BotInteractionRow> {
  const { data, error } = await client
    .from("bot_interactions")
    .insert(payload)
    .select("*")
    .single();
  if (error !== null) {
    throw new Error(`createBotInteraction failed: ${error.message}`);
  }
  return data as BotInteractionRow;
}

// ---------------------------------------------------------------------------
// Accounts, investment buckets (caixinhas), and credit cards (Task 9).
//
// These power the web "Contas", "Investimentos", and "Cartões" screens. Each
// repository is household-scoped: callers pass an explicit `household_id` and RLS
// double-enforces it. The pure `*Insert` builders carry no I/O so they are
// unit-tested without a live database (they normalize names and shape the row).
// ---------------------------------------------------------------------------

/** Pure: build a household-scoped account insert payload (trims the name). */
export function accountInsert(input: {
  householdId: string;
  kind: AccountKind;
  name: string;
}): Pick<AccountRow, "household_id" | "kind" | "name"> {
  return {
    household_id: input.householdId,
    kind: input.kind,
    name: input.name.trim(),
  };
}

/**
 * Pure: build a household-scoped investment bucket (caixinha) insert payload.
 * The slug is derived from the trimmed name.
 */
export function investmentBucketInsert(input: {
  householdId: string;
  name: string;
}): Pick<InvestmentBucketRow, "household_id" | "slug" | "name"> {
  const name = input.name.trim();
  return {
    household_id: input.householdId,
    slug: slugifyBucketName(name),
    name,
  };
}

/** Pure: build a household-scoped credit card insert payload. */
export function creditCardInsert(input: {
  householdId: string;
  name: string;
  closingDay?: number;
  dueDay?: number;
}): Pick<CreditCardRow, "household_id" | "name" | "closing_day" | "due_day"> {
  return {
    household_id: input.householdId,
    name: input.name.trim(),
    closing_day: input.closingDay ?? null,
    due_day: input.dueDay ?? null,
  };
}

/**
 * Pure: map a domain `InstallmentPlan` parent group into the DB insert payload.
 * The plan is produced by `@family-finance/domain createInstallmentPlan`, so the
 * money split / due-month logic lives in the domain, not here.
 */
export function installmentGroupInsertFromPlan(
  plan: InstallmentPlan,
  options: { idempotencyKey?: string } = {},
): InstallmentGroupInsertPayload {
  const { group } = plan;
  const isUser = group.responsibility.scope === "user";
  return {
    household_id: group.householdId,
    credit_card_id: group.creditCardId,
    description: group.description,
    total_amount_cents: group.totalAmount.cents,
    installment_count: group.installmentCount,
    purchased_on: group.purchasedOn,
    category_id: group.category.categoryId ?? null,
    subcategory_id: group.category.subcategoryId ?? null,
    responsibility_scope: isUser ? "user" : "household",
    responsible_user_id:
      group.responsibility.scope === "user"
        ? group.responsibility.userId
        : null,
    created_by_user_id: group.createdByUserId,
    idempotency_key: options.idempotencyKey ?? null,
  };
}

/**
 * Pure: map a domain `InstallmentPlan`'s generated parcels into DB insert rows,
 * linking each to the already-persisted parent group's id. The amounts and due
 * months come straight from the domain plan (they sum back to the total).
 */
export function installmentInsertsFromPlan(
  plan: InstallmentPlan,
  installmentGroupId: string,
): Array<
  Pick<
    InstallmentRow,
    | "household_id"
    | "installment_group_id"
    | "credit_card_id"
    | "number"
    | "installment_count"
    | "amount_cents"
    | "due_month"
    | "description"
    | "category_id"
    | "subcategory_id"
    | "responsibility_scope"
    | "responsible_user_id"
    | "created_by_user_id"
  >
> {
  return plan.installments.map((parcel) => {
    const isUser = parcel.responsibility.scope === "user";
    return {
      household_id: parcel.householdId,
      installment_group_id: installmentGroupId,
      credit_card_id: parcel.creditCardId,
      number: parcel.number,
      installment_count: parcel.installmentCount,
      amount_cents: parcel.amount.cents,
      due_month: parcel.dueMonth,
      description: parcel.description,
      category_id: parcel.category.categoryId ?? null,
      subcategory_id: parcel.category.subcategoryId ?? null,
      responsibility_scope: isUser ? "user" : "household",
      responsible_user_id:
        parcel.responsibility.scope === "user"
          ? parcel.responsibility.userId
          : null,
      created_by_user_id: parcel.createdByUserId,
    };
  });
}

/**
 * Pure: map a domain `InstallmentPlan`'s parcels into the RPC payload shape for
 * `create_installment_purchase`. Unlike `installmentInsertsFromPlan`, this omits
 * `installment_group_id`: the SQL function fills it from the group id it inserts
 * in the same transaction, so the caller never has to know it in advance.
 */
export function installmentInsertPayloadsFromPlan(
  plan: InstallmentPlan,
): InstallmentInsertPayload[] {
  return plan.installments.map((parcel) => {
    const isUser = parcel.responsibility.scope === "user";
    return {
      household_id: parcel.householdId,
      credit_card_id: parcel.creditCardId,
      number: parcel.number,
      installment_count: parcel.installmentCount,
      amount_cents: parcel.amount.cents,
      due_month: parcel.dueMonth,
      description: parcel.description,
      category_id: parcel.category.categoryId ?? null,
      subcategory_id: parcel.category.subcategoryId ?? null,
      responsibility_scope: isUser ? "user" : "household",
      responsible_user_id:
        parcel.responsibility.scope === "user"
          ? parcel.responsibility.userId
          : null,
      created_by_user_id: parcel.createdByUserId,
    };
  });
}

// --- Accounts (conta corrente / conta investimento) ------------------------

/** List ALL accounts for a household (checking + investment), ordered by name. */
export async function listAccounts(
  client: AppSupabaseClient,
  householdId: string,
): Promise<AccountRow[]> {
  const { data, error } = await client
    .from("accounts")
    .select("*")
    .eq("household_id", householdId)
    .order("name", { ascending: true });
  if (error !== null) {
    throw new Error(`listAccounts failed: ${error.message}`);
  }
  return (data ?? []) as AccountRow[];
}

/** Create an account (checking or investment). RLS scopes the insert. */
export async function createAccount(
  client: AppSupabaseClient,
  input: { householdId: string; kind: AccountKind; name: string },
): Promise<AccountRow> {
  const { data, error } = await client
    .from("accounts")
    .insert(accountInsert(input))
    .select("*")
    .single();
  if (error !== null) {
    throw new Error(`createAccount failed: ${error.message}`);
  }
  return data as AccountRow;
}

/** Rename an account. RLS scopes the update to the household. */
export async function updateAccount(
  client: AppSupabaseClient,
  householdId: string,
  accountId: string,
  changes: { name: string },
): Promise<void> {
  const { error } = await client
    .from("accounts")
    .update({ name: changes.name.trim() })
    .eq("household_id", householdId)
    .eq("id", accountId);
  if (error !== null) {
    throw new Error(`updateAccount failed: ${error.message}`);
  }
}

/** Delete an account. RLS scopes the delete; FK restrict blocks if in use. */
export async function deleteAccount(
  client: AppSupabaseClient,
  householdId: string,
  accountId: string,
): Promise<void> {
  const { error } = await client
    .from("accounts")
    .delete()
    .eq("household_id", householdId)
    .eq("id", accountId);
  if (error !== null) {
    throw new Error(`deleteAccount failed: ${error.message}`);
  }
}

// --- Investment buckets (caixinhas) ----------------------------------------

/** List investment buckets (caixinhas) for a household, ordered by name. */
export async function listInvestmentBuckets(
  client: AppSupabaseClient,
  householdId: string,
): Promise<InvestmentBucketRow[]> {
  const { data, error } = await client
    .from("investment_buckets")
    .select("*")
    .eq("household_id", householdId)
    .order("name", { ascending: true });
  if (error !== null) {
    throw new Error(`listInvestmentBuckets failed: ${error.message}`);
  }
  return (data ?? []) as InvestmentBucketRow[];
}

// pt-BR because the investments page shows them to the household directly.
const BUCKET_NAME_REQUIRED = "Informe um nome para o objetivo.";
const BUCKET_SLUG_TAKEN = "Já existe um objetivo com esse nome.";
const BUCKET_BALANCE_NOT_ZERO =
  "Só é possível excluir um objetivo com saldo zerado.";

/** Bucket errors written for the household; callers may show them as they are. */
export const BUCKET_USER_ERRORS: readonly string[] = [
  BUCKET_NAME_REQUIRED,
  BUCKET_SLUG_TAKEN,
  BUCKET_BALANCE_NOT_ZERO,
];

/** Postgres `unique_violation`, surfaced by PostgREST as the error code. */
const UNIQUE_VIOLATION = "23505";

/** A bucket name must contain a letter or digit, so it yields a slug. */
function requireBucketName(name: string): string {
  const trimmed = name.trim();
  if (slugifyBucketName(trimmed) === "") {
    throw new Error(BUCKET_NAME_REQUIRED);
  }
  return trimmed;
}

async function requireAvailableBucketName(
  client: AppSupabaseClient,
  householdId: string,
  name: string,
  exceptBucketId?: string,
): Promise<void> {
  const existing = await listInvestmentBuckets(client, householdId);
  if (
    existing.some(
      (bucket) =>
        bucket.id !== exceptBucketId &&
        bucket.name.toLocaleLowerCase("pt-BR") ===
          name.toLocaleLowerCase("pt-BR"),
    )
  ) {
    throw new Error(BUCKET_SLUG_TAKEN);
  }
}

/** Create a named goal with a household-unique name and slug. */
export async function createInvestmentBucket(
  client: AppSupabaseClient,
  input: { householdId: string; name: string },
): Promise<InvestmentBucketRow> {
  const name = requireBucketName(input.name);
  await requireAvailableBucketName(client, input.householdId, name);
  const { data, error } = await client
    .from("investment_buckets")
    .insert(investmentBucketInsert({ householdId: input.householdId, name }))
    .select("*")
    .single();
  if (error !== null) {
    throw new Error(
      error.code === UNIQUE_VIOLATION
        ? BUCKET_SLUG_TAKEN
        : `createInvestmentBucket failed: ${error.message}`,
    );
  }
  return data as InvestmentBucketRow;
}

/** Rename a bucket and its derived slug; RLS scopes the update. */
export async function renameInvestmentBucket(
  client: AppSupabaseClient,
  input: { householdId: string; bucketId: string; name: string },
): Promise<void> {
  const name = requireBucketName(input.name);
  await requireAvailableBucketName(
    client,
    input.householdId,
    name,
    input.bucketId,
  );
  const { error } = await client
    .from("investment_buckets")
    .update({ name, slug: slugifyBucketName(name) })
    .eq("household_id", input.householdId)
    .eq("id", input.bucketId);
  if (error !== null) {
    throw new Error(
      error.code === UNIQUE_VIOLATION
        ? BUCKET_SLUG_TAKEN
        : `renameInvestmentBucket failed: ${error.message}`,
    );
  }
}

/**
 * Delete an investment bucket whose balance is zero. The balance guard is part
 * of the delete itself; when nothing was deleted, a bucket that still exists
 * had money in it. RLS scopes both statements.
 */
export async function deleteInvestmentBucket(
  client: AppSupabaseClient,
  input: { householdId: string; bucketId: string },
): Promise<void> {
  const { data: deleted, error } = await client
    .from("investment_buckets")
    .delete()
    .eq("household_id", input.householdId)
    .eq("id", input.bucketId)
    .eq("balance_cents", 0)
    .select("id");
  if (error !== null) {
    throw new Error(`deleteInvestmentBucket failed: ${error.message}`);
  }
  if ((deleted ?? []).length > 0) {
    return;
  }
  const { data: remaining, error: readError } = await client
    .from("investment_buckets")
    .select("id")
    .eq("household_id", input.householdId)
    .eq("id", input.bucketId)
    .maybeSingle();
  if (readError !== null) {
    throw new Error(`deleteInvestmentBucket failed: ${readError.message}`);
  }
  if (remaining !== null) {
    throw new Error(BUCKET_BALANCE_NOT_ZERO);
  }
}

// --- Credit cards ----------------------------------------------------------

/** List credit cards for a household, ordered by name. */
export async function listCreditCards(
  client: AppSupabaseClient,
  householdId: string,
): Promise<CreditCardRow[]> {
  const { data, error } = await client
    .from("credit_cards")
    .select("*")
    .eq("household_id", householdId)
    .order("name", { ascending: true });
  if (error !== null) {
    throw new Error(`listCreditCards failed: ${error.message}`);
  }
  return (data ?? []) as CreditCardRow[];
}

/**
 * All installment groups of a household, for import-preview dedupe (spec §4).
 * Household-wide on purpose: the preview runs before a target card is chosen,
 * and a broader candidate set only ADDS visible, overridable "already exists"
 * flags. RLS re-checks the household filter.
 */
export async function listInstallmentGroupsByHousehold(
  client: AppSupabaseClient,
  householdId: string,
): Promise<InstallmentGroupRow[]> {
  const { data, error } = await client
    .from("installment_groups")
    .select("*")
    .eq("household_id", householdId);
  if (error !== null) {
    throw new Error(
      `listInstallmentGroupsByHousehold failed: ${error.message}`,
    );
  }
  return (data ?? []) as InstallmentGroupRow[];
}

/** Existing parcel rows for one billing month, used by import matching. */
export async function listInstallmentsByDueMonth(
  client: AppSupabaseClient,
  householdId: string,
  dueMonth: string,
): Promise<InstallmentRow[]> {
  return fetchAllRows<InstallmentRow>(
    "listInstallmentsByDueMonth",
    (from, to) =>
      client
        .from("installments")
        .select("*")
        .eq("household_id", householdId)
        .eq("due_month", dueMonth)
        .range(from, to),
  );
}

/** Minimal card-paid transaction summary for against-DB import dedupe. */
export type CardChargeSummary = {
  occurred_on: string;
  amount_cents: number;
  kind: string;
  description: string;
};

/**
 * Card-paid transactions of a household inside [startDate, endDate], for the
 * against-DB flat-charge dedupe (spec §4): a re-imported fatura must flag rows
 * already written instead of silently duplicating them.
 */
export async function findCardChargesBetween(
  client: AppSupabaseClient,
  householdId: string,
  startDate: string,
  endDate: string,
): Promise<CardChargeSummary[]> {
  // Paginated: a re-imported multi-month fatura can exceed the 1000-row cap,
  // and a truncated candidate set would flag real duplicates as new charges.
  return fetchAllRows<CardChargeSummary>("findCardChargesBetween", (from, to) =>
    client
      .from("transactions")
      .select("occurred_on, amount_cents, kind, description")
      .eq("household_id", householdId)
      .not("credit_card_id", "is", null)
      .gte("occurred_on", startDate)
      .lte("occurred_on", endDate)
      .range(from, to),
  );
}

/** Create a credit card. RLS scopes the insert to the household. */
export async function createCreditCard(
  client: AppSupabaseClient,
  input: {
    householdId: string;
    name: string;
    closingDay?: number;
    dueDay?: number;
  },
): Promise<CreditCardRow> {
  const { data, error } = await client
    .from("credit_cards")
    .insert(creditCardInsert(input))
    .select("*")
    .single();
  if (error !== null) {
    throw new Error(`createCreditCard failed: ${error.message}`);
  }
  return data as CreditCardRow;
}

/** Update a credit card's name and optional invoice days. */
export async function updateCreditCard(
  client: AppSupabaseClient,
  householdId: string,
  cardId: string,
  changes: { name: string; closingDay?: number; dueDay?: number },
): Promise<void> {
  const { error } = await client
    .from("credit_cards")
    .update({
      name: changes.name.trim(),
      closing_day: changes.closingDay ?? null,
      due_day: changes.dueDay ?? null,
    })
    .eq("household_id", householdId)
    .eq("id", cardId);
  if (error !== null) {
    throw new Error(`updateCreditCard failed: ${error.message}`);
  }
}

/** Delete a credit card. RLS scopes the delete; FK restrict blocks if in use. */
export async function deleteCreditCard(
  client: AppSupabaseClient,
  householdId: string,
  cardId: string,
): Promise<void> {
  const { error } = await client
    .from("credit_cards")
    .delete()
    .eq("household_id", householdId)
    .eq("id", cardId);
  if (error !== null) {
    throw new Error(`deleteCreditCard failed: ${error.message}`);
  }
}

/**
 * Persist a parcelado card purchase from a validated domain `InstallmentPlan`:
 * insert the parent installment group and all of its month-attributed parcels in
 * ONE transaction. Returns the stored group + installment rows.
 *
 * Atomicity: this calls the `create_installment_purchase` plpgsql function (see
 * supabase/migrations/0002_create_installment_purchase.sql), whose body runs in a
 * single transaction — so a failed parcel insert can no longer orphan a childless
 * group. The function is SECURITY DEFINER and re-asserts household membership
 * (via `is_household_member`) before writing, preserving the RLS/household
 * isolation the table policies enforce. The amounts/due months come from the
 * domain plan; the parcels' group link is set server-side from the inserted id.
 */
export async function createInstallmentPurchase(
  client: AppSupabaseClient,
  plan: InstallmentPlan,
  options: { idempotencyKey?: string } = {},
): Promise<{ group: InstallmentGroupRow; installments: InstallmentRow[] }> {
  const { data, error } = await client.rpc("create_installment_purchase", {
    group_payload: installmentGroupInsertFromPlan(plan, options),
    installments_payload: installmentInsertPayloadsFromPlan(plan),
  });
  if (error !== null) {
    throw new Error(`createInstallmentPurchase failed: ${error.message}`);
  }

  const result = data as {
    group: InstallmentGroupRow;
    installments: InstallmentRow[];
  };
  return {
    group: result.group,
    installments: result.installments ?? [],
  };
}

// ---------------------------------------------------------------------------
// Dashboard reads (Task 10) — all RLS-scoped by household_id.
// ---------------------------------------------------------------------------

/**
 * This month's card pressure for a household: direct card-paid transactions
 * (occurred in the month) plus installment parcels attributed to the month.
 * Reduced with the pure `summarizeCardPressure` helper.
 */
export async function getCardPressure(
  client: AppSupabaseClient,
  householdId: string,
  month: string,
): Promise<CardPressure> {
  const { start, end } = monthDateRange(month);

  const txData = await fetchAllRows<
    Pick<TransactionRow, "kind" | "amount_cents">
  >("getCardPressure(transactions)", (from, to) =>
    client
      .from("transactions")
      .select("kind, amount_cents")
      .eq("household_id", householdId)
      .not("credit_card_id", "is", null)
      .gte("occurred_on", start)
      .lte("occurred_on", end)
      .order("id")
      .range(from, to),
  );

  const instData = await fetchAllRows<Pick<InstallmentRow, "amount_cents">>(
    "getCardPressure(installments)",
    (from, to) =>
      client
        .from("installments")
        .select("amount_cents")
        .eq("household_id", householdId)
        .eq("due_month", month)
        .order("id")
        .range(from, to),
  );

  return summarizeCardPressure(month, txData, instData);
}

/**
 * Card pressure for ONE credit card in a month: direct card purchases plus
 * parcelas due that month, both scoped to `creditCardId`. Same reduction as
 * the household-wide `getCardPressure` (pure `summarizeCardPressure`); the
 * /resumo screen calls this per card for the "fatura projetada" list.
 */
export async function getCardPressureForCard(
  client: AppSupabaseClient,
  householdId: string,
  creditCardId: string,
  month: string,
): Promise<CardPressure> {
  const { start, end } = monthDateRange(month);

  const txData = await fetchAllRows<
    Pick<TransactionRow, "kind" | "amount_cents">
  >("getCardPressureForCard(transactions)", (from, to) =>
    client
      .from("transactions")
      .select("kind, amount_cents")
      .eq("household_id", householdId)
      .eq("credit_card_id", creditCardId)
      .gte("occurred_on", start)
      .lte("occurred_on", end)
      .order("id")
      .range(from, to),
  );

  const instData = await fetchAllRows<Pick<InstallmentRow, "amount_cents">>(
    "getCardPressureForCard(installments)",
    (from, to) =>
      client
        .from("installments")
        .select("amount_cents")
        .eq("household_id", householdId)
        .eq("credit_card_id", creditCardId)
        .eq("due_month", month)
        .order("id")
        .range(from, to),
  );

  return summarizeCardPressure(
    month,
    (txData ?? []) as Pick<TransactionRow, "kind" | "amount_cents">[],
    (instData ?? []) as Pick<InstallmentRow, "amount_cents">[],
  );
}

/**
 * Upcoming installment parcels from this month onward, ordered by due month,
 * limited for the dashboard. Surfaces "próximas parcelas relevantes".
 */
export async function findUpcomingInstallments(
  client: AppSupabaseClient,
  householdId: string,
  fromMonth: string,
  limit = 5,
): Promise<UpcomingInstallment[]> {
  const { data, error } = await client
    .from("installments")
    .select(
      "id, description, number, installment_count, amount_cents, due_month, credit_card_id",
    )
    .eq("household_id", householdId)
    .gte("due_month", fromMonth)
    .order("due_month", { ascending: true })
    .order("description", { ascending: true })
    .limit(limit);
  if (error !== null) {
    throw new Error(`findUpcomingInstallments failed: ${error.message}`);
  }
  return (
    (data ?? []) as Array<
      Pick<
        InstallmentRow,
        | "id"
        | "description"
        | "number"
        | "installment_count"
        | "amount_cents"
        | "due_month"
        | "credit_card_id"
      >
    >
  ).map(mapUpcomingInstallment);
}

/**
 * The most recently recorded transactions for a household, newest first
 * (by occurred date, then insert time). Used by the dashboard "recent" list.
 */
export async function findRecentTransactions(
  client: AppSupabaseClient,
  householdId: string,
  limit = 8,
): Promise<DashboardTransaction[]> {
  const { data, error } = await client
    .from("transactions")
    .select(
      "id, kind, amount_cents, occurred_on, description, category_id, credit_card_id",
    )
    .eq("household_id", householdId)
    .order("occurred_on", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error !== null) {
    throw new Error(`findRecentTransactions failed: ${error.message}`);
  }
  return (
    (data ?? []) as Array<
      Pick<
        TransactionRow,
        | "id"
        | "kind"
        | "amount_cents"
        | "occurred_on"
        | "description"
        | "category_id"
        | "credit_card_id"
      >
    >
  ).map(mapDashboardTransaction);
}

/** Latest registered household expenses, newest insert first. */
export async function findLatestExpenses(
  client: AppSupabaseClient,
  householdId: string,
  limit: number,
): Promise<RecentExpense[]> {
  const { data, error } = await client
    .from("transactions")
    .select(
      "id, amount_cents, occurred_on, description, category_id, subcategory_id, account_id, credit_card_id, responsible_user_id",
    )
    .eq("household_id", householdId)
    .eq("kind", "expense")
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(limit);
  if (error !== null) {
    throw new Error(`findLatestExpenses failed: ${error.message}`);
  }
  return (
    (data ?? []) as Array<
      Pick<
        TransactionRow,
        | "id"
        | "amount_cents"
        | "occurred_on"
        | "description"
        | "category_id"
        | "subcategory_id"
        | "account_id"
        | "credit_card_id"
        | "responsible_user_id"
      >
    >
  ).map(mapRecentExpense);
}

/**
 * Transactions that still need review (no macro category yet), newest first.
 * The `category_id IS NULL` filter is the MVP "needs review" rule (see the pure
 * `needsReview` helper); `transfer` rows are excluded.
 */
export async function findPendingReviewTransactions(
  client: AppSupabaseClient,
  householdId: string,
  limit = 8,
): Promise<DashboardTransaction[]> {
  const { data, error } = await client
    .from("transactions")
    .select(
      "id, kind, amount_cents, occurred_on, description, category_id, credit_card_id",
    )
    .eq("household_id", householdId)
    .is("category_id", null)
    .neq("kind", "transfer")
    .order("occurred_on", { ascending: false })
    .order("created_at", { ascending: false })
    .limit(limit);
  if (error !== null) {
    throw new Error(`findPendingReviewTransactions failed: ${error.message}`);
  }
  return (
    (data ?? []) as Array<
      Pick<
        TransactionRow,
        | "id"
        | "kind"
        | "amount_cents"
        | "occurred_on"
        | "description"
        | "category_id"
        | "credit_card_id"
      >
    >
  ).map(mapDashboardTransaction);
}

// ---------------------------------------------------------------------------
// Transações view (v1.0 Task 2) — filtered listing, inline edit, delete.
//
// These power the web "/transactions" screen: a paginated, filterable listing
// plus per-row category/responsibility/description/date edits and deletion.
// Every query is household-scoped (`.eq("household_id", ...)`) on top of RLS.
// ---------------------------------------------------------------------------

/** Filters accepted by `findTransactionsFiltered`. All optional / combinable. */
export type TransactionFilters = {
  /** `YYYY-MM` — restricts `occurred_on` to the month via `monthDateRange`. */
  month?: string;
  accountId?: string;
  creditCardId?: string;
  categoryId?: string;
  /** A member's user id, or the literal `"household"` for scope = household. */
  responsible?: string | "household";
  /** Only rows needing review: kind != 'transfer' AND category_id IS NULL. */
  pendingOnly?: boolean;
  /** Case-insensitive substring match on the description. */
  search?: string;
};

export type SyncInfo = {
  verified: boolean;
  missing: boolean;
  bankAmountCents: number | null;
  bankOccurredOn: string | null;
  recordIds: string[];
  createdBySync: boolean;
};

async function linkedRecords(
  client: AppSupabaseClient,
  householdId: string,
  column: "transaction_id" | "installment_id",
  ids: string[],
) {
  const byId = new Map<string, PluggyRecordRow>();
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    const rows = await fetchAllRows("linkedRecords", (from, to) =>
      client
        .from("pluggy_records")
        .select("*")
        .eq("household_id", householdId)
        .eq("state", "linked")
        .in(column, batch)
        .order("id")
        .range(from, to),
    );
    for (const row of rows) byId.set(row[column]!, row);
  }
  return byId;
}

function syncInfo(
  records: PluggyRecordRow[],
  amountDelta: number,
  amount: number,
  date: string,
): SyncInfo | null {
  if (!records.length) return null;
  const created = records.find((r) => r.applied_occurred_on !== null);
  const bankDate = created?.purchased_on ?? created?.occurred_on;
  return {
    verified: records.some((r) => r.verified_at !== null),
    missing: records.some((r) => r.missing_since !== null),
    bankAmountCents: amountDelta === 0 ? null : amount + amountDelta,
    bankOccurredOn:
      created && date !== created.applied_occurred_on && date !== bankDate
        ? (bankDate ?? null)
        : null,
    recordIds: records.map((r) => r.id),
    createdBySync: created !== undefined,
  };
}

/**
 * A listing row for the Transações screen: the domain-shaped transaction plus
 * the linkage fields the table renders/edits (payment source, parcela link,
 * current responsibility).
 */
export type TransactionListItem = PersistedTransaction & {
  sync: SyncInfo | null;
  accountId: string | null;
  creditCardId: string | null;
  /** Non-null marks a parcela row (delete is refused for these). */
  installmentId: string | null;
  responsibilityScope: ResponsibilityScope;
  responsibleUserId: string | null;
};

/**
 * A parent card purchase shown in ledger-like screens. Categoria/subcategoria
 * are editable via `updateInstallmentGroup`; everything else is read-only.
 */
export type InstallmentPurchaseListItem = {
  sync: SyncInfo | null;
  purchaseDescription?: string | null;
  id: string;
  householdId: string;
  description: string;
  purchasedOn: string;
  totalAmountCents: number;
  installmentCount: number;
  creditCardId: string;
  categoryId: string | null;
  subcategoryId: string | null;
  responsibilityScope: ResponsibilityScope;
  responsibleUserId: string | null;
  createdByUserId: string;
  firstDueMonth: string | null;
  lastDueMonth: string | null;
  firstInstallmentCents: number | null;
};

export type TransactionLedgerItem =
  | ({ itemType: "transaction" } & TransactionListItem)
  | ({ itemType: "installment_purchase" } & InstallmentPurchaseListItem);

export type TransactionLedgerPage = {
  rows: TransactionLedgerItem[];
  total: number;
  page: number;
  pageSize: number;
};

/** Map a raw row to a `TransactionListItem`. Pure. */
export function mapTransactionListItem(
  row: TransactionRow,
): TransactionListItem {
  return {
    ...mapTransactionRow(row),
    sync: null,
    accountId: row.account_id,
    creditCardId: row.credit_card_id,
    installmentId: row.installment_id,
    responsibilityScope: row.responsibility_scope,
    responsibleUserId: row.responsible_user_id,
  };
}

function mapInstallmentPurchaseListItem(
  group: InstallmentGroupRow,
  installments: InstallmentRow[],
  linked: Map<string, PluggyRecordRow>,
): InstallmentPurchaseListItem {
  const groupInstallments = installments
    .filter((parcel) => parcel.installment_group_id === group.id)
    .sort((a, b) => a.number - b.number);
  const first = groupInstallments[0] ?? null;
  const last = groupInstallments[groupInstallments.length - 1] ?? null;
  const records: PluggyRecordRow[] = [];
  let delta = 0;
  // Preserve estimates for earlier parcels which never arrived from the bank.
  for (const parcel of groupInstallments) {
    const record = linked.get(parcel.id);
    if (!record) continue;
    records.push(record);
    delta += record.amount_cents - parcel.amount_cents;
  }
  return {
    sync: syncInfo(
      records,
      delta,
      group.total_amount_cents,
      group.purchased_on,
    ),
    id: group.id,
    householdId: group.household_id,
    description: group.description,
    purchaseDescription: group.purchase_description ?? null,
    purchasedOn: group.purchased_on,
    totalAmountCents: group.total_amount_cents,
    installmentCount: group.installment_count,
    creditCardId: group.credit_card_id,
    categoryId: group.category_id,
    subcategoryId: group.subcategory_id,
    responsibilityScope: group.responsibility_scope,
    responsibleUserId: group.responsible_user_id,
    createdByUserId: group.created_by_user_id,
    firstDueMonth: first?.due_month ?? null,
    lastDueMonth: last?.due_month ?? null,
    firstInstallmentCents: first?.amount_cents ?? null,
  };
}

export type TransactionPage = {
  rows: TransactionListItem[];
  /** Total rows matching the filters (across all pages). */
  total: number;
  page: number;
  pageSize: number;
};

/** Escape `%`/`_`/`\` so a user search term is matched literally by ilike. */
function escapeIlikePattern(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * Paginated, filtered transaction listing for the Transações screen. Newest
 * first (occurred date, then insert time); `total` comes from the query's
 * exact count so the UI can render "anterior/próxima" pagination.
 */
export async function findTransactionsFiltered(
  client: AppSupabaseClient,
  householdId: string,
  filters: TransactionFilters,
  page = 1,
  pageSize = 50,
): Promise<TransactionPage> {
  let query = client
    .from("transactions")
    .select("*", { count: "exact" })
    .eq("household_id", householdId);

  if (filters.month !== undefined) {
    const { start, end } = monthDateRange(filters.month);
    query = query.gte("occurred_on", start).lte("occurred_on", end);
  }
  if (filters.accountId !== undefined) {
    query = query.eq("account_id", filters.accountId);
  }
  if (filters.creditCardId !== undefined) {
    query = query.eq("credit_card_id", filters.creditCardId);
  }
  if (filters.categoryId !== undefined) {
    query = query.eq("category_id", filters.categoryId);
  }
  if (filters.responsible !== undefined) {
    if (filters.responsible === "household") {
      query = query.eq("responsibility_scope", "household");
    } else {
      query = query.eq("responsible_user_id", filters.responsible);
    }
  }
  if (filters.pendingOnly === true) {
    // Same rule as the pure `needsReview` helper.
    query = query.neq("kind", "transfer").is("category_id", null);
  }
  if (filters.search !== undefined && filters.search.trim() !== "") {
    query = query.ilike(
      "description",
      `%${escapeIlikePattern(filters.search.trim())}%`,
    );
  }

  const from = (page - 1) * pageSize;
  const { data, error, count } = await query
    .order("occurred_on", { ascending: false })
    .order("created_at", { ascending: false })
    .order("id")
    .range(from, from + pageSize - 1);
  if (error !== null) {
    throw new Error(`findTransactionsFiltered failed: ${error.message}`);
  }

  const rows = (data ?? []).map(mapTransactionListItem);
  const linked = await linkedRecords(
    client,
    householdId,
    "transaction_id",
    rows.map((row) => row.id),
  );
  for (const row of rows) {
    const record = linked.get(row.id);
    if (record)
      row.sync = syncInfo(
        [record],
        record.amount_cents - row.amount.cents,
        row.amount.cents,
        row.occurredOn,
      );
  }
  return {
    rows,
    total: count ?? 0,
    page,
    pageSize,
  };
}

async function findAllTransactionsFiltered(
  client: AppSupabaseClient,
  householdId: string,
  filters: TransactionFilters,
): Promise<TransactionListItem[]> {
  const rows: TransactionListItem[] = [];
  let page = 1;
  while (true) {
    const batch = await findTransactionsFiltered(
      client,
      householdId,
      filters,
      page,
      PAGE_SIZE,
    );
    rows.push(...batch.rows);
    if (rows.length >= batch.total || batch.rows.length === 0) {
      return rows;
    }
    page += 1;
  }
}

export async function findInstallmentPurchasesFiltered(
  client: AppSupabaseClient,
  householdId: string,
  filters: TransactionFilters = {},
): Promise<InstallmentPurchaseListItem[]> {
  if (filters.accountId !== undefined) {
    return [];
  }

  let query = client
    .from("installment_groups")
    .select("*")
    .eq("household_id", householdId);

  if (filters.month !== undefined) {
    const { start, end } = monthDateRange(filters.month);
    query = query.gte("purchased_on", start).lte("purchased_on", end);
  }
  if (filters.creditCardId !== undefined) {
    query = query.eq("credit_card_id", filters.creditCardId);
  }
  if (filters.categoryId !== undefined) {
    query = query.eq("category_id", filters.categoryId);
  }
  if (filters.responsible !== undefined) {
    if (filters.responsible === "household") {
      query = query.eq("responsibility_scope", "household");
    } else {
      query = query.eq("responsible_user_id", filters.responsible);
    }
  }
  if (filters.pendingOnly === true) {
    query = query.is("category_id", null);
  }
  if (filters.search !== undefined && filters.search.trim() !== "") {
    // Quote the PostgREST operand separately from escaping SQL LIKE wildcards.
    const pattern = JSON.stringify(
      `%${escapeIlikePattern(filters.search.trim())}%`,
    );
    query = query.or(
      `description.ilike.${pattern},purchase_description.ilike.${pattern}`,
    );
  }

  const ordered = query
    .order("purchased_on", { ascending: false })
    .order("created_at", { ascending: false })
    .order("id");
  const groups = await fetchAllRows(
    "findInstallmentPurchasesFiltered",
    (from, to) => ordered.range(from, to),
  );
  if (groups.length === 0) {
    return [];
  }

  const installments = await fetchAllRows<InstallmentRow>(
    "findInstallmentPurchasesFiltered(installments)",
    (from, to) =>
      client
        .from("installments")
        .select("*")
        .eq("household_id", householdId)
        .order("id")
        .range(from, to),
  );
  const groupIds = new Set(groups.map((group) => group.id));
  const matchingInstallments = installments.filter((parcel) =>
    groupIds.has(parcel.installment_group_id),
  );

  const linked = await linkedRecords(
    client,
    householdId,
    "installment_id",
    matchingInstallments.map((row) => row.id),
  );
  return groups.map((group) =>
    mapInstallmentPurchaseListItem(group, matchingInstallments, linked),
  );
}

/** Editable fields of an installment group. Absent keys are left untouched. */
export type InstallmentGroupPatch = {
  categoryId?: string | null;
  subcategoryId?: string | null;
};

/**
 * Apply a categorization edit to a parcelado purchase. The same patch is
 * written to the `installment_groups` parent AND its child parcels, so the
 * group never disagrees with the month-attributed installments.
 */
export async function updateInstallmentGroup(
  client: AppSupabaseClient,
  householdId: string,
  installmentGroupId: string,
  patch: InstallmentGroupPatch,
): Promise<void> {
  const update: Partial<
    Pick<InstallmentGroupRow, "category_id" | "subcategory_id">
  > = {};
  if (patch.categoryId !== undefined) {
    update.category_id = patch.categoryId;
  }
  if (patch.subcategoryId !== undefined) {
    update.subcategory_id = patch.subcategoryId;
  }
  if (Object.keys(update).length === 0) {
    return;
  }

  const { error } = await client.rpc("update_installment_group_category", {
    target_household_id: householdId,
    target_group_id: installmentGroupId,
    category_patch: update,
  });
  if (error !== null) {
    throw new Error(`updateInstallmentGroup failed: ${error.message}`);
  }
}

function ledgerItemDate(item: TransactionLedgerItem): string {
  return item.itemType === "transaction" ? item.occurredOn : item.purchasedOn;
}

function sortLedgerItems(
  items: TransactionLedgerItem[],
): TransactionLedgerItem[] {
  return [...items].sort((a, b) => {
    const dateA = ledgerItemDate(a);
    const dateB = ledgerItemDate(b);
    if (dateA !== dateB) {
      return dateA < dateB ? 1 : -1;
    }
    return a.description.localeCompare(b.description, "pt-BR");
  });
}

export async function findTransactionLedgerFiltered(
  client: AppSupabaseClient,
  householdId: string,
  filters: TransactionFilters,
  page = 1,
  pageSize = 50,
): Promise<TransactionLedgerPage> {
  const [transactions, installmentPurchases] = await Promise.all([
    findAllTransactionsFiltered(client, householdId, filters),
    findInstallmentPurchasesFiltered(client, householdId, filters),
  ]);
  const rows = sortLedgerItems([
    ...transactions.map((row) => ({
      ...row,
      itemType: "transaction" as const,
    })),
    ...installmentPurchases.map((row) => ({
      ...row,
      itemType: "installment_purchase" as const,
    })),
  ]);
  const from = (page - 1) * pageSize;
  return {
    rows: rows.slice(from, from + pageSize),
    total: rows.length,
    page,
    pageSize,
  };
}

/** Editable fields of a transaction row. Absent keys are left untouched. */
export type TransactionPatch = {
  categoryId?: string | null;
  subcategoryId?: string | null;
  description?: string;
  responsibility?: { scope: "household" } | { scope: "user"; userId: string };
  occurredOn?: string; // ISO date (YYYY-MM-DD)
  /** Integer cents > 0. Parcela rows refuse this (managed via the group). */
  amountCents?: number;
  /**
   * Swap the payment instrument. Maps to BOTH columns in one UPDATE so the
   * DB CHECK (exactly one of account/card) can never be violated mid-edit.
   * Parcela rows refuse this (managed via the group).
   */
  payment?:
    | { type: "account"; accountId: string }
    | { type: "card"; creditCardId: string };
};

/**
 * Pure: map a `TransactionPatch` onto the column-keyed partial update object.
 * Validates `occurredOn` (strict `YYYY-MM-DD`) and rejects an empty
 * description; error messages are pt-BR because the web actions surface them
 * to the household directly.
 */
export function transactionUpdateFromPatch(
  patch: TransactionPatch,
): Partial<TransactionInsert> {
  const update: Partial<TransactionInsert> = {};

  if (patch.categoryId !== undefined) {
    update.category_id = patch.categoryId;
  }
  if (patch.subcategoryId !== undefined) {
    update.subcategory_id = patch.subcategoryId;
  }
  if (patch.description !== undefined) {
    const description = patch.description.trim();
    if (description === "") {
      throw new Error("A descrição não pode ficar vazia.");
    }
    update.description = description;
  }
  if (patch.responsibility !== undefined) {
    if (patch.responsibility.scope === "user") {
      update.responsibility_scope = "user";
      update.responsible_user_id = patch.responsibility.userId;
    } else {
      update.responsibility_scope = "household";
      update.responsible_user_id = null;
    }
  }
  if (patch.occurredOn !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(patch.occurredOn)) {
      throw new Error(
        `Data inválida "${patch.occurredOn}" — use o formato AAAA-MM-DD.`,
      );
    }
    update.occurred_on = patch.occurredOn;
  }
  if (patch.amountCents !== undefined) {
    if (!Number.isInteger(patch.amountCents) || patch.amountCents <= 0) {
      throw new Error("O valor precisa ser maior que zero.");
    }
    update.amount_cents = patch.amountCents;
  }
  if (patch.payment !== undefined) {
    if (patch.payment.type === "account") {
      if (patch.payment.accountId === "") {
        throw new Error("Escolha a conta do lançamento.");
      }
      update.account_id = patch.payment.accountId;
      update.credit_card_id = null;
    } else {
      if (patch.payment.creditCardId === "") {
        throw new Error("Escolha o cartão do lançamento.");
      }
      update.credit_card_id = patch.payment.creditCardId;
      update.account_id = null;
    }
  }

  return update;
}

/**
 * Apply a partial edit to one transaction. Validation happens in the pure
 * `transactionUpdateFromPatch`; an empty patch is a no-op (no query issued).
 * Parcela rows (linked to an installment) are refused for amount/payment edits:
 * installments are managed through their group, so editing a lone parcela's
 * amount or payment would silently unbalance the plan.
 */
export async function updateTransaction(
  client: AppSupabaseClient,
  householdId: string,
  transactionId: string,
  patch: TransactionPatch,
): Promise<void> {
  const update = transactionUpdateFromPatch(patch);
  if (Object.keys(update).length === 0) {
    return;
  }

  if (patch.amountCents !== undefined || patch.payment !== undefined) {
    const { data, error: lookupError } = await client
      .from("transactions")
      .select("installment_id, kind")
      .eq("household_id", householdId)
      .eq("id", transactionId)
      .maybeSingle();
    if (lookupError !== null) {
      throw new Error(
        `updateTransaction lookup failed: ${lookupError.message}`,
      );
    }
    if (data !== null && data.installment_id !== null) {
      throw new Error(
        "Parcelas são gerenciadas pelo grupo do parcelamento — edite o parcelamento, não a parcela avulsa.",
      );
    }
    if (
      data !== null &&
      data.kind === "transfer" &&
      patch.payment !== undefined
    ) {
      throw new Error(
        "Transferência tem conta e cartão fixos — para desfazer um pagamento de fatura, exclua a linha.",
      );
    }
    if (
      data !== null &&
      patch.payment !== undefined &&
      patch.payment.type === "card" &&
      data.kind === "income"
    ) {
      throw new Error("Entrada é sempre numa conta — escolha uma conta.");
    }
  }

  const { error } = await client
    .from("transactions")
    .update(update)
    .eq("household_id", householdId)
    .eq("id", transactionId);
  if (error !== null) {
    throw new Error(`updateTransaction failed: ${error.message}`);
  }
}

/**
 * Delete one transaction. Parcela rows (linked to an installment) are refused:
 * installments are managed through their group, so deleting a lone parcela
 * would silently unbalance the plan. The error message is pt-BR because the
 * web action surfaces it to the household directly.
 */
export async function deleteTransaction(
  client: AppSupabaseClient,
  householdId: string,
  transactionId: string,
): Promise<void> {
  const { data, error: lookupError } = await client
    .from("transactions")
    .select("installment_id")
    .eq("household_id", householdId)
    .eq("id", transactionId)
    .maybeSingle();
  if (lookupError !== null) {
    throw new Error(`deleteTransaction lookup failed: ${lookupError.message}`);
  }
  if (data === null) {
    return; // Nothing to delete (already gone or not this household's).
  }
  if (data.installment_id !== null) {
    throw new Error(
      "Parcelas são gerenciadas pelo grupo do parcelamento — não dá para excluir uma parcela avulsa.",
    );
  }

  const { error } = await client
    .from("transactions")
    .delete()
    .eq("household_id", householdId)
    .eq("id", transactionId);
  if (error !== null) {
    throw new Error(`deleteTransaction failed: ${error.message}`);
  }
}

/** Delete a materialized payment, refusing rows outside this household or without an obligation. */
export async function deleteObligationPayment(
  client: AppSupabaseClient,
  householdId: string,
  transactionId: string,
): Promise<void> {
  const { data, error: lookupError } = await client
    .from("transactions")
    .select("obligation_id")
    .eq("household_id", householdId)
    .eq("id", transactionId)
    .maybeSingle();
  if (lookupError !== null) {
    throw new Error(
      `deleteObligationPayment lookup failed: ${lookupError.message}`,
    );
  }
  if (data === null || data.obligation_id === null) {
    throw new Error("Esse lançamento não é um pagamento de obrigação.");
  }

  const { error } = await client
    .from("transactions")
    .delete()
    .eq("household_id", householdId)
    .eq("id", transactionId);
  if (error !== null) {
    throw new Error(`deleteObligationPayment failed: ${error.message}`);
  }
}

// ---------------------------------------------------------------------------
// Household member profiles (v1.0 Task 2) — display names + Telegram link.
// ---------------------------------------------------------------------------

/** A household member as the settings screen shows it. */
export type HouseholdMemberProfile = {
  id: string;
  userId: string;
  role: string;
  isActive: boolean;
  displayName: string | null;
  telegramUserId: number | null;
};

/** List a household's members (active first, then by creation time). */
export async function listHouseholdMembers(
  client: AppSupabaseClient,
  householdId: string,
): Promise<HouseholdMemberProfile[]> {
  const { data, error } = await client
    .from("household_members")
    .select("*")
    .eq("household_id", householdId)
    .order("created_at", { ascending: true });
  if (error !== null) {
    throw new Error(`listHouseholdMembers failed: ${error.message}`);
  }
  return ((data ?? []) as HouseholdMemberRow[]).map((row) => ({
    id: row.id,
    userId: row.user_id,
    role: row.role,
    isActive: row.is_active,
    displayName: row.display_name,
    telegramUserId: row.telegram_user_id,
  }));
}

/** Update a member's display name. A blank name is stored as null. */
export async function updateHouseholdMember(
  client: AppSupabaseClient,
  householdId: string,
  memberId: string,
  changes: { displayName?: string | null },
): Promise<void> {
  const update: Partial<HouseholdMemberRow> = {};
  if (changes.displayName !== undefined) {
    const name = changes.displayName?.trim() ?? "";
    update.display_name = name === "" ? null : name;
  }
  if (Object.keys(update).length === 0) {
    return;
  }
  const { data, error } = await client
    .from("household_members")
    .update(update)
    .eq("household_id", householdId)
    .eq("id", memberId)
    .select("id");
  if (error !== null) {
    throw new Error(`updateHouseholdMember failed: ${error.message}`);
  }
  // Under RLS a denied/missing row is NOT an error — it just updates nothing.
  // Surface that loudly instead of pretending the save worked.
  if ((data ?? []).length === 0) {
    throw new Error(
      "Não consegui salvar — nenhuma linha foi atualizada (permissão ou membro inexistente).",
    );
  }
}

// ---------------------------------------------------------------------------
// Investment bucket balances (v1.0 Task 2) — manual caixinha balance updates.
// ---------------------------------------------------------------------------

/**
 * Set a caixinha's manually-tracked balance (integer cents, never negative).
 * Validation runs BEFORE any I/O; the message is pt-BR because the web action
 * surfaces it to the household directly.
 */
export async function updateInvestmentBucketBalance(
  client: AppSupabaseClient,
  householdId: string,
  bucketId: string,
  balanceCents: number,
): Promise<void> {
  if (!Number.isInteger(balanceCents) || balanceCents < 0) {
    throw new Error(
      "O saldo precisa ser um valor não negativo, em centavos inteiros.",
    );
  }
  const { error } = await client
    .from("investment_buckets")
    .update({ balance_cents: balanceCents })
    .eq("household_id", householdId)
    .eq("id", bucketId);
  if (error !== null) {
    throw new Error(`updateInvestmentBucketBalance failed: ${error.message}`);
  }
}

// ---------------------------------------------------------------------------
// Bot heartbeat (v1.0 Task 2) — when did the bot last talk to us?
// ---------------------------------------------------------------------------

/** The most recent bot interaction of a household, or null if none yet. */
export async function findLastBotInteraction(
  client: AppSupabaseClient,
  householdId: string,
): Promise<Pick<
  BotInteractionRow,
  "created_at" | "input_kind" | "transaction_id"
> | null> {
  const { data, error } = await client
    .from("bot_interactions")
    .select("created_at, input_kind, transaction_id")
    .eq("household_id", householdId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error !== null) {
    throw new Error(`findLastBotInteraction failed: ${error.message}`);
  }
  return (
    (data as Pick<
      BotInteractionRow,
      "created_at" | "input_kind" | "transaction_id"
    > | null) ?? null
  );
}

// ---------------------------------------------------------------------------
// Bot identity + persistent conversations (v1.0 Task 8).
//
// These run ONLY with the bot's service-role client (see
// `createServiceRoleClient` in index.ts): `bot_conversations` has RLS enabled
// with zero policies, so anon/authenticated callers are denied every row, and
// the member lookup by Telegram id happens before there is any authenticated
// user session to scope RLS with.
// ---------------------------------------------------------------------------

/** The household member behind a Telegram user id, as the bot needs it. */
export type BotMemberIdentity = {
  householdId: string;
  userId: string;
  displayName: string | null;
};

export async function createTelegramLinkCode(
  client: AppSupabaseClient,
): Promise<string> {
  const { data, error } = await client.rpc("create_telegram_link_code");
  if (error !== null) {
    throw new Error(`createTelegramLinkCode failed: ${error.message}`);
  }
  return data;
}

export async function unlinkTelegram(client: AppSupabaseClient): Promise<void> {
  const { error } = await client.rpc("unlink_telegram");
  if (error !== null) {
    throw new Error(`unlinkTelegram failed: ${error.message}`);
  }
}

export async function redeemTelegramLinkCode(
  client: AppSupabaseClient,
  code: string,
  telegramUserId: number,
): Promise<BotMemberIdentity | null> {
  const { data, error } = await client.rpc("redeem_telegram_link_code", {
    p_code: code,
    p_telegram_user_id: telegramUserId,
  });
  if (error !== null) {
    throw new Error(`redeemTelegramLinkCode failed: ${error.message}`);
  }
  const row = data?.[0];
  return row === undefined
    ? null
    : {
        householdId: row.household_id,
        userId: row.user_id,
        displayName: row.display_name,
      };
}

export async function discardTelegramLinkCode(
  client: AppSupabaseClient,
  code: string,
): Promise<void> {
  const { error } = await client.rpc("discard_telegram_link_code", {
    p_code: code,
  });
  if (error !== null) {
    throw new Error(`discardTelegramLinkCode failed: ${error.message}`);
  }
}

/** Resolve a Telegram sender by the linked numeric id. Service-role only. */
export async function resolveTelegramMember(
  client: AppSupabaseClient,
  sender: { telegramUserId: number },
): Promise<BotMemberIdentity | null> {
  const { data, error } = await client.rpc("resolve_telegram_member", {
    p_telegram_user_id: sender.telegramUserId,
  });
  if (error !== null) {
    throw new Error(`resolveTelegramMember failed: ${error.message}`);
  }
  const row = data?.[0];
  if (row === undefined) {
    return null;
  }
  return {
    householdId: row.household_id,
    userId: row.user_id,
    displayName: row.display_name,
  };
}

/**
 * Load a chat's persisted conversation state, or null when none exists. The
 * state is stored as opaque jsonb; the bot validates its shape on load (a
 * malformed or stale row is treated as absent there, not here).
 */
export async function loadBotConversation(
  client: AppSupabaseClient,
  chatId: number,
  telegramUserId: number,
): Promise<{ state: unknown; updatedAt: string; householdId: string } | null> {
  const { data, error } = await client
    .from("bot_conversations")
    .select("state, updated_at, household_id")
    .eq("chat_id", chatId)
    .eq("telegram_user_id", telegramUserId)
    .maybeSingle();
  if (error !== null) {
    throw new Error(`loadBotConversation failed: ${error.message}`);
  }
  if (data === null) {
    return null;
  }
  const row = data as Pick<
    BotConversationRow,
    "state" | "updated_at" | "household_id"
  >;
  return {
    state: row.state,
    updatedAt: row.updated_at,
    householdId: row.household_id,
  };
}

/** Upsert a chat's conversation state, refreshing `updated_at` to now. */
export async function saveBotConversation(
  client: AppSupabaseClient,
  chatId: number,
  telegramUserId: number,
  householdId: string,
  state: unknown,
): Promise<void> {
  const { error } = await client.from("bot_conversations").upsert({
    chat_id: chatId,
    telegram_user_id: telegramUserId,
    household_id: householdId,
    state,
    updated_at: new Date().toISOString(),
  });
  if (error !== null) {
    throw new Error(`saveBotConversation failed: ${error.message}`);
  }
}

/** Delete a chat's conversation state (finished or stale conversations). */
export async function deleteBotConversation(
  client: AppSupabaseClient,
  chatId: number,
  telegramUserId: number,
): Promise<void> {
  const { error } = await client
    .from("bot_conversations")
    .delete()
    .eq("chat_id", chatId)
    .eq("telegram_user_id", telegramUserId);
  if (error !== null) {
    throw new Error(`deleteBotConversation failed: ${error.message}`);
  }
}

// ---------------------------------------------------------------------------
// Obligations (recurring fixed obligations — migration 0011).
//
// An obligation is a TEMPLATE; months are projected by the pure domain
// `projectObligations` engine and a mark-paid materializes exactly one
// transactions row via the atomic `materialize_obligation_payment` RPC
// (idempotent through the unique partial index — no double-pay).
// ---------------------------------------------------------------------------

/** Pure: build the obligations insert payload from a validated domain draft. */
export function obligationInsertFromDraft(
  draft: ObligationDraft,
): ObligationInsert {
  const isUser = draft.responsibility.scope === "user";
  return {
    household_id: draft.householdId,
    description: draft.description,
    amount_cents: draft.amountCents,
    start_month: draft.startMonth,
    term_months: draft.termMonths,
    due_day: draft.dueDay,
    category_id: draft.category.categoryId ?? null,
    subcategory_id: draft.category.subcategoryId ?? null,
    responsibility_scope: isUser ? "user" : "household",
    responsible_user_id:
      draft.responsibility.scope === "user"
        ? draft.responsibility.userId
        : null,
    account_id: draft.accountId,
    status: "active",
    created_by_user_id: draft.createdByUserId,
  };
}

/** A persisted obligation surfaced in a domain-friendly camelCase shape. */
export type PersistedObligation = ProjectableObligation & {
  householdId: string;
  categoryId: string | null;
  subcategoryId: string | null;
  responsibilityScope: ResponsibilityScope;
  responsibleUserId: string | null;
  createdByUserId: string;
};

/** Pure: map an obligations row to the domain-facing shape. */
export function mapObligationRow(row: ObligationRow): PersistedObligation {
  return {
    id: row.id,
    householdId: row.household_id,
    description: row.description,
    amountCents: row.amount_cents,
    startMonth: row.start_month,
    termMonths: row.term_months,
    dueDay: row.due_day,
    categoryId: row.category_id,
    subcategoryId: row.subcategory_id,
    responsibilityScope: row.responsibility_scope,
    responsibleUserId: row.responsible_user_id,
    accountId: row.account_id,
    status: row.status,
    createdByUserId: row.created_by_user_id,
  };
}

/** Persist an obligation template. RLS scopes the insert to the household. */
export async function createObligation(
  client: AppSupabaseClient,
  draft: ObligationDraft,
): Promise<ObligationRow> {
  const { data, error } = await client
    .from("obligations")
    .insert(obligationInsertFromDraft(draft))
    .select("*")
    .single();
  if (error !== null) {
    throw new Error(`createObligation failed: ${error.message}`);
  }
  return data as ObligationRow;
}

/**
 * List a household's obligations, active only by default, ordered by
 * description. Pass a status to inspect ended/canceled templates too.
 */
export async function listObligations(
  client: AppSupabaseClient,
  householdId: string,
  options: { status?: ObligationStatus } = {},
): Promise<ObligationRow[]> {
  const { data, error } = await client
    .from("obligations")
    .select("*")
    .eq("household_id", householdId)
    .eq("status", options.status ?? "active")
    .order("description", { ascending: true });
  if (error !== null) {
    throw new Error(`listObligations failed: ${error.message}`);
  }
  return (data ?? []) as ObligationRow[];
}

/**
 * Cancel an obligation (soft: status = canceled). Past materialized payments
 * are kept; the projector simply stops emitting months for it.
 */
export async function cancelObligation(
  client: AppSupabaseClient,
  householdId: string,
  obligationId: string,
): Promise<void> {
  const { error } = await client
    .from("obligations")
    .update({ status: "canceled" })
    .eq("household_id", householdId)
    .eq("id", obligationId);
  if (error !== null) {
    throw new Error(`cancelObligation failed: ${error.message}`);
  }
}

/** Editable obligation fields. Absent keys are left untouched. */
export type ObligationChanges = {
  description?: string;
  amountCents?: number;
  dueDay?: number;
  accountId?: string;
  termMonths?: number | null;
  categoryId?: string | null;
  subcategoryId?: string | null;
};

/**
 * Pure: map `ObligationChanges` onto the column-keyed partial update.
 * Error messages are pt-BR because the web actions surface them directly.
 */
export function obligationUpdateFromChanges(
  changes: ObligationChanges,
): Partial<ObligationInsert> {
  const update: Partial<ObligationInsert> = {};
  if (changes.description !== undefined) {
    const description = changes.description.trim();
    if (description === "") {
      throw new Error("A descrição não pode ficar vazia.");
    }
    update.description = description;
  }
  if (changes.amountCents !== undefined) {
    if (!Number.isInteger(changes.amountCents) || changes.amountCents <= 0) {
      throw new Error(
        "O valor mensal precisa ser positivo, em centavos inteiros.",
      );
    }
    update.amount_cents = changes.amountCents;
  }
  if (changes.dueDay !== undefined) {
    if (
      !Number.isInteger(changes.dueDay) ||
      changes.dueDay < 1 ||
      changes.dueDay > 28
    ) {
      throw new Error("O dia de vencimento precisa estar entre 1 e 28.");
    }
    update.due_day = changes.dueDay;
  }
  if (changes.accountId !== undefined) {
    update.account_id = changes.accountId;
  }
  if (changes.termMonths !== undefined) {
    if (
      changes.termMonths !== null &&
      (!Number.isInteger(changes.termMonths) || changes.termMonths < 1)
    ) {
      throw new Error(
        "O prazo precisa ser um número de meses positivo (ou vazio).",
      );
    }
    update.term_months = changes.termMonths;
  }
  if (changes.categoryId !== undefined) {
    update.category_id = changes.categoryId;
  }
  if (changes.subcategoryId !== undefined) {
    update.subcategory_id = changes.subcategoryId;
  }
  return update;
}

/** Apply a partial edit to one obligation. Empty patch = no-op. */
export async function updateObligation(
  client: AppSupabaseClient,
  householdId: string,
  obligationId: string,
  changes: ObligationChanges,
): Promise<void> {
  const update = obligationUpdateFromChanges(changes);
  if (Object.keys(update).length === 0) {
    return;
  }
  const { error } = await client
    .from("obligations")
    .update(update)
    .eq("household_id", householdId)
    .eq("id", obligationId);
  if (error !== null) {
    throw new Error(`updateObligation failed: ${error.message}`);
  }
}

/**
 * Materialize one obligation month as a real transaction via the atomic
 * `materialize_obligation_payment` RPC (see migration 0011). Idempotent: a
 * repeat call for an already-paid month returns `already_paid: true` and
 * writes nothing. `paidOn` overrides the default `month + dueDay` occurred
 * date (the bot passes the message send date).
 */
export async function materializeObligationPayment(
  client: AppSupabaseClient,
  args: {
    obligationId: string;
    month: string;
    paidOn?: string;
    amountCents?: number;
    accountId?: string;
  },
): Promise<MaterializeObligationPaymentResult> {
  const { data, error } = await client.rpc("materialize_obligation_payment", {
    target_obligation_id: args.obligationId,
    target_month: args.month,
    paid_on: args.paidOn ?? null,
    target_amount_cents: args.amountCents ?? null,
    target_account_id: args.accountId ?? null,
  });
  if (error !== null) {
    throw new Error(`materializeObligationPayment failed: ${error.message}`);
  }
  return data as MaterializeObligationPaymentResult;
}

/** A validation rejection is editable only after ruling out an earlier keyed commit. */
export class CardBillSettlementError extends Error {
  readonly code: string | undefined;
  readonly details: string | undefined;
  readonly hint: string | undefined;
  constructor(
    error: { message: string; code?: string; details?: string; hint?: string },
    readonly definitiveNoWrite: boolean,
  ) {
    super(`settleCardBill failed: ${error.message}`, { cause: error });
    this.name = "CardBillSettlementError";
    this.code = error.code;
    this.details = error.details;
    this.hint = error.hint;
  }
}

/** Recover the first persisted parcel without changing the RPC's identity checks. */
export async function findInstallmentPurchaseFirstDueMonth(
  client: AppSupabaseClient,
  householdId: string,
  idempotencyKey: string,
): Promise<string | null> {
  const { data: group, error } = await client
    .from("installment_groups")
    .select("id")
    .eq("household_id", householdId)
    .eq("idempotency_key", idempotencyKey)
    .maybeSingle();
  if (error !== null)
    throw new Error(`Installment recovery lookup failed: ${error.message}`);
  if (group === null) return null;
  const { data: parcel, error: parcelError } = await client
    .from("installments")
    .select("due_month")
    .eq("household_id", householdId)
    .eq("installment_group_id", group.id)
    .eq("number", 1)
    .single();
  if (parcelError !== null)
    throw new Error(
      `Installment schedule recovery failed: ${parcelError.message}`,
    );
  if (parcel === null || !/^\d{4}-(0[1-9]|1[0-2])$/.test(parcel.due_month))
    throw new Error("Installment schedule recovery: invalid first parcel");
  return parcel.due_month;
}

/** Old drafts have no key; only an exact historical payment can be reconciled automatically. */
export async function reconcileLegacyCardBillPayment(
  client: AppSupabaseClient,
  draft: Omit<CardBillSettlementDraft, "idempotencyKey">,
): Promise<"none" | "matched" | "ambiguous"> {
  const { data, error } = await client.rpc(
    "reconcile_legacy_card_bill_payment",
    {
      target_household_id: draft.householdId,
      target_credit_card_id: draft.creditCardId,
      target_account_id: draft.accountId,
      target_bill_month: draft.billMonth,
      target_amount_cents: draft.amountCents,
      target_paid_on: draft.paidOn,
      target_created_by_user_id: draft.createdByUserId,
    },
  );
  if (error !== null)
    throw new Error(`Legacy payment recovery failed: ${error.message}`);
  if (data !== "none" && data !== "matched" && data !== "ambiguous")
    throw new Error("Legacy payment recovery returned an invalid outcome");
  return data;
}

/** Register or replay a payment via the key-idempotent settlement RPC. */
export async function settleCardBill(
  client: AppSupabaseClient,
  draft: CardBillSettlementDraft,
): Promise<SettleCardBillResult> {
  const { data, error } = await client.rpc("settle_card_bill", {
    target_household_id: draft.householdId,
    target_credit_card_id: draft.creditCardId,
    target_account_id: draft.accountId,
    target_bill_month: draft.billMonth,
    target_amount_cents: draft.amountCents,
    target_paid_on: draft.paidOn,
    target_idempotency_key: draft.idempotencyKey,
    target_created_by_user_id: draft.createdByUserId,
  });
  if (error !== null) {
    // Only SQL can distinguish absent writes from rows hidden by RLS. Its
    // marker is issued after authentication, a key lock and a definer lookup.
    const definitiveNoWrite =
      error.code === "22023" &&
      error.hint === "card_bill_definitive_no_write_v1";
    throw new CardBillSettlementError(error, definitiveNoWrite);
  }
  return data as SettleCardBillResult;
}

export type CardBillPayment = {
  id: string;
  creditCardId: string;
  accountId: string;
  amountCents: number;
  paidOn: string;
  billMonth: string;
};

export type CardBillClosure = {
  creditCardId: string;
  month: string;
  state: "closed" | "open";
  totalOverrideCents: number | null;
};

export type CardBillOverview = {
  card: CreditCardRow;
  month: string;
  closingDate: string | null;
  summary: CardBillSummary;
  payments: CardBillPayment[];
};

export type CardFaturaPair = {
  card: CreditCardRow;
  pending: CardBillOverview | null;
  open: CardBillOverview;
};

/** Payment dates describe cash movement; bill_month selects the fatura. */
export async function findCardBillPayments(
  client: AppSupabaseClient,
  householdId: string,
  months: string[],
): Promise<CardBillPayment[]> {
  if (months.length === 0) return [];
  const rows = await fetchAllRows<
    Pick<
      TransactionRow,
      | "id"
      | "credit_card_id"
      | "account_id"
      | "amount_cents"
      | "occurred_on"
      | "bill_month"
    >
  >("findCardBillPayments", (from, to) =>
    client
      .from("transactions")
      .select(
        "id, credit_card_id, account_id, amount_cents, occurred_on, bill_month",
      )
      .eq("household_id", householdId)
      .eq("kind", "transfer")
      .in("bill_month", months)
      .order("occurred_on", { ascending: true })
      .order("id", { ascending: true })
      .range(from, to),
  );
  return rows.map((row) => ({
    id: row.id,
    creditCardId: row.credit_card_id as string,
    accountId: row.account_id as string,
    amountCents: row.amount_cents,
    paidOn: row.occurred_on,
    billMonth: row.bill_month as string,
  }));
}

export async function deleteCardBillPayment(
  client: AppSupabaseClient,
  householdId: string,
  transactionId: string,
): Promise<void> {
  const { data, error } = await client
    .from("transactions")
    .delete()
    .eq("household_id", householdId)
    .eq("id", transactionId)
    .eq("kind", "transfer")
    .not("bill_month", "is", null)
    .select("id");
  if (error !== null) {
    throw new Error(`deleteCardBillPayment failed: ${error.message}`);
  }
  if (data === null || data.length === 0) {
    throw new Error("Pagamento não encontrado.");
  }
}

export async function findCardBillClosures(
  client: AppSupabaseClient,
  householdId: string,
  months: string[],
): Promise<CardBillClosure[]> {
  if (months.length === 0) return [];
  const rows = await fetchAllRows<
    Pick<
      CardBillClosureRow,
      "credit_card_id" | "bill_month" | "state" | "total_override_cents"
    >
  >("findCardBillClosures", (from, to) =>
    client
      .from("card_bill_closures")
      .select("credit_card_id, bill_month, state, total_override_cents")
      .eq("household_id", householdId)
      .in("bill_month", months)
      .order("credit_card_id", { ascending: true })
      .order("bill_month", { ascending: true })
      .range(from, to),
  );
  return rows.map((row) => ({
    creditCardId: row.credit_card_id,
    month: row.bill_month,
    state: row.state,
    totalOverrideCents: row.total_override_cents,
  }));
}

type CardBillTotalInput = {
  householdId: string;
  creditCardId: string;
  month: string;
  totalOverrideCents: number | null;
  userId: string;
};

async function upsertCardBillClosure(
  client: AppSupabaseClient,
  input: CardBillTotalInput,
  state: "closed" | "open",
  operation: string,
): Promise<void> {
  const { error } = await client.from("card_bill_closures").upsert(
    {
      household_id: input.householdId,
      credit_card_id: input.creditCardId,
      bill_month: input.month,
      state,
      total_override_cents: input.totalOverrideCents,
      updated_by_user_id: input.userId,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "credit_card_id,bill_month" },
  );
  if (error !== null) throw new Error(`${operation} failed: ${error.message}`);
}

async function normalizedCardBillTotal(
  client: AppSupabaseClient,
  input: CardBillTotalInput,
): Promise<CardBillTotalInput> {
  const charges =
    input.totalOverrideCents === null
      ? null
      : await getCardBillCharges(
          client,
          input.householdId,
          input.creditCardId,
          input.month,
        );
  return {
    ...input,
    totalOverrideCents:
      input.totalOverrideCents === charges ? null : input.totalOverrideCents,
  };
}

export async function closeCardBill(
  client: AppSupabaseClient,
  input: CardBillTotalInput,
): Promise<void> {
  await upsertCardBillClosure(
    client,
    await normalizedCardBillTotal(client, input),
    "closed",
    "closeCardBill",
  );
}

export async function reopenCardBill(
  client: AppSupabaseClient,
  input: Omit<CardBillTotalInput, "totalOverrideCents">,
): Promise<void> {
  await upsertCardBillClosure(
    client,
    { ...input, totalOverrideCents: null },
    "open",
    "reopenCardBill",
  );
}

/** Also creates an override row for a fatura that closed automatically. */
export async function setCardBillTotal(
  client: AppSupabaseClient,
  input: CardBillTotalInput,
): Promise<void> {
  await upsertCardBillClosure(
    client,
    await normalizedCardBillTotal(client, input),
    "closed",
    "setCardBillTotal",
  );
}

type BillCharge = Pick<
  TransactionRow,
  "credit_card_id" | "invoice_month" | "kind" | "amount_cents"
>;
type BillInstallment = Pick<
  InstallmentRow,
  "credit_card_id" | "due_month" | "amount_cents"
>;

/** Batched by month and card; spending reads continue to use occurred_on. */
async function findCardBillCharges(
  client: AppSupabaseClient,
  householdId: string,
  months: string[],
  cardIds: string[],
): Promise<{ transactions: BillCharge[]; installments: BillInstallment[] }> {
  if (months.length === 0 || cardIds.length === 0)
    return { transactions: [], installments: [] };
  const [transactions, installments] = await Promise.all([
    fetchAllRows<BillCharge>("getCardBillCharges(transactions)", (from, to) =>
      client
        .from("transactions")
        .select("credit_card_id, invoice_month, kind, amount_cents")
        .eq("household_id", householdId)
        .in("credit_card_id", cardIds)
        .in("invoice_month", months)
        .order("id", { ascending: true })
        .range(from, to),
    ),
    fetchAllRows<BillInstallment>(
      "getCardBillCharges(installments)",
      (from, to) =>
        client
          .from("installments")
          .select("credit_card_id, due_month, amount_cents")
          .eq("household_id", householdId)
          .in("credit_card_id", cardIds)
          .in("due_month", months)
          .order("id", { ascending: true })
          .range(from, to),
    ),
  ]);
  return { transactions, installments };
}

function billChargesCents(
  charges: { transactions: BillCharge[]; installments: BillInstallment[] },
  creditCardId: string,
  month: string,
): number {
  return summarizeCardPressure(
    month,
    charges.transactions.filter(
      (row) =>
        row.credit_card_id === creditCardId && row.invoice_month === month,
    ),
    charges.installments.filter(
      (row) => row.credit_card_id === creditCardId && row.due_month === month,
    ),
  ).totalCents;
}

export async function getCardBillCharges(
  client: AppSupabaseClient,
  householdId: string,
  creditCardId: string,
  month: string,
): Promise<number> {
  return billChargesCents(
    await findCardBillCharges(client, householdId, [month], [creditCardId]),
    creditCardId,
    month,
  );
}

function billIsClosed(
  card: CreditCardRow,
  month: string,
  todaySp: string,
  closures: CardBillClosure[],
): boolean {
  return isCardBillClosed({
    closingDay: card.closing_day,
    month,
    todaySp,
    override:
      closures.find(
        (row) => row.creditCardId === card.id && row.month === month,
      )?.state ?? null,
  });
}

function billOverview(
  card: CreditCardRow,
  month: string,
  todaySp: string,
  closures: CardBillClosure[],
  charges: { transactions: BillCharge[]; installments: BillInstallment[] },
  payments: CardBillPayment[],
): CardBillOverview {
  const billPayments = payments.filter(
    (row) => row.creditCardId === card.id && row.billMonth === month,
  );
  return {
    card,
    month,
    closingDate:
      card.closing_day === null
        ? null
        : cardBillClosingDate(card.closing_day, month),
    summary: summarizeCardBill({
      closed: billIsClosed(card, month, todaySp, closures),
      chargesCents: billChargesCents(charges, card.id, month),
      totalOverrideCents:
        closures.find(
          (row) => row.creditCardId === card.id && row.month === month,
        )?.totalOverrideCents ?? null,
      paymentCents: billPayments.map((row) => row.amountCents),
    }),
    payments: billPayments,
  };
}

export async function getCardBillOverview(
  client: AppSupabaseClient,
  householdId: string,
  month: string,
  todaySp: string,
): Promise<CardBillOverview[]> {
  const cards = await listCreditCards(client, householdId);
  if (cards.length === 0) return [];
  const [closures, charges, payments] = await Promise.all([
    findCardBillClosures(client, householdId, [month]),
    findCardBillCharges(
      client,
      householdId,
      [month],
      cards.map((card) => card.id),
    ),
    findCardBillPayments(client, householdId, [month]),
  ]);
  return cards.map((card) =>
    billOverview(card, month, todaySp, closures, charges, payments),
  );
}

/** The domain search inspects offsets 0–24; fetch all 25 months once. */
function billSearchMonths(startMonth: string): string[] {
  return Array.from({ length: 25 }, (_, offset) =>
    addMonthsYm(startMonth, offset),
  );
}

export async function getCardFaturaPairs(
  client: AppSupabaseClient,
  householdId: string,
  todaySp: string,
): Promise<CardFaturaPair[]> {
  const cards = await listCreditCards(client, householdId);
  if (cards.length === 0) return [];
  const startMonth = todaySp.slice(0, 7);
  const closures = await findCardBillClosures(client, householdId, [
    addMonthsYm(startMonth, -1),
    ...billSearchMonths(startMonth),
  ]);
  const cardMonths = cards.map((card) => {
    const open = firstOpenInvoiceMonth(startMonth, (month) =>
      billIsClosed(card, month, todaySp, closures),
    );
    return { card, open, previous: addMonthsYm(open, -1) };
  });
  const months = [
    ...new Set(cardMonths.flatMap(({ open, previous }) => [open, previous])),
  ];
  const [charges, payments] = await Promise.all([
    findCardBillCharges(
      client,
      householdId,
      months,
      cards.map((card) => card.id),
    ),
    findCardBillPayments(client, householdId, months),
  ]);
  return cardMonths.map(({ card, open, previous }) => ({
    card,
    ...cardFaturaPair({
      open: billOverview(card, open, todaySp, closures, charges, payments),
      previous: billOverview(
        card,
        previous,
        todaySp,
        closures,
        charges,
        payments,
      ),
    }),
  }));
}

export async function planWithOpenFaturas(
  client: AppSupabaseClient,
  householdId: string,
  plan: InstallmentPlan,
  todaySp: string,
  pinnedOpenMonth?: string,
): Promise<{ plan: InstallmentPlan; shiftedFrom: string | null }> {
  const first = plan.installments[0];
  if (first === undefined)
    throw new Error("planWithOpenFaturas: no installments");
  let openMonth = pinnedOpenMonth;
  if (openMonth === undefined) {
    const { data: card, error } = await client
      .from("credit_cards")
      .select("*")
      .eq("household_id", householdId)
      .eq("id", plan.group.creditCardId)
      .single();
    if (error !== null)
      throw new Error(`planWithOpenFaturas failed: ${error.message}`);
    if (card === null) throw new Error("planWithOpenFaturas: card not found");
    const closures = await findCardBillClosures(
      client,
      householdId,
      billSearchMonths(first.dueMonth),
    );
    openMonth = firstOpenInvoiceMonth(first.dueMonth, (month) =>
      billIsClosed(card, month, todaySp, closures),
    );
  }
  const [startYear, startMonth] = first.dueMonth.split("-").map(Number);
  const [openYear, openMonthNumber] = openMonth.split("-").map(Number);
  const shift = (openYear! - startYear!) * 12 + openMonthNumber! - startMonth!;
  if (shift <= 0) return { plan, shiftedFrom: null };
  return {
    plan: shiftInstallmentPlan(plan, shift),
    shiftedFrom: first.dueMonth,
  };
}

/** Pure: `obligation_month` date ("2026-10-01") -> `YYYY-MM` ("2026-10"). */
export function obligationMonthYm(obligationMonth: string): string {
  const match = /^(\d{4}-(?:0[1-9]|1[0-2]))-\d{2}$/.exec(obligationMonth);
  if (match === null) {
    throw new Error(
      `Invalid obligation_month "${obligationMonth}", expected YYYY-MM-DD`,
    );
  }
  return match[1] as string;
}

export type ObligationPaymentKey = {
  obligationId: string;
  month: string;
  transactionId: string;
  paidOn: string | null;
  /** The MATERIALIZED transaction's amount — the actual paid, not the
   * (editable) template amount. */
  amountCents: number;
};

/**
 * The `(obligationId, month)` pairs already materialized inside a month
 * window — the paid set the projector subtracts (anti-double-count) — plus
 * each payment's actual amount, so callers never re-query the same rows.
 */
export async function listObligationPayments(
  client: AppSupabaseClient,
  householdId: string,
  fromMonth: string,
  toMonth: string,
): Promise<ObligationPaymentKey[]> {
  const { data, error } = await client
    .from("transactions")
    .select("obligation_id, obligation_month, amount_cents, id, occurred_on")
    .eq("household_id", householdId)
    .not("obligation_id", "is", null)
    .gte("obligation_month", `${fromMonth}-01`)
    .lte("obligation_month", `${toMonth}-01`);
  if (error !== null) {
    throw new Error(`listObligationPayments failed: ${error.message}`);
  }
  return (
    (data ?? []) as Array<
      Pick<
        TransactionRow,
        | "obligation_id"
        | "obligation_month"
        | "amount_cents"
        | "id"
        | "occurred_on"
      >
    >
  ).map((row) => ({
    obligationId: row.obligation_id as string,
    month: obligationMonthYm(row.obligation_month as string),
    amountCents: row.amount_cents,
    transactionId: row.id,
    paidOn: row.occurred_on,
  }));
}

export type ObligationsPressure = {
  month: string;
  /** Sum of the month's projected obligations not yet paid. */
  projectedUnpaidCents: number;
  /** Sum of the month's materialized obligation payments (actuals). */
  paidCents: number;
  /** projectedUnpaidCents + paidCents — the month's fixed-obligation total. */
  totalCents: number;
};

/**
 * Reduce a month's projected entries + materialized payment rows into the
 * fixed-obligation pressure figure. Pure: callers fetch/project and pass here.
 */
export function summarizeObligationsPressure(
  month: string,
  projected: ProjectedEntry[],
  paidRows: Pick<TransactionRow, "amount_cents">[],
): ObligationsPressure {
  let projectedUnpaidCents = 0;
  for (const entry of projected) {
    projectedUnpaidCents += entry.amountCents;
  }
  let paidCents = 0;
  for (const row of paidRows) {
    paidCents += row.amount_cents;
  }
  return {
    month,
    projectedUnpaidCents,
    paidCents,
    totalCents: projectedUnpaidCents + paidCents,
  };
}

/**
 * This month's fixed-obligation pressure for a household: projected-unpaid
 * (via the pure domain projector, minus already-paid months) plus the month's
 * materialized actuals.
 */
export async function getObligationsPressure(
  client: AppSupabaseClient,
  householdId: string,
  month: string,
): Promise<ObligationsPressure> {
  // Independent reads — one parallel round trip; the payments query already
  // carries each actual's amount, so no third query over the same rows.
  const [obligations, payments] = await Promise.all([
    listObligations(client, householdId),
    listObligationPayments(client, householdId, month, month),
  ]);
  const paid = new Set(payments.map((p) => paidKey(p.obligationId, p.month)));
  const projected = projectObligations(obligations.map(mapObligationRow), {
    fromMonth: month,
    toMonth: month,
    paid,
  });

  return summarizeObligationsPressure(
    month,
    projected,
    payments.map((p) => ({ amount_cents: p.amountCents })),
  );
}
