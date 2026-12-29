/**
 * In-memory fake of the subset of the Supabase JS client that the
 * `@family-finance/db` repositories actually use.
 *
 * Task 11 proves the MVP story end-to-end OFFLINE: the REAL repository functions
 * (createTransaction, getMonthlySummary, getCardPressure, ...) run unchanged
 * against this fake, so the dashboard numbers are computed by the same code path
 * production uses — only the network/Postgres edge is replaced by an in-memory
 * store. There are NO live network calls.
 *
 * Scope (intentionally minimal — only what the repositories call):
 *   from(table)
 *     .select(cols, { count: "exact" }?) | .insert(payload) | .update(changes)
 *     .delete() | .upsert(payload, { onConflict })
 *     .eq / .in / .neq / .gte / .lte / .is / .not(col, "is", null) / .ilike
 *     .order(col, { ascending }) | .limit(n) | .range(from, to)
 *     .single() | .maybeSingle()
 * A query builder is a PromiseLike resolving to `{ data, error }`, matching the
 * Supabase contract the repositories destructure.
 *
 * This is a TEST fake. It does NOT enforce RLS (the real schema does); the test
 * always passes the correct household_id, so household scoping is still
 * exercised through the repositories' explicit `.eq("household_id", ...)`.
 * It enforces only the unique keys listed in UNIQUE_KEYS, answering a violating
 * insert with Postgres' `23505` code like PostgREST does.
 */

import { createHash, randomUUID } from "node:crypto";
import type { Database } from "@family-finance/db";

type Row = Record<string, unknown>;

type Result<T> = {
  data: T;
  error: { message: string; code?: string } | null;
  /** Present when the query asked for `{ count: "exact" }` (else null). */
  count?: number | null;
};

type Filter =
  | { op: "eq"; column: string; value: unknown }
  | { op: "in"; column: string; values: unknown[] }
  | { op: "neq"; column: string; value: unknown }
  | { op: "gte"; column: string; value: unknown }
  | { op: "lte"; column: string; value: unknown }
  | { op: "is"; column: string; value: null }
  | { op: "not-is-null"; column: string }
  | { op: "ilike"; column: string; pattern: string }
  | {
      op: "or-ilike";
      column: "";
      conditions: { column: string; pattern: string }[];
    };

/**
 * Compile a SQL LIKE/ILIKE pattern (with `\` escapes) into a case-insensitive
 * anchored RegExp, mirroring Postgres semantics: `%` = any run, `_` = any one
 * character, `\%`/`\_`/`\\` = the literal character.
 */
function ilikePatternToRegExp(pattern: string): RegExp {
  let regex = "";
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i] as string;
    if (ch === "\\" && i + 1 < pattern.length) {
      regex += (pattern[i + 1] as string).replace(
        /[.*+?^${}()|[\]\\]/g,
        "\\$&",
      );
      i += 2;
      continue;
    }
    if (ch === "%") {
      regex += "[\\s\\S]*";
    } else if (ch === "_") {
      regex += "[\\s\\S]";
    } else {
      regex += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
    i += 1;
  }
  return new RegExp(`^${regex}$`, "i");
}

type Order = { column: string; ascending: boolean };

/** Unique keys mirrored from the schema, per table. */
const UNIQUE_KEYS: Record<string, string[][]> = {
  investment_buckets: [["household_id", "slug"]],
};

/** True when `row` repeats a unique key of `tableName` already in `rows`. */
function violatesUniqueKey(tableName: string, rows: Row[], row: Row): boolean {
  return (UNIQUE_KEYS[tableName] ?? []).some((columns) =>
    rows.some((existing) =>
      columns.every((column) => existing[column] === row[column]),
    ),
  );
}

/** A tiny auto-incrementing id generator so inserted rows get stable ids. */
function makeIdFactory(): () => string {
  let n = 0;
  return () => {
    n += 1;
    return `row-${String(n).padStart(6, "0")}`;
  };
}

export type FakeDatabaseSeed = {
  [table: string]: Row[];
};

export class FakeSupabaseStore {
  readonly tables: Map<string, Row[]> = new Map();
  private readonly nextId = makeIdFactory();

  constructor(seed: FakeDatabaseSeed = {}) {
    for (const [table, rows] of Object.entries(seed)) {
      this.tables.set(
        table,
        rows.map((r) => ({ ...r })),
      );
    }
  }

  table(name: string): Row[] {
    let rows = this.tables.get(name);
    if (rows === undefined) {
      rows = [];
      this.tables.set(name, rows);
    }
    return rows;
  }

  /** Assign an id + timestamps to a freshly inserted row (mimics DB defaults). */
  materialize(payload: Row): Row {
    const now = new Date().toISOString();
    const row: Row = { ...payload };
    if (row.id === undefined) {
      row.id = this.nextId();
    }
    if (row.created_at === undefined) {
      row.created_at = now;
    }
    if (row.updated_at === undefined) {
      row.updated_at = now;
    }
    return row;
  }
}

type Mutation =
  | { kind: "select" }
  | { kind: "insert"; rows: Row[] }
  | { kind: "upsert"; rows: Row[]; conflictColumns: string[] }
  | { kind: "update"; changes: Row }
  | { kind: "delete" };

class QueryBuilder<T> implements PromiseLike<Result<T>> {
  private filters: Filter[] = [];
  private orders: Order[] = [];
  private limitCount: number | null = null;
  private rangeBounds: { from: number; to: number } | null = null;
  private countMode: "exact" | null = null;
  private filteredCount: number | null = null;
  private mutation: Mutation = { kind: "select" };
  private returnsRows = false;
  private shape: "many" | "single" | "maybe" = "many";

  constructor(
    private readonly store: FakeSupabaseStore,
    private readonly tableName: string,
  ) {}

  select(_columns?: string, options?: { count?: "exact" }): this {
    // After insert/update the caller chains .select() to get the rows back.
    this.returnsRows = true;
    this.countMode = options?.count ?? null;
    return this;
  }

  insert(payload: Row | Row[]): this {
    const rows = Array.isArray(payload) ? payload : [payload];
    this.mutation = { kind: "insert", rows };
    return this;
  }

