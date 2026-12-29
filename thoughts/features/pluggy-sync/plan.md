# Pluggy card sync — Implementation Plan

**Goal:** A **Sincronizar** button on `/cards` saves the Nubank card's transactions and installment plans from Pluggy, labelled as unverified, with possible duplicates held for one conflict modal.

**Architecture:** A server action fetches from Pluggy, and pure functions turn the response and the app's current entries into a list of operations. One Postgres function applies that list in a single transaction, so a failed sync saves nothing. The preview and the real sync share everything except that last call. Rejected: sending Pluggy data through the importer, which has no stable bank IDs and cannot update or remove what it saved.

**Tech Stack:** Postgres/Supabase SQL, TypeScript, Next.js server actions, Zod, Vitest, Playwright. No new dependencies.

**Spec:** `thoughts/features/pluggy-sync/design.md` (approved 2026-12-23).

**Status:** approved in chat on 2026-12-29, with option A for `card-refunds`, `dry-run-place` and `delete-plan`. Pluggy's automatic refresh was confirmed the same day (last update 2026-12-29 15:03 UTC, next one a day later), so step 1 of Task 9 is done.

**Not in this plan:** the checking account. It needs a bank statement comparison first and then gets its own short plan. Mercado Pago, a scheduler, webhooks and encryption are also out.

## Decisions for you

### Refunds on the card

A refund arrives from Pluggy as a credit on the card. The importer saves these as an entry of kind `income` on the card, but the app's bill total only adds expenses, so a bill with a refund shows more than the real one. This affects refunds you already imported too.

```decision id=card-refunds
label: Card refunds
question: How should refunds count in the bill total?
quote: the app's bill total only adds expenses
context: Changing the total also corrects older bills that contain an imported refund, so their numbers will move.
- A: Save the refund and subtract it from the bill total | Matches the real bill; past bills with refunds change [pick]
- B: Save the refund but leave bill totals as they are | No past number moves; bills with refunds stay too high
- C: Do not save refunds, only report how many were skipped | You enter them by hand
```

### Where the dry run happens

The design asks for a counts-only dry run before the first real write. It needs both the Pluggy credentials and the app's real data, and only the deployed web app has both. So the first press on a new connection shows a preview and saves nothing. Real syncs start after you press **Ativar sincronização**. The preview shows created, linked and unclear counts, plus the bank total and app total for each bill.

```decision id=dry-run-place
label: Dry run location
question: Where should the dry run happen?
quote: the first press on a new connection shows a preview and saves nothing
context: This moves the button before the dry run in the design's order of work. The approval still comes before the first write.
- A: In the app, as a preview before activation | Same code as the real sync; needs the feature deployed first [pick]
- B: A local script run from your computer | Can run before deploying, but needs database access from your machine
```

### Deleting a synced installment plan

The app can delete a single entry but not an installment purchase. Sync will now create plans without asking, so a wrong one could not be removed.

```decision id=delete-plan
label: Delete a plan
question: Should synced installment plans get an Excluir action?
quote: a wrong one could not be removed
context: A deleted plan stays deleted on later syncs, like any other entry.
- A: Yes, for plans that sync created | Small addition; plans you typed or imported are unaffected [pick]
- B: No, leave deletion out | A wrong plan needs a manual database fix
```

### Going live

Nothing reaches production until you say so at each step in Task 9: opening the PR, applying the database migration, merging, adding the Pluggy credentials in Vercel, and activating after the preview.

```assumption id=payment-text
label: Bill payment text
statement: Pluggy describes a bill payment on this card as "Pagamento recebido", like the OFX does.
quote: activating after the preview
context: Checked on 2026-12-29 against the real card since July: all 19 payments read exactly "Pagamento recebido", and the other 7 credits have refund wording.
```

```assumption id=vercel-time
label: Time limit
statement: The Vercel project allows a server action to run for up to 5 minutes.
quote: adding the Pluggy credentials in Vercel
context: Nothing in the repo sets or records the limit. AI categorisation stops after 60 seconds either way, and what is left is saved uncategorised.
```

## Who does what