  upsert(payload: Row | Row[], options: { onConflict: string }): this {
    this.mutation = {
      kind: "upsert",
      rows: Array.isArray(payload) ? payload : [payload],
      conflictColumns: options.onConflict.split(","),
    };
    return this;
  }

  in(column: string, values: unknown[]): this {
    this.filters.push({ op: "in", column, values });
    return this;
  }

  update(changes: Row): this {
    this.mutation = { kind: "update", changes };
    return this;
  }

  delete(): this {
    this.mutation = { kind: "delete" };
    return this;
  }

  eq(column: string, value: unknown): this {
    this.filters.push({ op: "eq", column, value });
    return this;
  }

  neq(column: string, value: unknown): this {
    this.filters.push({ op: "neq", column, value });
    return this;
  }

  gte(column: string, value: unknown): this {
    this.filters.push({ op: "gte", column, value });
    return this;
  }

  lte(column: string, value: unknown): this {
    this.filters.push({ op: "lte", column, value });
    return this;
  }

  is(column: string, value: null): this {
    this.filters.push({ op: "is", column, value });
    return this;
  }

  or(expression: string): this {
    const terms = [
      ...expression.matchAll(/(\w+)\.ilike\.("(?:[^"\\]|\\.)*")(?:,|$)/g),
    ];
    if (terms.map((term) => term[0]).join("") !== expression)
      throw new Error("Unsupported OR filter");
    this.filters.push({
      op: "or-ilike",
      column: "",
      conditions: terms.map((term) => ({
        column: term[1]!,
        pattern: JSON.parse(term[2]!) as string,
      })),
    });
    return this;
  }

  ilike(column: string, pattern: string): this {
    this.filters.push({ op: "ilike", column, pattern });
    return this;
  }

  not(column: string, operator: string, value: unknown): this {
    // The repositories only use `.not("credit_card_id", "is", null)`.
    if (operator === "is" && value === null) {
      this.filters.push({ op: "not-is-null", column });
      return this;
    }
    throw new Error(`fake-supabase: unsupported .not(${operator})`);
  }

  order(column: string, options?: { ascending?: boolean }): this {
    this.orders.push({ column, ascending: options?.ascending ?? true });
    return this;
  }

  limit(count: number): this {
    this.limitCount = count;
    return this;
  }

  range(from: number, to: number): this {
    this.rangeBounds = { from, to };
    return this;
  }

  single(): this {
    this.shape = "single";
    return this;
  }

  maybeSingle(): this {
    this.shape = "maybe";
    return this;
  }

  private matches(row: Row): boolean {
    return this.filters.every((f) => {
      const cell = row[f.column];
      switch (f.op) {
        case "in":
          return f.values.includes(cell);
        case "eq":
          return cell === f.value;
        case "neq":
          return cell !== f.value;
        case "gte":
          return (cell as string | number) >= (f.value as string | number);
        case "lte":
          return (cell as string | number) <= (f.value as string | number);
        case "is":
          return cell === null || cell === undefined;
        case "not-is-null":
          return cell !== null && cell !== undefined;
        case "or-ilike":
          return f.conditions.some(
            (condition) =>
              typeof row[condition.column] === "string" &&
              ilikePatternToRegExp(condition.pattern).test(
                row[condition.column] as string,
              ),
          );
        case "ilike":
          return (
            typeof cell === "string" &&
            ilikePatternToRegExp(f.pattern).test(cell)
          );
        default:
          return true;
      }
    });
  }

  private applyOrder(rows: Row[]): Row[] {
    if (this.orders.length === 0) {
      return rows;
    }
    const sorted = [...rows];
    sorted.sort((a, b) => {
      for (const o of this.orders) {
        const av = a[o.column] as string | number | null;
        const bv = b[o.column] as string | number | null;
        if (av === bv) continue;
        if (av === null || av === undefined) return o.ascending ? -1 : 1;
        if (bv === null || bv === undefined) return o.ascending ? 1 : -1;
        const cmp = av < bv ? -1 : 1;
        return o.ascending ? cmp : -cmp;
      }
      return 0;
    });
    return sorted;
  }

  private execute(): Result<unknown> {
    const rows = this.store.table(this.tableName);

    if (this.mutation.kind === "insert") {
      const duplicate = this.mutation.rows.some((r) =>
        violatesUniqueKey(this.tableName, rows, r),
      );
      if (duplicate) {
        return {
          data: null,
          error: {
            code: "23505",
            message: "duplicate key value violates unique constraint",
          },
        };
      }
      const inserted = this.mutation.rows.map((r) => {
        const row = this.store.materialize(r);
        rows.push(row);
        return row;
      });
      return this.shapeResult(inserted);
    }

    if (this.mutation.kind === "upsert") {
      const { conflictColumns } = this.mutation;
      const affected = this.mutation.rows.map((payload) => {
        const existing = rows.find((row) =>
          conflictColumns.every((column) => row[column] === payload[column]),
        );
        if (existing !== undefined) {
          Object.assign(existing, payload);
          return existing;
        }
        const row = this.store.materialize(payload);
        rows.push(row);
        return row;
      });
      return this.shapeResult(affected);
    }

    if (this.mutation.kind === "update") {
      const changes = this.mutation.changes;
      const affected: Row[] = [];
      for (const row of rows) {
        if (this.matches(row)) {
          Object.assign(row, changes, {
            updated_at: new Date().toISOString(),
          });
          affected.push(row);
        }
      }
      return this.shapeResult(affected);
    }

    if (this.mutation.kind === "delete") {
      const kept: Row[] = [];
      const removed: Row[] = [];
      for (const row of rows) {
        if (this.matches(row)) {
          removed.push(row);
        } else {
          kept.push(row);
        }
      }
      this.store.tables.set(this.tableName, kept);
      const link =
        this.tableName === "transactions"
          ? "transaction_id"
          : this.tableName === "installments"
            ? "installment_id"
            : null;
      if (link)
        for (const r of this.store.table("pluggy_records"))
          if (removed.some((row) => row.id === r[link])) r[link] = null;
      return this.shapeResult(removed);
    }

    // select
    let result = rows.filter((r) => this.matches(r));
    result = this.applyOrder(result);
    // Exact count = filtered rows BEFORE pagination, matching PostgREST.
    this.filteredCount = result.length;
    if (this.rangeBounds !== null) {
      result = result.slice(this.rangeBounds.from, this.rangeBounds.to + 1);
    }
    if (this.limitCount !== null) {
      result = result.slice(0, this.limitCount);
    }
    return this.shapeResult(result.map((r) => ({ ...r })));
  }