| Task | Model | Reason |
| --- | --- | --- |
| 1 Database | GPT-6.3 Astra via Codex, high | Complex SQL on a decided design |
| 2 Pluggy client and transformation | GPT-6.3 Astra via Codex, high | Many edge cases, pure functions |
| 3 Reconciliation | GPT-6.3 Astra via Codex, high | Hardest logic in the feature |
| 4 Shared categorisation module | Sonnet 5.5 | Moves existing code without changing behaviour |
| 5 Sync actions and repository functions | GPT-6.3 Astra via Codex, high | Connects tasks 1–4 |
| 6 Screens: button, labels, conflict modal | Opus 5.5, high | Interface and copy |
| 7 OFX check | GPT-6.3 Astra via Codex, high | Matching logic; its small screen follows Task 6's patterns |
| 8 End-to-end test and docs | Sonnet 5.5, then Astra via `codex-computer-use` | Scripted test, then visual check |
| Review after tasks 1, 3 and 5 | Fable 5.2 | Main review where mistakes would corrupt data |
| Final review of the whole change | Fable 5.2 plus Astra via `codex-review` | Independent second check |

GPT-6.1 Sol at high effort replaces Astra if the weekly Codex limit runs low. Tasks 1, 2 and 4 can run at the same time in separate worktrees. The rest run in order: 3, 5, 6, 7, 8.

## Global Constraints

- TDD: each task's **Behavior** bullets are its test list — write failing tests from them first, then implement. Commit per task.
- Start from the current `origin/main`. Do not touch the main checkout. Do not push or open a PR without the user's request.
- Never read or print `.env.pluggy`. Tests use made-up data only: no real descriptions, amounts, account numbers or IDs in fixtures, logs or commits.
- Nothing logs a Pluggy response body, description, amount, item ID or credential. Errors carry the endpoint path, HTTP status and Pluggy error code only.
- `PLUGGY_CLIENT_ID` and `PLUGGY_CLIENT_SECRET` are read on the server only. No service-role key on Vercel.
- Sync is available to one household: the one whose ID equals `PLUGGY_HOUSEHOLD_ID`. For any other household, or when a variable is missing, the panel is not rendered and every Pluggy action refuses.
- Sync never changes category, subcategory, description or responsibility after an entry exists.
- Migrations are re-runnable, following the guarded style of `202610070000_card_bill_closing_and_payments.sql`. Security-definer functions set `search_path = public, pg_temp`, use the membership gate from migration 0019, and are revoked from `public` and `anon`.
- Money is integer cents. Dates use São Paulo time through `packages/domain/src/calendar.ts`. Pluggy's times are UTC, so an evening purchase carries the next day's UTC date. A time of exactly midnight UTC is a plain date and stays as it is.
- User-facing copy is pt-BR, exactly as written here.
- Each task is done when its Verify commands and `pnpm typecheck` pass.

## File Structure

| File | Responsibility | Task |
| --- | --- | --- |
| `supabase/migrations/202612230000_pluggy_sync.sql` | Tables, bill month column and trigger, sync functions | 1 |
| `packages/db/test/pluggy-sync-functional.sql`, `scripts/verify-pluggy-sync-migration.sh` | SQL assertions, run in CI | 1 |
| `packages/db/src/types.ts` | Types for the new tables, column and functions | 1 |
| `apps/web/lib/pluggy/client.ts` | Read-only Pluggy HTTP client | 2 |
| `apps/web/lib/pluggy/transform.ts` | Pluggy data to bank entries | 2 |
| `apps/web/lib/pluggy/reconcile.ts` | Bank entries and app state to operations | 3 |
| `apps/web/lib/import-categorization.ts` | Memory and AI suggestions, extracted from the import actions | 4 |
| `packages/db/src/pluggy.ts` | Repository functions for sync | 5 |
| `packages/config/src/index.ts` | Pluggy variables, all optional | 5 |
| `apps/web/lib/pluggy/sync.ts` | Fetch, transform, reconcile, categorise, apply | 5 |
| `apps/web/app/(app)/cards/pluggy-actions.ts` | Server actions | 5, 7 |
| `apps/web/app/(app)/cards/pluggy-panel.tsx`, `pluggy-conflicts-dialog.tsx` | Sync panel and conflict modal | 6 |
| `apps/web/app/(app)/transactions/transactions-table.tsx`, `actions.ts` | Labels, confirm and delete | 6 |
| `apps/web/lib/pluggy/ofx-check.ts`, `apps/web/app/(app)/cards/ofx-check-form.tsx` | OFX check | 7 |
| `apps/web/e2e/pluggy-sync.spec.ts` | Local end-to-end test against a fake Pluggy server | 8 |
| `deploy/vercel.md`, `thoughts/tech-debt.md`, `thoughts/features/pluggy-sync/progress.md` | Docs | 8 |