  private shapeResult(rows: Row[]): Result<unknown> {
    const count = this.countMode === "exact" ? this.filteredCount : null;
    if (this.shape === "single") {
      const first = rows[0];
      if (first === undefined) {
        return { data: null, error: { message: "no rows returned" }, count };
      }
      return { data: first, error: null, count };
    }
    if (this.shape === "maybe") {
      return { data: rows[0] ?? null, error: null, count };
    }
    if (!this.returnsRows && this.mutation.kind !== "select") {
      // A mutation without .select() returns no data (e.g. update/delete).
      return { data: null, error: null, count };
    }
    return { data: rows, error: null, count };
  }

  then<TResult1 = Result<T>, TResult2 = never>(
    onfulfilled?:
      | ((value: Result<T>) => TResult1 | PromiseLike<TResult1>)
      | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    try {
      const result = this.execute() as Result<T>;
      return Promise.resolve(result).then(onfulfilled, onrejected);
    } catch (error) {
      return Promise.reject(error).then(onfulfilled, onrejected) as never;
    }
  }
}

/**
 * JS stand-in for the `create_installment_purchase` plpgsql function
 * (supabase/migrations/0002_create_installment_purchase.sql). The REAL atomicity
 * guarantee is proven separately against Docker Postgres by the verifier; here we
 * only reproduce the happy-path DATA SHAPE so the repository's `.rpc()` call path
 * persists and returns rows exactly as the SQL function would: insert the group,
 * then every parcel linked to the inserted group's id, and return
 * `{ group, installments }`. Inserts go through `store.materialize`, so later
 * reads over the fake (getCardPressure, findUpcomingInstallments) see the rows.
 */
function createInstallmentPurchaseRpc(
  store: FakeSupabaseStore,
  args: { group_payload: Row; installments_payload: Row[] },
): Result<{ group: Row; installments: Row[] }> {
  const idempotencyKey = args.group_payload.idempotency_key;
  const existing =
    typeof idempotencyKey === "string"
      ? store
          .table("installment_groups")
          .find(
            (row) =>
              row.household_id === args.group_payload.household_id &&
              row.idempotency_key === idempotencyKey,
          )
      : undefined;
  if (existing !== undefined) {
    const payloadKeys = [
      "household_id",
      "credit_card_id",
      "number",
      "installment_count",
      "amount_cents",
      "due_month",
      "description",
      "category_id",
      "subcategory_id",
      "responsibility_scope",
      "responsible_user_id",
      "created_by_user_id",
    ];
    const normalize = (row: Row) =>
      Object.fromEntries(payloadKeys.map((key) => [key, row[key] ?? null]));
    const requested = args.installments_payload
      .map(normalize)
      .sort((a, b) => Number(a.number) - Number(b.number));
    const persisted = store
      .table("installments")
      .filter((row) => row.installment_group_id === existing.id)
      .map(normalize)
      .sort((a, b) => Number(a.number) - Number(b.number));
    if (JSON.stringify(requested) !== JSON.stringify(persisted)) {
      return {
        data: null as unknown as { group: Row; installments: Row[] },
        error: {
          message: "idempotency key reused with different installments payload",
        },
      };
    }
    return {
      data: {
        group: existing,
        installments: store
          .table("installments")
          .filter((row) => row.installment_group_id === existing.id),
      },
      error: null,
    };
  }

  const group = store.materialize({ ...args.group_payload });
  store.table("installment_groups").push(group);

  const installments = args.installments_payload.map((parcel) => {
    const row = store.materialize({
      ...parcel,
      // The SQL function fills installment_group_id + household_id from the
      // freshly inserted group; mirror that here.
      household_id: group.household_id,
      installment_group_id: group.id,
    });
    store.table("installments").push(row);
    return row;
  });

  return { data: { group, installments }, error: null };
}

/**
 * JS stand-in for the `confirm_import` plpgsql function
 * (supabase/migrations/0004_confirm_import.sql). The REAL atomicity guarantee and
 * the import_rows audit trail are proven separately against Docker Postgres by the
 * verifier; here we only reproduce the happy-path DATA EFFECT so the repository's
 * `.rpc()` call path persists rows exactly as the SQL function would: insert the
 * import_batch, then walk the rows IN ORDER — for each row that carries a
 * `transaction`, insert it linked to the batch (import_batch_id) and count it; for
 * every row, insert an import_rows audit record linked to the batch and to the
 * produced transaction id (null for audit-only rows). Inserts go through
 * `store.materialize`, so later reads over the fake (getMonthlySummary,
 * findRecentTransactions, ...) see the imported transactions. Returns the same
 * `{ batch, imported_rows }` summary the SQL function returns.
 */
function confirmImportRpc(
  store: FakeSupabaseStore,
  args: { batch_payload: Row; rows_payload: Row[] },
): Result<{ batch: Row; imported_rows: number }> {
  const batch = store.materialize({ ...args.batch_payload });
  store.table("import_batches").push(batch);

  let importedRows = 0;
  for (const entry of args.rows_payload) {
    const txPayload = entry.transaction as Row | null | undefined;
    let transactionId: string | null = null;

    if (txPayload != null) {
      // The SQL function fills import_batch_id from the freshly inserted batch.
      const tx = store.materialize({
        ...txPayload,
        import_batch_id: batch.id,
      });
      store.table("transactions").push(tx);
      transactionId = tx.id as string;
      importedRows += 1;
    }

    const auditRow = store.materialize({
      household_id: batch.household_id,
      import_batch_id: batch.id,
      source_line: entry.source_line ?? null,
      occurred_on: entry.occurred_on ?? null,
      amount_cents: entry.amount_cents ?? null,
      description: entry.description ?? null,
      error_message: entry.error_message ?? null,
      is_duplicate: entry.is_duplicate ?? false,
      transaction_id: transactionId,
    });
    store.table("import_rows").push(auditRow);
  }

  return { data: { batch, imported_rows: importedRows }, error: null };
}

/**
 * JS stand-in for the `merge_category` plpgsql function
 * (supabase/migrations/0003_merge_category.sql). The REAL atomicity guarantee is
 * proven separately against Docker Postgres by the verifier; here we only
 * reproduce the happy-path DATA EFFECT so the repository's `.rpc()` call path
 * mutates the store exactly as the SQL function would: re-point every row that
 * referenced the source category onto the target across the five household-scoped
 * tables, then archive the source category (is_active = false). Returns the same
 * `{ source, moved }` summary shape so callers can assert the merge happened.
 */
function mergeCategoryRpc(
  store: FakeSupabaseStore,
  args: {
    target_household_id: string;
    source_category_id: string;
    target_category_id: string;
  },
): Result<Row> {
  const { target_household_id, source_category_id, target_category_id } = args;

  // Re-point a household-scoped table's source rows onto the target; return the
  // count moved, matching the SQL function's `get diagnostics ... row_count`.
  const repoint = (table: string): number => {
    let moved = 0;
    for (const row of store.table(table)) {
      if (
        row.household_id === target_household_id &&
        row.category_id === source_category_id
      ) {
        row.category_id = target_category_id;
        moved += 1;
      }
    }
    return moved;
  };

  const moved = {
    transactions: repoint("transactions"),
    installment_groups: repoint("installment_groups"),
    installments: repoint("installments"),
    subcategories: repoint("subcategories"),
    categorization_memory: repoint("categorization_memory"),
  };

  // Archive the now-empty source category and return its updated row.
  let source: Row | null = null;
  for (const row of store.table("categories")) {
    if (
      row.household_id === target_household_id &&
      row.id === source_category_id
    ) {
      row.is_active = false;
      source = row;
    }
  }

  return { data: { source, moved }, error: null };
}

/**
 * JS stand-in for the `materialize_obligation_payment` plpgsql function
 * (supabase/migrations/0011_create_obligations.sql, extended by 0017/0018). The REAL
 * atomicity + idempotency guarantee (unique partial index) is proven against
 * live Postgres separately; here we reproduce the happy-path DATA EFFECT:
 * insert ONE expense transaction linked via obligation_id/obligation_month —
 * or return the existing one with already_paid = true — with occurred_on
 * defaulting to the month's due day and amount defaulting to the forecast
 * unless either value is explicitly overridden.
 */
function materializeObligationPaymentRpc(
  store: FakeSupabaseStore,
  args: {
    target_obligation_id: string;
    target_month: string;
    paid_on?: string | null;
    target_amount_cents?: number | null;
    target_account_id?: string | null;
  },
): Result<Row> {
  const obligation = store
    .table("obligations")
    .find((r) => r.id === args.target_obligation_id);
  if (obligation === undefined) {
    return {
      data: null as unknown as Row,
      error: { message: `obligation ${args.target_obligation_id} not found` },
    };
  }
  if (obligation.status !== "active") {
    return {
      data: null as unknown as Row,
      error: { message: `obligation is ${String(obligation.status)}` },
    };
  }

  if (
    args.target_account_id != null &&
    !store
      .table("accounts")
      .some(
        (account) =>
          account.id === args.target_account_id &&
          account.household_id === obligation.household_id,
      )
  ) {
    return {
      data: null as unknown as Row,
      error: {
        message: `account ${args.target_account_id} not found in obligation household`,
      },
    };
  }

  const monthStart = `${args.target_month}-01`;
  const existing = store
    .table("transactions")
    .find(
      (r) =>
        r.obligation_id === obligation.id && r.obligation_month === monthStart,
    );
  if (existing !== undefined) {
    return {
      data: { transaction: existing, already_paid: true },
      error: null,
    };
  }

  const dueDay = String(obligation.due_day as number).padStart(2, "0");
  const tx = store.materialize({
    household_id: obligation.household_id,
    kind: "expense",
    amount_cents: args.target_amount_cents ?? obligation.amount_cents,
    occurred_on: args.paid_on ?? `${args.target_month}-${dueDay}`,
    description: obligation.description,
    category_id: obligation.category_id ?? null,
    subcategory_id: obligation.subcategory_id ?? null,
    account_id: args.target_account_id ?? obligation.account_id,
    credit_card_id: null,
    installment_id: null,
    responsibility_scope: obligation.responsibility_scope ?? "household",
    responsible_user_id: obligation.responsible_user_id ?? null,
    created_by_user_id: obligation.created_by_user_id,
    import_batch_id: null,
    obligation_id: obligation.id,
    obligation_month: monthStart,
  });
  store.table("transactions").push(tx);
  return { data: { transaction: tx, already_paid: false }, error: null };
}

/**
 * JS stand-in for the `settle_card_bill` plpgsql function (migration 202610070000).
 * Reproduces the happy-path DATA EFFECT: insert ONE kind='transfer' row
 * (account = source, card = destination, bill_month = the settled marker) —
 * or return the existing one with replayed = true.
 */