---

### Task 1: Database

**Files:**

- Create: `supabase/migrations/202612230000_pluggy_sync.sql`, `packages/db/test/pluggy-sync-functional.sql`, `scripts/verify-pluggy-sync-migration.sh`
- Modify: `packages/db/src/types.ts`, root `package.json` (`test:pluggy-migration`), `.github/workflows/ci.yml` (step after `test:card-bill-migration`)

**Interfaces — Produces:**

Tables. Members of the household can select. There are no insert, update or delete grants; all writes go through the functions below.

- `pluggy_connections`: `id`, `household_id`, `owner_user_id`, `item_id text unique`, `bank_name text`, `bank_updated_at timestamptz`, `consent_expires_at timestamptz`, `activated_at timestamptz`, `last_synced_at timestamptz`, `last_error text`, `sync_run_id uuid`, `sync_started_at timestamptz`, `created_at`, `updated_at`.
- `pluggy_accounts`: `id`, `household_id`, `connection_id`, `pluggy_account_id text unique`, `credit_card_id uuid null unique`, `account_id uuid null unique`, `start_bill_month text`. Exactly one of `credit_card_id` and `account_id` is set.
- `pluggy_records`, one per Pluggy transaction:
  - Bank facts: `pluggy_transaction_id text unique`, `pluggy_bill_id text`, `status text ('PENDING','POSTED')`, `kind ('expense','income')`, `amount_cents bigint > 0`, `occurred_on date`, `bill_month text`, `installment_number int`, `installment_count int`, `purchased_on date null` (installments only), `last_seen_at`, `missing_since`.
  - Grouping: `plan_key text null`, `description_key text` (hashes, see Task 2).
  - Link: `state text ('linked','conflict','dismissed')`, `transaction_id uuid null`, `installment_id uuid null`, each a single-column foreign key with `on delete set null`. Never both.
  - What sync last wrote: `applied_amount_cents`, `applied_occurred_on`, `applied_fingerprint text`.
  - Trust: `verified_at`, `verified_by text ('user','ofx','link')`.
  - `held_description text`: set only while `state = 'conflict'`, enforced by a check.
- `transactions.bank_invoice_month text null`, same format check as `invoice_month`.

Functions:

```sql
pluggy_connect(target_household_id uuid, target_item_id text, target_bank_name text,
  target_pluggy_account_id text, target_credit_card_id uuid, target_start_bill_month text) returns uuid
pluggy_begin_sync(target_connection_id uuid) returns uuid          -- run ID, or null when busy
pluggy_apply_sync(target_connection_id uuid, target_run_id uuid, payload jsonb) returns jsonb
pluggy_fail_sync(target_connection_id uuid, target_run_id uuid, error_code text) returns void
pluggy_verify_records(target_household_id uuid, record_ids uuid[], source text) returns integer
pluggy_delete_plan(target_household_id uuid, target_group_id uuid) returns void
```

`payload` is `{ complete: boolean, bankUpdatedAt, consentExpiresAt, operations: Operation[] }`, with `Operation` exactly as defined in Task 3. The result is `{ created, linked, updated, removed, conflicts }`.

**Behavior:**

Bill month trigger:

- When `bank_invoice_month` is set on a card entry, `invoice_month` equals it, even if that bill is closed.
- Changing only `bank_invoice_month` updates `invoice_month`. The trigger's column list includes the new column.
- Moving an entry to another card, or to an account, clears `bank_invoice_month` and the existing rule applies again.
- Changing only the date keeps the bank's bill month.
- Entries without `bank_invoice_month` behave exactly as before, and `test:card-bill-migration` still passes.

Concurrency:

- `pluggy_begin_sync` returns null while another run is active. A run older than 10 minutes counts as abandoned and is replaced.
- `pluggy_apply_sync` and `pluggy_fail_sync` refuse a run ID that is not the current one, so an abandoned run cannot write late.
- A successful apply clears the run and the last error. It sets `activated_at` if empty, and sets `last_synced_at` only when `complete` is true.

Applying operations:

- Any invalid operation rolls back the whole payload.
- A card, category, transaction or installment from another household is refused, as is a caller who is not a member.
- An operation on a `pluggy_transaction_id` that is already linked or dismissed is a no-op, so replaying a payload changes nothing and reports zero created. A record in `conflict` accepts create, link, convert and dismiss, which resolve it and clear `held_description`. A record's plan key, parcel number, count and purchase date never change after it is stored, even if the bank drops or changes its installment data.
- Creating, linking and updating write the bank's bill month: to `bank_invoice_month` for a transaction, to `due_month` for a parcel.
- Linking keeps the entry's own date. It sets `applied_occurred_on` to null, so sync never overwrites that date, and sets `verified_by` to `link`.
- `convert_transaction` creates the plan with the typed entry's category, description and responsibility, then deletes that entry, in the same transaction.
- Linking fails if the entry is already linked to another record.
- An amount is written only when the entry still holds `applied_amount_cents`. A date is written only when it still holds `applied_occurred_on`. An edit made while the sync was running therefore survives.
- Removing requires `complete`, an unverified record, and an entry whose fingerprint still equals `applied_fingerprint`. Otherwise the entry stays and `missing_since` is set.
- The fingerprint covers amount, date, description, category, subcategory and responsibility. Editing any of them protects the entry from removal.
- Removing the last parcel of a plan removes its installment group.
- New entries get `created_by_user_id = auth.uid()` and household responsibility.

Trust and deletion:

- Deleting a linked entry leaves its record `linked` with no entry. Readers treat that as deleted by the user.
- `pluggy_verify_records` accepts only `user` and `ofx`, and does not replace an earlier verification.
- `pluggy_delete_plan` refuses a plan that sync did not create, and marks its records `dismissed`.
- Deleting a card that has a Pluggy account is refused by the foreign key.

**Verify:** `pnpm test:pluggy-migration && pnpm test:migrations && pnpm test:card-bill-migration && pnpm typecheck` pass. The functional SQL covers a non-member and another household for every function.

---

### Task 2: Pluggy client and transformation

**Files:**

- Create: `apps/web/lib/pluggy/client.ts`, `client.test.ts`, `transform.ts`, `transform.test.ts`

**Interfaces — Produces:**

```ts
type PluggyClient = {
  item(itemId: string): Promise<PluggyItem>;
  accounts(itemId: string): Promise<PluggyAccount[]>;
  bills(accountId: string): Promise<PluggyBill[]>;
  transactions(accountId: string, dateFrom: string): Promise<PluggyTransaction[]>;
};
function createPluggyClient(config: { clientId: string; clientSecret: string; baseUrl?: string }): Promise<PluggyClient>;

type BankEntry = {
  pluggyTransactionId: string;
  pluggyBillId: string | null;
  status: "PENDING" | "POSTED";
  kind: "expense" | "income";
  amountCents: number;
  occurredOn: string;
  billMonth: string;
  description: string;            // without the parcel number
  descriptionKey: string;
  installment: { number: number; count: number; purchasedOn: string; planKey: string } | null;
};
type TransformResult = {
  entries: BankEntry[];
  skipped: { payments: number; beforeStart: number; withoutBill: number; invalid: number };
};
function transformCardTransactions(input: {
  transactions: PluggyTransaction[]; bills: PluggyBill[]; creditCardId: string; startBillMonth: string;
}): TransformResult;
function openBillMonth(transactions: PluggyTransaction[]): string | null;
```

The `Pluggy*` types are inferred from Zod schemas that contain only the fields used here. Port request handling and cursor paging from `scripts/pluggy-probe.mjs`, which already works against the real API.

**Behavior:**

Client:

- Redirects are refused, each request times out after 30 seconds, and a repeated or missing cursor is an error.
- A failure on any page rejects the whole call. Partial results are never returned.
- Errors contain only the path, status and Pluggy code.

Transformation:

- `DEBIT` on a card is an expense and `CREDIT` is income. The amount is the absolute value.
- A credit is never an installment, even when Pluggy sends installment data for it. The refund of a parcel is saved as a single credit.
- A foreign purchase uses `amountInAccountCurrency`. If that is missing, the row counts as `invalid`.
- A `CREDIT` described exactly as "Pagamento recebido", ignoring case, counts in `skipped.payments`.
- `billMonth` is the due month minus one. The due date comes from the bill named by `billId`, otherwise from `billForecastDate`. December to January crosses the year correctly.
- With neither source, the row counts as `withoutBill`. It is never guessed from the purchase date.
- Rows with `billMonth` before `startBillMonth` count as `beforeStart`.
- `openBillMonth` is the earliest forecast month among pending rows, minus one.
- The parcel suffix is removed from the description in both forms the OFX adapter recognises: `- Parcela 3/10`, and `- 3/10` for "Pix no Crédito".
- `purchasedOn` is the metadata's purchase date. If missing, it is the transaction date.
- `planKey` hashes card, normalised description, purchase date, count and an occurrence number. If a parcel number appears twice, the second set gets occurrence 2. Copies are ranked by amount, highest first, then by ID, so purchases with different prices keep their own parcels. The result does not depend on input order.
- `descriptionKey` hashes the normalised description. Both use `normalizeDescription` and `sha256Hex` from `packages/importers`.
- An installment of 1/1, or one with an invalid number, is treated as a normal purchase.