function settleCardBillRpc(
  store: FakeSupabaseStore,
  args: {
    target_household_id: string;
    target_credit_card_id: string;
    target_account_id: string;
    target_bill_month: string;
    target_amount_cents: number;
    target_paid_on: string | null;
    target_created_by_user_id: string;
    target_idempotency_key: string;
  },
): Result<Row> {
  const card = store
    .table("credit_cards")
    .find(
      (r) =>
        r.id === args.target_credit_card_id &&
        r.household_id === args.target_household_id,
    );
  if (card === undefined) {
    return {
      data: null as unknown as Row,
      error: { message: `card ${args.target_credit_card_id} not found` },
    };
  }
  const existing = store
    .table("transactions")
    .find(
      (r) =>
        r.household_id === args.target_household_id &&
        r.idempotency_key === args.target_idempotency_key,
    );
  if (existing !== undefined) {
    if (
      existing.kind !== "transfer" ||
      existing.credit_card_id !== args.target_credit_card_id ||
      existing.account_id !== args.target_account_id ||
      existing.bill_month !== args.target_bill_month ||
      existing.amount_cents !== args.target_amount_cents ||
      existing.occurred_on !==
        (args.target_paid_on ?? `${args.target_bill_month}-01`)
    ) {
      return {
        data: null as unknown as Row,
        error: { message: "idempotency key reused with a different payment" },
      };
    }
    return { data: { transaction: existing, replayed: true }, error: null };
  }
  const month = args.target_bill_month;
  const tx = store.materialize({
    household_id: args.target_household_id,
    kind: "transfer",
    amount_cents: args.target_amount_cents,
    occurred_on: args.target_paid_on ?? `${month}-01`,
    description: `Fatura ${String(card.name)} — ${month.slice(5, 7)}/${month.slice(0, 4)}`,
    category_id: null,
    subcategory_id: null,
    account_id: args.target_account_id,
    credit_card_id: args.target_credit_card_id,
    installment_id: null,
    responsibility_scope: "household",
    responsible_user_id: null,
    created_by_user_id: args.target_created_by_user_id,
    import_batch_id: null,
    obligation_id: null,
    obligation_month: null,
    bill_month: month,
    invoice_month: null,
    idempotency_key: args.target_idempotency_key,
  });
  store.table("transactions").push(tx);
  return { data: { transaction: tx, replayed: false }, error: null };
}

/**
 * Build a fake Supabase client. The returned object is structurally compatible
 * with the `AppSupabaseClient` surface the repositories use (`.from(table)...`
 * and `.rpc(name, args)`). We deliberately cast at the call site in the test to
 * keep this fake free of the full generated Supabase generic types.
 */
export function createFakeSupabaseClient(store: FakeSupabaseStore): {
  from(table: string): QueryBuilder<unknown>;
  rpc(name: string, args: Record<string, unknown>): Promise<Result<unknown>>;
} {
  return {
    from(table: string): QueryBuilder<unknown> {
      return new QueryBuilder(store, table);
    },
    rpc(name: string, args: Record<string, unknown>): Promise<Result<unknown>> {
      if (name.startsWith("pluggy_"))
        return Promise.resolve(pluggyRpc(store, name, args));
      if (name === "create_installment_purchase") {
        return Promise.resolve(
          createInstallmentPurchaseRpc(
            store,
            args as {
              group_payload: Row;
              installments_payload: Row[];
            },
          ),
        );
      }
      if (name === "confirm_import") {
        return Promise.resolve(
          confirmImportRpc(
            store,
            args as {
              batch_payload: Row;
              rows_payload: Row[];
            },
          ),
        );
      }
      if (name === "materialize_obligation_payment") {
        return Promise.resolve(
          materializeObligationPaymentRpc(
            store,
            args as {
              target_obligation_id: string;
              target_month: string;
              paid_on?: string | null;
              target_amount_cents?: number | null;
              target_account_id?: string | null;
            },
          ),
        );
      }
      if (name === "merge_category") {
        return Promise.resolve(
          mergeCategoryRpc(
            store,
            args as {
              target_household_id: string;
              source_category_id: string;
              target_category_id: string;
            },
          ),
        );
      }
      if (name === "settle_card_bill") {
        return Promise.resolve(
          settleCardBillRpc(
            store,
            args as {
              target_household_id: string;
              target_credit_card_id: string;
              target_account_id: string;
              target_bill_month: string;
              target_amount_cents: number;
              target_paid_on: string | null;
              target_created_by_user_id: string;
              target_idempotency_key: string;
            },
          ),
        );
      }
      throw new Error(`fake-supabase: unsupported .rpc(${name})`);
    },
  };
}

// Mirror the six guarded RPCs in 202612230000_pluggy_sync.sql. As elsewhere
// in this fake, the seed represents the signed-in user's visible membership.
type Payload =
  Database["public"]["Functions"]["pluggy_apply_sync"]["Args"]["payload"];
type Op = Payload["operations"][number];
type Entry = Extract<Op, { type: "create_transaction" }>["entry"];
type Ingest = Exclude<
  Op,
  { type: "update" | "replace_id" | "missing" | "dismiss" }
>;

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error("Invalid Pluggy operation");
}
function removeRow(rows: Row[], target: Row) {
  const index = rows.indexOf(target);
  if (index >= 0) rows.splice(index, 1);
}

function pluggyRpc(
  store: FakeSupabaseStore,
  name: string,
  args: Row,
): Result<unknown> {
  const before = structuredClone(store.tables);
  try {
    return { data: executePluggy(store, name, args), error: null };
  } catch (error) {
    store.tables.clear();
    for (const [key, rows] of before) store.tables.set(key, rows);
    const { code } = error as { code?: string };
    return { data: null, error: { message: "Pluggy sync failed", code } };
  }
}

function executePluggy(store: FakeSupabaseStore, name: string, args: Row) {
  const connections = store.table("pluggy_connections");
  const accounts = store.table("pluggy_accounts");
  const records = store.table("pluggy_records");
  const conn = connections.find((c) => c.id === args.target_connection_id);
  const home = conn?.household_id ?? args.target_household_id;
  const member = store
    .table("household_members")
    .find((m) => m.household_id === home && m.is_active);
  check(member?.user_id);
  const now = new Date().toISOString();
  if (name === "pluggy_connect") return pluggyConnect(store, args, member);
  if (name === "pluggy_verify_records")
    return pluggyVerify(records, args, home, now);
  if (name === "pluggy_delete_plan") return pluggyDeletePlan(store, args, home);
  check(conn);
  if (name === "pluggy_begin_sync") {
    if (
      conn.sync_run_id &&
      Date.parse(String(conn.sync_started_at)) >= Date.now() - 600000
    )
      return null;
    Object.assign(conn, {
      sync_run_id: randomUUID(),
      sync_started_at: now,
      updated_at: now,
    });
    return conn.sync_run_id;
  }
  check(args.target_run_id && args.target_run_id === conn.sync_run_id);
  Object.assign(conn, {
    sync_run_id: null,
    sync_started_at: null,
    updated_at: now,
  });
  if (name === "pluggy_fail_sync") {
    conn.last_error = args.error_code;
    return;
  }
  const account = accounts.find(
    (a) => a.connection_id === conn.id && a.household_id === home,
  );
  check(name === "pluggy_apply_sync" && account?.credit_card_id);
  const payload = args.payload as Payload;
  check(
    typeof payload.complete === "boolean" && Array.isArray(payload.operations),
  );
  const counts = applyOperations(store, account, member.user_id, payload);
  conn.last_error = null;
  conn.activated_at ??= now;
  if (payload.complete)
    Object.assign(conn, {
      last_synced_at: now,
      bank_updated_at: payload.bankUpdatedAt,
      consent_expires_at: payload.consentExpiresAt,
    });
  return counts;
}

function pluggyConnect(store: FakeSupabaseStore, args: Row, member: Row) {
  const home = member.household_id;
  const connections = store.table("pluggy_connections");
  const accounts = store.table("pluggy_accounts");
  const existing = connections.find((c) => c.item_id === args.target_item_id);
  const mapped = accounts.find(
    (a) =>
      a.credit_card_id === args.target_credit_card_id ||
      a.pluggy_account_id === args.target_pluggy_account_id,
  );
  if (existing) {
    check(
      existing.household_id === home &&
        mapped?.connection_id === existing.id &&
        mapped?.credit_card_id === args.target_credit_card_id &&
        mapped?.pluggy_account_id === args.target_pluggy_account_id,
    );
    return existing.id;
  }
  check(
    !mapped &&
      store
        .table("credit_cards")
        .some(
          (c) => c.id === args.target_credit_card_id && c.household_id === home,
        ),
  );
  const id = randomUUID();
  connections.push(
    store.materialize({
      id,
      household_id: home,
      owner_user_id: member.user_id,
      item_id: args.target_item_id,
      bank_name: args.target_bank_name,
      activated_at: null,
      last_synced_at: null,
      last_error: null,
      sync_run_id: null,
      sync_started_at: null,
      bank_updated_at: null,
      consent_expires_at: null,
    }),
  );
  accounts.push({
    id: randomUUID(),
    household_id: home,
    connection_id: id,
    credit_card_id: args.target_credit_card_id,
    account_id: null,
    pluggy_account_id: args.target_pluggy_account_id,
    start_bill_month: args.target_start_bill_month,
  });
  return id;
}

function pluggyVerify(records: Row[], args: Row, home: unknown, now: string) {
  check(args.source === "user" || args.source === "ofx");
  let count = 0;
  for (const id of new Set(args.record_ids as string[])) {
    const r = records.find((row) => row.id === id && row.household_id === home);
    check(r);
    if (r.state === "linked" && !r.verified_at) {
      Object.assign(r, { verified_at: now, verified_by: args.source });
      count++;
    }
  }
  return count;
}

function pluggyDeletePlan(store: FakeSupabaseStore, args: Row, home: unknown) {
  const records = store.table("pluggy_records");
  const groups = store.table("installment_groups");
  const group = groups.find(
    (g) => g.id === args.target_group_id && g.household_id === home,
  );
  check(group);
  const parcels = store
    .table("installments")
    .filter((i) => i.installment_group_id === group.id);
  const linked = records.filter(
    (r) =>
      r.household_id === home && parcels.some((i) => i.id === r.installment_id),
  );
  check(
    parcels.every((p) => p.household_id === home) &&
      linked.some((r) => r.applied_occurred_on),
  );
  if (
    store
      .table("import_item_claims")
      .some((c) => c.installment_group_id === group.id)
  )
    throw Object.assign(new Error("Foreign key violation"), { code: "23503" });
  for (const r of linked)
    Object.assign(r, { state: "dismissed", installment_id: null });
  for (const p of parcels) removeRow(store.table("installments"), p);
  removeRow(groups, group);
  return;
}

function bankFacts(e: Entry, held: boolean) {
  check(
    e.pluggyTransactionId &&
      e.amountCents > 0 &&
      Number.isSafeInteger(e.amountCents) &&
      ["PENDING", "POSTED"].includes(e.status) &&
      ["income", "expense"].includes(e.kind),
  );
  if (e.installment)
    check(
      e.installment.count > 1 &&
        e.installment.number > 0 &&
        e.installment.number <= e.installment.count,
    );
  return {
    pluggy_transaction_id: e.pluggyTransactionId,
    pluggy_bill_id: e.pluggyBillId,
    status: e.status,
    kind: e.kind,
    amount_cents: e.amountCents,
    occurred_on: e.occurredOn,
    bill_month: e.billMonth,
    description_key: e.descriptionKey,
    held_description: held ? e.description : null,
    missing_since: null,
  };
}

// Written once: the plan is part of a record's identity.
function planFacts({ installment }: Entry) {
  return {
    plan_key: installment?.planKey ?? null,
    installment_number: installment?.number ?? null,
    installment_count: installment?.count ?? null,
    purchased_on: installment?.purchasedOn ?? null,
  };
}

function appFingerprint(row: Row, g?: Row) {
  const values = [
    row.amount_cents,
    g ? row.due_month : row.occurred_on,
    row.description,
    row.category_id,
    row.subcategory_id,
    row.responsibility_scope,
    row.responsible_user_id,
  ];
  if (g)
    values.push(
      g.id,
      g.purchased_on,
      g.description,
      g.purchase_description,
      g.category_id,
      g.subcategory_id,
      g.responsibility_scope,
      g.responsible_user_id,
    );
  else values.push(row.kind, row.credit_card_id);
  const json =
    "[" + values.map((v) => JSON.stringify(v ?? null)).join(", ") + "]";
  return createHash("sha256").update(json).digest("hex");
}