**Verify:** `pnpm --filter @family-finance/web test lib/pluggy` passes, including paging against a local fake server.

---

### Task 3: Reconciliation

**Files:**

- Create: `apps/web/lib/pluggy/reconcile.ts`, `reconcile.test.ts`

**Interfaces:**

- Consumes: `BankEntry` from Task 2.
- Produces:

```ts
type StoredRecord = {
  id: string; pluggyTransactionId: string; state: "linked" | "conflict" | "dismissed";
  transactionId: string | null; installmentId: string | null;
  kind: "expense" | "income"; status: "PENDING" | "POSTED"; pluggyBillId: string | null;
  amountCents: number; occurredOn: string; billMonth: string;
  descriptionKey: string; planKey: string | null; installmentNumber: number | null;
  verified: boolean; missing: boolean;
};
type AppEntry = {
  id: string; kind: "expense" | "income"; amountCents: number; occurredOn: string;
  description: string; linked: boolean;
};
type AppPlan = {
  groupId: string; description: string; purchasedOn: string; installmentCount: number;
  totalAmountCents: number; linked: boolean;
  parcels: { id: string; number: number; amountCents: number; dueMonth: string; linked: boolean }[];
};
type Category = { categoryId: string | null; subcategoryId: string | null };

type Operation =
  | { type: "create_transaction"; entry: BankEntry; category: Category }
  | { type: "create_plan"; entries: BankEntry[]; totalAmountCents: number; category: Category }
  | { type: "add_parcel"; groupId: string; entry: BankEntry }
  | { type: "link_transaction"; entry: BankEntry; transactionId: string }
  | { type: "link_parcel"; entry: BankEntry; installmentId: string }
  | { type: "convert_transaction"; entries: BankEntry[]; totalAmountCents: number; transactionId: string }
  | { type: "hold"; entries: BankEntry[] }
  | { type: "dismiss"; pluggyTransactionIds: string[] }
  | { type: "replace_id"; recordId: string; entry: BankEntry }
  | { type: "update"; recordId: string; entry: BankEntry }
  | { type: "missing"; recordId: string };

function reconcile(input: {
  entries: BankEntry[]; records: StoredRecord[]; appEntries: AppEntry[]; appPlans: AppPlan[];
  windowStart: string;
}): Operation[];
function findCandidates(held: BankEntry[], appEntries: AppEntry[], appPlans: AppPlan[]): Candidate[];
type Candidate =
  | { type: "transaction"; id: string } | { type: "plan"; id: string } | { type: "convert"; id: string };
```

`create_*` operations leave `reconcile` with an empty category; Task 5 fills it in.

**Behavior:**

Known records:

- An entry with a known ID and no changed bank fact produces no operation.
- A changed amount, date, bill, status or bill month produces one `update`. A returning entry also clears its missing mark.
- A dismissed record, or a linked one whose entry was deleted, never produces a create, link or update.
- A record in conflict stays in conflict and is not created by a later sync.

New single purchases:

- Clear match: same kind, exact amount, at most 5 days apart, one unlinked candidate, and no other new bank entry competing for it. It is linked.
- Several candidates, or two bank entries competing for one candidate: every bank entry involved is held.
- Amount within 10 cents but not equal, at most 5 days apart: held.
- Six days apart, or no candidate: created.

New plans:

- All entries sharing a `planKey` are handled together, as one operation or one conflict.
- Clear match: one unlinked app plan with the same count and the same parcel amounts, and either purchase dates at most 5 days apart, or the same normalised description and purchase dates at most 31 days apart. A yearly renewal is therefore never linked to last year's plan automatically. Each parcel links by its number.
- Same count, amounts within 10 cents, but not a clear match: held as one conflict.
- A normal purchase in the app whose amount equals the plan total, at most 5 days apart, is always held with a `convert` candidate. It is never converted automatically.
- No match: `create_plan` stores only the parcels received. The group total is their sum plus one average parcel for each missing earlier number, so an older purchase does not change past bills.
- A new parcel for a plan already synced or linked becomes `link_parcel` if that number exists, otherwise `add_parcel`.

Vanished records:

- Only records dated on or after `windowStart` can be considered vanished.
- One new entry with the same amount, `descriptionKey` and parcel number, at most 5 days apart, becomes `replace_id`. The new ID inherits the link, conflict, dismissal and verification. If the old record was already missing before this sync, the new entry is held instead, because it may be a separate purchase.
- Several possible replacements: none is chosen, and the old record becomes `missing`.
- Replacements are matched before duplicates, so a recreated ID never creates a second entry.

Whole result:

- Applying the result and running again with the same input gives an empty list.
- Input order does not change the result.

**Verify:** `pnpm --filter @family-finance/web test lib/pluggy/reconcile` passes, including a test that applies operations to an in-memory state and reconciles again.

---

### Task 4: Shared categorisation module

**Files:**

- Create: `apps/web/lib/import-categorization.ts`, `import-categorization.test.ts`
- Modify: `apps/web/app/(app)/imports/actions.ts` (`suggestImportCategories` calls the new module)

**Interfaces — Produces:**

```ts
function suggestCategories(input: {
  client: AppSupabaseClient; householdId: string; actorUserId: string; budgetKey: string;
  rows: { key: string; description: string; amountCents: number; occurredOn: string }[];
  deadlineMs: number;
}): Promise<Map<string, { categoryId: string; subcategoryId: string | null }>>;
```

Move the catalogue, memory, `planCategorizationBatch`, chunking, request and response validation code. Keep `requestImportSuggestions` where it is.

**Behavior:**

- The import review behaves as before, and its existing tests pass without edits.
- Merchant memory is applied first. Only rows it does not recognise go to the AI, at most 25 per request and 2 requests at a time.
- After `deadlineMs`, no new request starts, running ones are cancelled, and the suggestions so far are returned.
- An AI failure, a saturated service or an invalid response leaves those rows out of the map and does not throw.
- A category that is inactive or not in the household's catalogue is left out.

**Verify:** `pnpm --filter @family-finance/web test && pnpm typecheck` pass.

---

### Task 5: Sync actions and repository functions

**Files:**

- Create: `packages/db/src/pluggy.ts`, `pluggy.test.ts`, `apps/web/lib/pluggy/sync.ts`, `sync.test.ts`, `apps/web/app/(app)/cards/pluggy-actions.ts`, `apps/web/integration/pluggy-actions.test.ts`
- Modify: `packages/db/src/index.ts`, `packages/db/src/repositories.ts` (bill totals, sync information on list items), `packages/config/src/index.ts`, `apps/web/integration/fake-supabase.ts`, `apps/web/app/(app)/cards/page.tsx` (`maxDuration = 300` only)

**Interfaces:**

- Consumes: everything Tasks 1–4 produce.
- Produces:

```ts
type SyncSummary = {
  created: number; linked: number; updated: number; removed: number; conflicts: number;
  skippedPayments: number; refunds: number; withoutBill: number; invalid: number;
};
type SyncPreview = SyncSummary & { bills: { month: string; bankCents: number; appCents: number }[] };
type ConflictItem = {
  key: string; description: string; amountCents: number; occurredOn: string;
  installmentCount: number | null;
  candidates: (Candidate & { description: string; amountCents: number; occurredOn: string })[];
};
type SyncInfo = {
  verified: boolean; missing: boolean; bankAmountCents: number | null; bankOccurredOn: string | null;
  recordIds: string[]; createdBySync: boolean;
};

connectPluggyAction(prev, formData): Promise<ActionState>           // itemId, creditCardId
previewPluggySyncAction(connectionId): Promise<Result<SyncPreview>>
runPluggySyncAction(connectionId): Promise<Result<SyncSummary>>
resolvePluggyConflictsAction(connectionId, decisions: { key: string;
  action: "link" | "keep" | "delete"; candidate?: Candidate }[]): Promise<Result<{ resolved: number }>>
confirmSyncedEntryAction(recordIds: string[]): Promise<ActionState>
deleteSyncedPlanAction(groupId: string): Promise<ActionState>
```

Transaction and installment purchase list items gain `sync: SyncInfo | null`. `ConflictItem.key` is the `planKey` for a plan, otherwise the Pluggy transaction ID.