function applyOperations(
  store: FakeSupabaseStore,
  account: Row,
  userId: unknown,
  payload: Payload,
) {
  const now = new Date().toISOString();
  const { household_id, credit_card_id, pluggy_account_id } = account;
  const sameCard = (r: Row) =>
    r.household_id === household_id && r.credit_card_id === credit_card_id;
  const scope = { household_id, credit_card_id, created_by_user_id: userId };
  const records = store.table("pluggy_records");
  const transactions = store.table("transactions");
  const groups = store.table("installment_groups");
  const parcels = store.table("installments");
  const claims = store.table("import_item_claims");
  const byBankId = (id: string) =>
    records.find((r) => r.pluggy_transaction_id === id);
  const groupFor = (id: unknown) =>
    groups.find((g) => sameCard(g) && g.id === id);

  function insert(rows: Row[], fields: Row) {
    const row = store.materialize({ ...scope, id: randomUUID(), ...fields });
    rows.push(row);
    return row;
  }
  function details(
    op: Extract<Op, { type: "create_plan" | "create_transaction" }>,
    e: Entry,
  ) {
    const { categoryId, subcategoryId } = op.category;
    if (categoryId)
      check(
        store
          .table("categories")
          .some((c) => c.household_id === household_id && c.id === categoryId),
      );
    if (subcategoryId)
      check(
        store
          .table("subcategories")
          .some(
            (c) =>
              c.household_id === household_id &&
              c.id === subcategoryId &&
              c.category_id === categoryId,
          ),
      );
    return {
      description: e.description,
      category_id: categoryId,
      subcategory_id: subcategoryId,
      responsibility_scope: "household",
      responsible_user_id: null,
    };
  }
  function copyDetails(row: Row) {
    const {
      description,
      category_id,
      subcategory_id,
      responsibility_scope,
      responsible_user_id,
    } = row;
    return {
      description,
      category_id,
      subcategory_id,
      responsibility_scope,
      responsible_user_id,
    };
  }

  function release(key: "transaction_id" | "installment_id", id: unknown) {
    const old = records.find(
      (r) =>
        r[key] === id &&
        r.missing_since &&
        r.pluggy_account_id === pluggy_account_id,
    );
    if (old) removeRow(records, old);
    return old?.applied_occurred_on ?? null;
  }
  function updateTotal(g: Row) {
    const rows = parcels.filter((i) => i.installment_group_id === g.id);
    const sum = rows.reduce((n, i) => n + Number(i.amount_cents), 0);
    const first = Math.min(...rows.map((i) => Number(i.number)));
    g.total_amount_cents = sum + (first - 1) * Math.round(sum / rows.length);
  }

  function writeTransaction(
    op: Extract<Op, { type: "create_transaction" | "link_transaction" }>,
    e: Entry,
    r: Row,
  ) {
    let row: Row;
    check(!e.installment);
    if (op.type === "create_transaction") {
      row = insert(transactions, {
        ...details(op, e),
        amount_cents: e.amountCents,
        kind: e.kind,
        occurred_on: e.occurredOn,
        installment_id: null,
        account_id: null,
        bill_month: null,
      });
      r.applied_occurred_on = e.occurredOn;
    } else {
      const t = transactions.find(
        (t) =>
          sameCard(t) &&
          t.kind === e.kind &&
          t.id === op.transactionId &&
          Math.abs(Number(t.amount_cents) - e.amountCents) <= 10 &&
          Math.abs(
            Date.parse(String(t.occurred_on)) - Date.parse(e.occurredOn),
          ) <=
            5 * 86400000,
      );
      check(t);
      r.applied_occurred_on = release("transaction_id", t.id);
      check(!records.some((r) => r.transaction_id === t.id));
      row = t;
    }
    row.invoice_month = row.bank_invoice_month = e.billMonth;
    r.transaction_id = row.id;

    return row;
  }

  function insertParcel(
    group: Row,
    op: Extract<
      Op,
      { type: "create_plan" | "add_parcel" | "convert_transaction" }
    >,
    e: Entry,
    r: Row,
  ) {
    const { number, count } = e.installment!;
    check(
      group.installment_count === count &&
        !parcels.some(
          (i) => i.installment_group_id === group.id && i.number === number,
        ),
    );
    const peers = parcels.filter((i) => i.installment_group_id === group.id);
    const row = insert(parcels, {
      ...copyDetails(group),
      number,
      installment_group_id: group.id,
      amount_cents: e.amountCents,
      installment_count: count,
    });
    if (
      op.type !== "add_parcel" ||
      peers.some((p) =>
        records.some(
          (r) =>
            r.installment_id === p.id &&
            r.applied_occurred_on &&
            r.pluggy_account_id === pluggy_account_id,
        ),
      )
    ) {
      r.applied_occurred_on = group.purchased_on;
      if (op.type === "add_parcel") updateTotal(group);
    }
    return row;
  }

  function newGroup(
    op: Extract<Op, { type: "create_plan" | "convert_transaction" }>,
    e: Entry,
  ) {
    const { count, purchasedOn } = e.installment!;
    let converted: Row | undefined;
    if (op.type === "convert_transaction") {
      converted = transactions.find(
        (t) =>
          sameCard(t) &&
          t.kind === "expense" &&
          t.id === op.transactionId &&
          t.amount_cents === op.totalAmountCents,
      );
      if (converted) release("transaction_id", converted.id);
      check(
        converted &&
          !records.some((r) => r.transaction_id === op.transactionId),
      );
    }
    const group = insert(groups, {
      ...(op.type === "create_plan" ? details(op, e) : copyDetails(converted!)),
      purchased_on: purchasedOn,
      total_amount_cents: op.totalAmountCents,
      installment_count: count,
    });

    return { group, converted };
  }

  function ingest(op: Ingest) {
    const entries = "entries" in op ? op.entries : [op.entry];
    check(entries.length);
    let group: Row | undefined, converted: Row | undefined;
    let wrote = 0;
    for (const e of entries) {
      let r = byBankId(e.pluggyTransactionId);
      if (r) {
        check(r.pluggy_account_id === pluggy_account_id);
        if (r.state !== "conflict") continue;
      } else {
        r = {
          id: randomUUID(),
          household_id,
          pluggy_account_id,
          transaction_id: null,
          installment_id: null,
          applied_occurred_on: null,
          applied_amount_cents: null,
          applied_fingerprint: null,
          verified_at: null,
          verified_by: null,
          ...planFacts(e),
        };
        records.push(r);
      }
      wrote++;
      Object.assign(r, bankFacts(e, op.type === "hold"), {
        last_seen_at: now,
        state: op.type === "hold" ? "conflict" : "linked",
      });
      if (op.type === "hold") continue;
      if (
        ["link_transaction", "link_parcel", "convert_transaction"].includes(
          op.type,
        )
      )
        Object.assign(r, { verified_at: now, verified_by: "link" });
      let row: Row;
      if (op.type === "create_transaction" || op.type === "link_transaction") {
        row = writeTransaction(op, e, r);
      } else {
        check(e.installment && e.kind === "expense");
        const { number, count, planKey } = e.installment;
        if (op.type === "link_parcel") {
          const parcel = parcels.find(
            (i) =>
              sameCard(i) &&
              i.id === op.installmentId &&
              i.number === number &&
              i.installment_count === count,
          );
          check(parcel);
          r.applied_occurred_on = release("installment_id", parcel.id);
          check(!records.some((r) => r.installment_id === parcel.id));
          group = groupFor(parcel.installment_group_id);
          check(group);
          row = parcel;
        } else {
          if (op.type === "add_parcel") group = groupFor(op.groupId);
          else {
            check(planKey === entries[0]!.installment?.planKey);
            if (!group) ({ group, converted } = newGroup(op, e));
          }
          check(group);
          row = insertParcel(group, op, e, r);
        }
        row.due_month = e.billMonth;
        r.installment_id = row.id;
      }
      if (row.amount_cents === e.amountCents)
        r.applied_amount_cents = e.amountCents;
      r.applied_fingerprint = appFingerprint(row, group);
    }
    if (group) check(wrote === entries.length);
    if (converted) {
      for (const claim of claims)
        if (claim.transaction_id === converted.id)
          Object.assign(claim, {
            transaction_id: null,
            installment_group_id: group!.id,
            artifact_kind: "installment_group",
          });
      removeRow(transactions, converted);
    }
    return wrote > 0;
  }

  function missing(
    r: Row,
    row: Row | undefined,
    g: Row | undefined,
    pristine: boolean,
  ) {
    if (r.state === "conflict") {
      removeRow(records, r);
      return false;
    }
    const claimed = claims.some((c) =>
      g
        ? c.installment_group_id === g.id
        : c.transaction_id === r.transaction_id,
    );
    if (
      !payload.complete ||
      !row ||
      !pristine ||
      r.verified_at ||
      r.state !== "linked" ||
      claimed
    ) {
      r.missing_since ??= now;
      return false;
    }
    removeRow(records, r);
    removeRow(g ? parcels : transactions, row);
    if (g) {
      if (!parcels.some((i) => i.installment_group_id === g.id))
        removeRow(groups, g);
      else if (r.applied_occurred_on) updateTotal(g);
    }
    return true;
  }
  function changeRecord(r: Row, op: Extract<Op, { recordId: string }>) {
    const row = r.transaction_id
      ? transactions.find((t) => sameCard(t) && t.id === r.transaction_id)
      : parcels.find((i) => sameCard(i) && i.id === r.installment_id);
    const g = r.installment_id
      ? groupFor(row?.installment_group_id)
      : undefined;
    const pristine =
      row &&
      (!r.installment_id || g) &&
      appFingerprint(row, g) === r.applied_fingerprint;
    if (op.type === "missing") return missing(r, row, g, !!pristine);
    const facts = bankFacts(op.entry, r.state === "conflict");
    const old = byBankId(op.entry.pluggyTransactionId);
    check((!old || old === r) && (op.type === "replace_id" || old === r));
    const changed = Object.entries(facts).some(
      ([k, v]) => k !== "pluggy_transaction_id" && r[k] !== v,
    );
    if (!changed && old === r) return false;
    Object.assign(r, facts, { last_seen_at: now });
    if (!changed) return false;
    if (row && (!r.installment_id || g)) {
      if (row.amount_cents === r.applied_amount_cents) {
        row.amount_cents = r.applied_amount_cents = op.entry.amountCents;
        if (g && r.applied_occurred_on) updateTotal(g);
      }
      if (g) row.due_month = op.entry.billMonth;
      else {
        if (row.occurred_on === r.applied_occurred_on)
          row.occurred_on = r.applied_occurred_on = op.entry.occurredOn;
        row.invoice_month = row.bank_invoice_month = op.entry.billMonth;
      }
      if (pristine) r.applied_fingerprint = appFingerprint(row, g);
    }
    return true;
  }

  const linkedPlans = new Set<string>(),
    updatedPlans = new Set<string>();
  let created = 0,
    linked = 0,
    updated = 0,
    removed = 0;
  for (const op of payload.operations) {
    if ("recordId" in op) {
      const r = records.find(
        (r) =>
          r.id === op.recordId && r.pluggy_account_id === pluggy_account_id,
      );
      check(r);
      if (!changeRecord(r, op)) continue;
      if (op.type === "missing") {
        removed++;
        continue;
      }
    } else if (op.type === "dismiss") {
      check(op.pluggyTransactionIds.length);
      for (const id of op.pluggyTransactionIds) {
        const r = byBankId(id);
        check(r && r.pluggy_account_id === pluggy_account_id);
        if (r.state === "conflict")
          Object.assign(r, { state: "dismissed", held_description: null });
      }
    } else if (ingest(op)) {
      if (op.type === "create_transaction" || op.type === "create_plan")
        created++;
      if (op.type === "link_transaction" || op.type === "convert_transaction")
        linked++;
      if (op.type === "link_parcel")
        linkedPlans.add(op.entry.installment!.planKey);
    } else continue;
    if (
      op.type === "update" ||
      op.type === "replace_id" ||
      op.type === "add_parcel"
    ) {
      if (op.entry.installment) updatedPlans.add(op.entry.installment.planKey);
      else updated++;
    }
  }
  const conflicts = new Set(
    records
      .filter(
        (r) =>
          r.pluggy_account_id === pluggy_account_id && r.state === "conflict",
      )
      .map((r) =>
        r.plan_key == null
          ? "single:" + String(r.id)
          : "plan:" + String(r.plan_key),
      ),
  ).size;
  return {
    created,
    linked: linked + linkedPlans.size,
    updated: updated + updatedPlans.size,
    removed,
    conflicts,
  };
}