**Behavior:**

Connecting:

- The item must have exactly one credit account. Otherwise nothing is saved and the user sees: "Essa conexão precisa ter exatamente um cartão de crédito."
- `start_bill_month` is the open bill's month at that moment. Without a pending row, it is the card's current month.
- An invalid item ID shows "Conexão não encontrada na Pluggy. Confira o ID."

Syncing:

- Transactions are requested from the first day of the month two months before the later of `start_bill_month` and the previous calendar month. That date is `windowStart`. The request itself starts five days earlier, so an entry on the first day never looks deleted.
- The preview takes no lock, writes nothing and does not call the AI.
- A real sync runs in this order: lock, fetch, transform, reconcile, categorise, apply. AI time is capped at 60 seconds in total, with the run ID as `budgetKey`.
- A second press while one is running returns "Já existe uma sincronização em andamento."
- Any fetch failure calls `pluggy_fail_sync` and saves no entries.
- If Pluggy reports the item as in error or waiting for the user, nothing is synced and the user is asked to reconnect.
- `missing` operations are sent only when the item, bills and every transaction page were fetched successfully.

Conflicts:

- Candidates are calculated when the list is opened, so an entry deleted in the meantime is not offered.
- Resolving uses `pluggy_begin_sync` and `pluggy_apply_sync` with `complete: false`, without calling Pluggy.
- **Link** requires one of the current candidates. An outdated choice refuses the whole batch with "Os lançamentos mudaram. Revise os conflitos de novo."
- **Keep** creates the entry with a suggested category. **Delete** dismisses it for good.
- Linking counts as verified.

Reading:

- `bankAmountCents` is set only when the entry's amount differs from the bank's. `bankOccurredOn` is set only when the user edited the date of an entry sync created.
- A plan is verified when any of its parcels is.
- Bill totals subtract card income, in every place that uses `summarizeCardPressure`. A bill's total can be negative; closed with nothing paid, it counts as nothing due. The dashboard also subtracts card refunds from the month's expenses instead of adding them to income.
- Nothing is removed while Pluggy is still refreshing the bank (item status other than `UPDATED`).
- Every action refuses a household other than `PLUGGY_HOUSEHOLD_ID`.

**Verify:** `pnpm test && pnpm typecheck && pnpm lint` pass. Integration tests cover a full sync, the same sync again with no changes, a failed page and every conflict action.

---

### Task 6: Screens

**Files:**

- Create: `apps/web/app/(app)/cards/pluggy-panel.tsx`, `pluggy-conflicts-dialog.tsx`, `apps/web/integration/pluggy-panel.test.tsx`
- Modify: `apps/web/app/(app)/cards/page.tsx`, `apps/web/app/(app)/transactions/transactions-table.tsx`, `transactions/actions.ts`, `apps/web/components/ui/ui.css`

**Interfaces — Consumes:** the actions and types from Task 5. The modal follows `imports/confirm-blocked-dialog.tsx`.

**Behavior:**

Panel on `/cards`, one per connection:

- Not connected: a form with "ID da conexão Pluggy", a card selector and **Conectar**.
- Connected but not activated: **Ver prévia**. The preview shows the counts and, for each bill, "Banco" and "No app". **Ativar sincronização** appears only after a preview.
- Active: **Sincronizar**, "Última sincronização: …" and "Dados do banco de: …".
- After a sync: "3 criados · 2 vinculados · 1 atualizado". Zero counts are left out. With no change: "Tudo em dia."
- Conflicts waiting: "4 conflitos para resolver", which opens the modal. It also opens by itself after a sync that found conflicts.
- Item error, or consent ending within 7 days: "Reconecte o banco na Pluggy para continuar sincronizando." Existing entries stay visible.
- The button is disabled and shows "Sincronizando…" while running.

Conflict modal, titled "Conflitos da sincronização":

- Each row shows the bank entry beside its possible matches. A single candidate is preselected. With several, none is.
- Rows can be selected individually or all together. The actions are **Vincular**, **Manter os dois** and **Excluir do sync**.
- **Vincular** is disabled while a selected row has no chosen candidate.
- A `convert` candidate reads "Transformar em compra parcelada".
- Resolved rows disappear and the others stay. Closing the modal changes nothing.
- It works with the keyboard and at 375 px wide.

Entry labels, in the transactions list and in "Compras no cartão":

- "Sincronizado · não verificado", with a **Confirmar** action. Once verified: "Sincronizado".
- "Valor no banco: R$ 12,34" and "Data no banco: 12/01" when they differ.
- "Não aparece mais no banco" when missing.
- Entries that never came from sync look the same as today.
- Plans created by sync have **Excluir**, with the confirmation "Excluir esta compra e todas as parcelas? Ela não volta na próxima sincronização."

**Verify:** `pnpm --filter @family-finance/web test && pnpm --filter @family-finance/web build` pass. Check the panel, modal and labels at 375 px and desktop, in light and dark themes.

---

### Task 7: OFX check

**Files:**

- Create: `apps/web/lib/pluggy/ofx-check.ts`, `ofx-check.test.ts`, `apps/web/app/(app)/cards/ofx-check-form.tsx`
- Modify: `apps/web/app/(app)/cards/pluggy-actions.ts`, `pluggy-panel.tsx`

**Interfaces:**

- Consumes: `nubankOfxAdapter`, `pluggy_verify_records` through Task 5's repository function, `SyncInfo`.
- Produces: `checkOfx(rows, appBillEntries): { matched, onlyInBank, onlyInApp, differentAmount }` and `checkClosedBillAction(connectionId, billMonth, file)`.

**Behavior:**

- Only a bill that is closed in the app can be checked. Otherwise: "Só dá para conferir uma fatura fechada."
- The comparison covers every app entry in that bill, not only synced ones. Bill payments are ignored.
- Single purchases match by kind and exact amount, at most 5 days apart, one to one, nearest date first.
- Parcels match by number, count and amount. Their dates are ignored, because the bank's own dates differ by up to 37 days.
- After the exact matches, a pair within 10 cents and 5 days goes to `differentAmount` and is not verified.
- Matched synced entries become verified by `ofx`. Nothing is created, edited or deleted.
- The result lists "Só no banco", "Só no app" and "Valor diferente", with the date, description and amount of each.
- The file is processed in memory and never stored. An unreadable file changes nothing.

**Verify:** `pnpm --filter @family-finance/web test` passes, with generated OFX content.

---

### Task 8: End-to-end test and docs

**Files:**

- Create: `apps/web/e2e/pluggy-sync.spec.ts`, a fake Pluggy server beside it, `thoughts/features/pluggy-sync/progress.md`
- Modify: `apps/web/playwright.config.ts`, `scripts/e2e-local-stack.sh`, `deploy/vercel.md`, `thoughts/tech-debt.md`

`PLUGGY_BASE_URL` points the client at the fake server. It is accepted only for a `localhost` or `127.0.0.1` address, so credentials cannot be sent anywhere else.

**Behavior:**

- Connect, preview, check that nothing was saved, activate, and see created entries and future parcels in their months.
- Sync again and see "Tudo em dia."
- Resolve one conflict with each action, sync again, and see that none comes back.
- Delete a synced entry, sync again, and see that it stays deleted.
- Edit an amount, change it at the bank, sync, and see your value with the bank's beside it.
- A second household does not see the panel, and the row-level security check covers the three new tables.
- `deploy/vercel.md` lists `PLUGGY_CLIENT_ID`, `PLUGGY_CLIENT_SECRET` and `PLUGGY_HOUSEHOLD_ID`, says they never go on the VPS, and does not list `PLUGGY_BASE_URL`.
- The tech-debt entry about bill months notes that synced entries no longer have the problem and imported ones still do.

**Verify:** `pnpm --filter @family-finance/web test:e2e:local` passes. Astra checks the screenshots through `codex-computer-use`.

---

### Task 9: Going live, one approval at a time

No model starts any of these steps without your word.

1. After 2026-12-24 14:58 UTC, run the read-only probe and compare Pluggy's last update time. This can happen before or during the other tasks. If the refresh did not happen, development stops until we have discussed it.
2. You ask for the PR. The final reviews are finished before then.
3. Before the merge, the migration is applied on the VPS with `deploy/migrate.sh`, following the existing runbook. A database backup comes first. It must come before the merge because the new web code reads the new tables, while the current code works with or without them.
4. You merge, add the three variables in Vercel and redeploy.
5. You connect the card and open the preview. We compare its bill totals with the Nubank app.
6. You press **Ativar sincronização**, which makes the first real write.
7. When the open bill closes, run the OFX check on it.

**Undoing it:** removing the Vercel variables stops sync at once and leaves every entry in place. Synced entries stay identifiable through `pluggy_records`, so they can be removed later if needed.
