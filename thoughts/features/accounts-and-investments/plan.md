# Checking accounts, investments and dashboard: implementation plan

**Goal:** The app imports the full history of the checking accounts and cards, keeps investment balances, and shows all of it on a new dashboard.

**Architecture:** This extends the card sync from PR 51. Pure functions still turn bank data and app data into a list of operations, and a Postgres function saves them. What changes is that each bank account syncs on its own, and a long import is saved in parts. Rejected: a separate import path for the history, because it would duplicate the matching rules.

**Tech Stack:** Postgres/Supabase SQL, TypeScript, Next.js server actions, Zod, Vitest, Playwright. No new dependencies.

**Spec:** [design.md](design.md), approved 2027-01-01.

**Status:** draft for review. No code written.

**Not in this plan:** a scheduler, permissions inside a household, investment returns, and other households.

## Decisions for you

### Recognizing the same person again

Banks send the CPF or CNPJ of the other side on most Pix. The app needs something lasting to know that two entries are the same person or business, because names are often missing. Those documents belong to other people, so how they are stored matters. The plan saves a scrambled code instead of the number.

```decision id=document-storage
label: Other people's CPF
question: How should the app remember the CPF or CNPJ on the other side of a payment?
quote: saves a scrambled code instead of the number
context: 149 different documents appear in the checking history. Either way, only your household can read them.
- A: As a scrambled code | The number never reaches the database or its backups; you add one more secret in Vercel, and it must never change [pick]
- B: As the plain number | No extra secret; the database then holds other people's CPFs
```

### Marking a card bill as paid

The bank's bill payment is saved as an internal movement. Today you mark a bill as paid with a button, which creates its own payment entry. The plan makes the button use the bank's payment when there is one, so the payment does not appear twice.

```decision id=bill-paid
label: Bill paid
question: What should happen to a bill when its payment arrives from the bank?
quote: makes the button use the bank's payment when there is one
context: A bill can only be marked as paid after it is closed in the app, and closing is also a button today.
- A: You still press the button, and it uses the bank's payment | Small change; nothing closes on its own [pick]
- B: The sync closes the bill and marks it as paid when the payment equals the bank's total | Less to press; a closed bill then depends on the bank's total being right
```

### Balances

Every checking account at the three banks reports a balance and a separate amount that the bank invests automatically. The plan shows the balance as the bank sends it and saves the other amount next to it.

```assumption id=balance-meaning
label: Account balance
statement: The balance from Pluggy is the amount your bank's app shows for the account, without the automatically invested part.
quote: shows the balance as the bank sends it
context: Not checked, because only you can see the bank's app. The accounts preview in Task 9 shows both amounts so you can compare before anything is saved.
```

### Going live

Nothing reaches production without your yes at each step of Task 9. The work starts on a new branch on top of PR 51, so it does not wait for the merge.

## Who does what

| Task                        | Model                                           | Reason                              |
| --------------------------- | ----------------------------------------------- | ----------------------------------- |
| 1 Database                  | GPT-6.3 Astra via Codex, high                   | Complex SQL on a decided design     |
| 2 Bank data and entry types | GPT-6.3 Astra via Codex, high                   | Many edge cases, pure functions     |
| 3 Matching                  | GPT-6.3 Astra via Codex, high                   | Hardest logic in this plan          |
| 4 Categories                | GPT-6.3 Astra via Codex, high                   | Includes the privacy rule for names |
| 5 Sync engine and actions   | GPT-6.3 Astra via Codex, high                   | Connects tasks 1 to 4               |
| 6 Screens                   | Opus 5.5, high                                  | Interface and copy                  |
| 7 Monthly numbers           | Sonnet 5.5                                      | Small, fully specified calculations |
| 8 End-to-end test and docs  | Sonnet 5.5, then Astra via `codex-computer-use` | Scripted test, then a visual check  |
| 9 Going live                | This session, with you                          | Every step needs your yes           |
| 10 Dashboard                | Opus 5.5, high; draft reviewed by Fable 5.2     | Taste work on real data             |
| Review after 1, 3 and 5     | Fable 5.2                                       | A mistake here would corrupt data   |
| Final review                | Fable 5.2 plus Astra via `codex-review`         | Independent second check            |

Order: 1, then 2, 4 and 7 in parallel, then 3, 5, 6, 8, 9, 10. GPT-6.1 Sol at high effort replaces Astra if the weekly Codex limit runs low.

## Global Constraints

- TDD: each task's **Behavior** bullets are its test list — write failing tests from them first, then implement. Commit per task.
- Branch `feat/accounts-and-investments`, created from the tip of PR 51's branch, in its own worktree. Do not touch the main checkout.
- Never read or print `.env.pluggy`. The repository is public: fixtures, logs, docs and commits contain made-up data only, with no real names, descriptions, amounts, documents or IDs.
- Nothing logs a Pluggy response body, description, amount, document, item ID or credential.
- `PLUGGY_*` variables are read on the server only. No service-role key on Vercel. Sync stays limited to the household in `PLUGGY_HOUSEHOLD_ID`.
- Entry identity is the Pluggy transaction ID. 128 real entries are exact repeats of another one, so date, amount and description never identify an entry.
- The sync never changes description or responsibility after an entry exists, and never changes a category or type you set. It may fill an empty category, and may mark an entry as an own transfer when its other side arrives later.
- One new migration, `supabase/migrations/202701010000_accounts_and_investments.sql`, re-runnable. `202612230000_pluggy_sync.sql` is already in production and is never edited. Security-definer functions set `search_path = public, pg_temp`, check household membership, and are revoked from `public` and `anon`.
- Money is integer cents. Dates use `packages/domain/src/calendar.ts`, and exactly midnight UTC is a plain date. Entries that are not in BRL are skipped and counted.
- User-facing copy is pt-BR.
- Each task is done when its Verify commands and `pnpm typecheck` pass.

## File Structure

| File                                                                                         | Responsibility                                     | Task |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------- | ---- |
| `supabase/migrations/202701010000_accounts_and_investments.sql`                              | Schema and functions                               | 1    |
| `packages/db/test/accounts-sync-functional.sql`, `scripts/verify-accounts-sync-migration.sh` | SQL assertions, run in CI                          | 1    |
| `packages/db/src/types.ts`, `packages/db/src/pluggy.ts`                                      | Types and repository functions                     | 1, 5 |
| `apps/web/lib/pluggy/client.ts`                                                              | Adds balances, payment data, identity, investments | 2    |
| `apps/web/lib/pluggy/checking.ts`                                                            | Bank data to checking entries                      | 2    |
| `apps/web/lib/pluggy/movement.ts`                                                            | The type of each checking entry                    | 2    |
| `apps/web/lib/pluggy/party.ts`                                                               | Other side of a payment: code, name, short name    | 2    |
| `apps/web/lib/pluggy/transform.ts`                                                           | BTG payment wording                                | 2    |
| `apps/web/lib/pluggy/reconcile-checking.ts`                                                  | Checking entries and app entries to operations     | 3    |
| `apps/web/lib/pluggy/history-categories.ts`, `apps/web/lib/import-categorization.ts`         | Categories from history, AI text, income           | 4    |
| `apps/web/lib/pluggy/sync.ts`, `sync-checking.ts`, `investments.ts`                          | Per-account sync, parts, balances                  | 5    |
| `apps/web/app/(app)/accounts/`, `cards/`, `transactions/`, `investments/`                    | Screens and actions                                | 5, 6 |
| `packages/db/src/monthly-overview.ts`                                                        | Monthly numbers for the dashboard                  | 7    |
| `apps/web/e2e/accounts-sync.spec.ts`, `fake-pluggy.ts`                                       | End-to-end test                                    | 8    |
| `apps/web/app/(app)/dashboard/`                                                              | New dashboard                                      | 10   |

---

### Task 1: Database

**Files:** the migration, its SQL test and script, a `test:accounts-migration` command in `package.json` and CI, `packages/db/src/types.ts`.

**Interfaces (Produces):**

- `pluggy_accounts` loses the one-per-connection rule and gains `activated_at`, `last_synced_at`, `last_error`, `sync_run_id`, `sync_started_at`, `history_done_at`. `start_bill_month` is required only for cards.
- `pluggy_records` gains:
  - `movement`: `expense`, `income`, `yield`, `savings`, `own_transfer`, `member` or `card_payment`; empty for cards
  - `party_key`
  - `held_reason`: `match`, `obligation`, `instrument`, `internal` or `type`
  - `type_set_by_user`, default false

  Its `kind` keeps meaning the direction of the money: `expense` out, `income` in. `bill_month` becomes optional for checking entries.

- `transactions` gains `internal_type` (`savings`, `own_transfer`, `member`, `card_payment`) and `direction` (`in`, `out`). Both are set together, only on `transfer` rows with an account.
- `pluggy_people(household_id, party_key, member_user_id, confirmed_by, confirmed_at)`. An empty `member_user_id` means "ruled out".
- `account_balances(account_id, on_date, balance_cents, invested_cents)`, `investments`, `investment_balances(investment_id, on_date, balance_cents)`, one row per day each.
- Functions. The first id of the first three changes from connection to `pluggy_accounts.id`:
  - `pluggy_begin_sync(target_sync_account_id)`
  - `pluggy_apply_sync(target_sync_account_id, target_run_id, payload)`
  - `pluggy_fail_sync(target_sync_account_id, target_run_id, message)`
  - `pluggy_add_account(target_connection_id, target_pluggy_account_id, target_credit_card_id, target_account_id, target_start_bill_month) returns uuid`
  - `pluggy_extend_card_history(target_sync_account_id, target_start_bill_month)`
  - `pluggy_confirm_person(target_household_id, target_party_key, target_member_user_id)`
  - `pluggy_set_type(target_transaction_id, target_type)`
  - `pluggy_save_balances(target_connection_id, payload)`

**Behavior:**

- Existing card connections keep their activation and last sync, copied to their account. The old columns on `pluggy_connections` stay, unused, so the deployed version can still load the cards page until the new one is live.
- The old sync functions are dropped, not overloaded. Between the migration and the deploy, a sync from the old version fails and saves nothing.
- Two accounts of one connection sync independently: a failure or a running sync on one does not block the other.
- `payload.final = false` saves that part and keeps the run open, renewing its time limit. Only the final part sets `last_synced_at`, `activated_at` and `history_done_at`.
- "Missing from the bank" operations are refused unless the part is final and complete.
- If a part fails, that part saves nothing and earlier parts stay.
- Creating a checking entry saves `expense` and `income` with that kind, `yield` as `income`, and the other four as `transfer` with type and direction.
- Linking an app entry moves it to the synced account and keeps its kind, category, description and responsibility. If the entry was already on another synced account, it is refused.
- Linking an obligation payment also takes the bank's amount and date and keeps `obligation_id` and `obligation_month`.
- Linking to a card moves an account entry to that card and clears its account.
- A `categorize` operation writes only when the category is empty. A `retype` operation writes only when `type_set_by_user` is false.
- `pluggy_confirm_person` with a member turns that person's linked income and expense entries into `member` movements and clears their category, except those with `type_set_by_user`. With no member it only records the answer.
- `pluggy_set_type` changes kind, type and direction together, sets `type_set_by_user`, and refuses a direction that contradicts the bank.
- `settle_card_bill` (decision `bill-paid`, option A): if exactly one synced `card_payment` on the chosen account has the same amount and date within 5 days, that row gains the card and bill month instead of a new row being created. Replaying the same request returns the same row.
- `pluggy_extend_card_history` only moves the start earlier and clears `history_done_at`.
- Saving balances twice on one day keeps the last values. An investment missing from the payload keeps its history and is marked inactive, only when the payload says it is complete.
- A member of another household can read none of the new tables and call none of the functions.
- Saving 1,000 made-up checking entries in parts of 200 takes under 2 seconds per part. The database limit is 8 seconds per call.

**Verify:** `pnpm test:migrations && pnpm test:accounts-migration && pnpm test:pluggy-migration && pnpm test:card-bill-migration`. All pass, including a second run of the migration on the same database.

---

### Task 2: Bank data and entry types

**Files:** `client.ts`, `checking.ts`, `movement.ts`, `party.ts`, `transform.ts` in `apps/web/lib/pluggy/`, each with its test file; `packages/config/src/index.ts`.

**Interfaces:**

- Produces:

```ts
type Movement =
  | "expense" | "income" | "yield" | "savings"
  | "own_transfer" | "member" | "card_payment";

type Party = { key: string | null; name: string | null; isPerson: boolean };

type CheckingEntry = {
  pluggyTransactionId: string;
  status: "PENDING" | "POSTED";
  kind: "expense" | "income"; // direction of the money
  amountCents: number;
  occurredOn: string;
  description: string;
  descriptionKey: string;
  operationType: string | null;
  party: Party;
};

type TypedEntry = CheckingEntry & { movement: Movement | null }; // null = unclear

partyKey(document: string, secret: string): string;
shortName(name: string): string; // "Maria S."
transformChecking(transactions, secret): { entries: CheckingEntry[]; skipped: { invalid: number } };
classify(input: {
  accounts: { pluggyAccountId: string; entries: CheckingEntry[] }[];
  cardPayments: { pluggyAccountId: string; amountCents: number; occurredOn: string }[];
  ownPartyKeys: Set<string>;
  memberPartyKeys: Set<string>;
}): Map<string, TypedEntry>;
memberCandidates(entries: CheckingEntry[], memberName: string): { partyKey: string; shortName: string; count: number }[];
```

- `PluggyClient` gains `identity(itemId)` and `investments(itemId)`. Accounts gain `balance` and the automatically invested amount.
- New server variable `PLUGGY_PARTY_SECRET` (decision `document-storage`, option A). Without it, checking accounts do not sync and cards still do.

**Behavior:**

- The party is the receiver on money out and the payer on money in. The key is an HMAC of the digits of the document. The document itself is in no returned value and no error.
- Type rules run in the design's order, and the first that applies wins.
- `card_payment`: money out that matches one card payment of the same amount within 3 days. Each card payment is used once. Two equal candidates make the entry unclear.
- Savings, yield and cashback use description words and direction first, then the operation type:
  - yield, interest, cashback and dividend words on money in are `yield`, even when the operation type says redemption
  - redemption words on money in, and saving or investing words on money out, are `savings`
  - with no such words, the operation types for redemption, investment and reserved balance are `savings`
  - yield words on money out are unclear
- `own_transfer`: the party is the owner, or exactly one opposite entry of the same amount exists in another own account within 3 days and neither side names another person or business. Several equal candidates are unclear.
- `member`: only when the party was confirmed. A matching name alone never decides.
- Everything else is `expense` or `income` by direction. A bank fee is an expense.
- Name candidates compare the first name without accents or case, and need a document. People already confirmed or ruled out are not suggested again.
- `shortName` gives the first name and the first letter of the last one. A single name stays as it is.
- Card payments are recognized as "Pagamento recebido" or exactly "Pagamento", in any case, and only on credits. BTG uses the second form, and today it would be saved as a refund.
- All accounts are typed together, so the result does not depend on import order.

**Verify:** `pnpm --filter @family-finance/web test -- lib/pluggy`. All pass.

---

### Task 3: Matching

**Files:** `apps/web/lib/pluggy/reconcile-checking.ts` and its test. Reuse helpers from `reconcile.ts`; card behavior does not change.

**Interfaces:**

- Consumes: `TypedEntry` from Task 2 and the operations from Task 1.
- Produces:

```ts
type HeldReason = "match" | "obligation" | "instrument" | "internal" | "type";

type CheckingOperation =
  | { type: "create_checking"; entry: TypedEntry; category: Category }
  | { type: "link_checking"; entry: TypedEntry; transactionId: string }
  | { type: "hold_checking"; entry: TypedEntry; reason: HeldReason }
  | { type: "retype"; recordId: string; movement: Movement }
  | { type: "categorize"; recordId: string; category: Category }
  | { type: "update" | "replace_id"; recordId: string; entry: TypedEntry }
  | { type: "missing"; recordId: string };

reconcileChecking(input): CheckingOperation[];
findCheckingCandidates(entry, state): CheckingCandidate[]; // also used by the conflict dialog
```

**Behavior:**

- Candidates are unlinked entries on "Conta da casa" or on the account being synced. Entries on other synced accounts are never candidates.
- One candidate with the same direction and amount within 5 days, wanted by no other bank entry, is linked.
- Several candidates, one candidate wanted by several bank entries, or an amount that differs by up to 10 cents are held as `match`, like the cards.
- An obligation payment is never linked automatically, even with the same amount and date. It is held as `obligation` when a bank entry in the same month fits better than any other: same recipient as an earlier confirmed payment, or else the closest amount within 20%. With no such entry, nothing is held.
- Once a payment of an obligation is confirmed, a new entry to the same recipient in a month where that active obligation is unpaid is held as `obligation`. Confirming creates the payment.
- A confirmed obligation link takes the bank's amount and date.
- An account entry that matches only a card purchase, with the same amount within 5 days, is held as `instrument`. Neither entry changes until you answer.
- An app expense or income that matches a bank entry typed as internal is held as `internal`. It is not linked automatically, because one of the two is wrong.
- An existing bill payment in the app that matches a `card_payment` is linked and keeps its bill.
- An unclear type is held as `type` and counts nowhere until you answer.
- Running twice with the same data gives no operations.
- Dismissed entries stay dismissed. Updates, changed IDs and removals follow the card rules.

**Verify:** `pnpm --filter @family-finance/web test -- lib/pluggy`. All pass, and the existing `reconcile` tests are unchanged.

---

### Task 4: Categories

**Files:** `history-categories.ts` in `apps/web/lib/pluggy/`, `apps/web/lib/import-categorization.ts`, `packages/categorization/src/batch.ts`, and tests.

**Interfaces:**

- Produces:

```ts
historyCategories(linked: { descriptionKey: string; partyKey: string | null; kind: Kind; category: Category }[]): (entry) => Category | null;
aiDescription(entry: { description: string; party: Party; isTransfer: boolean }): string | null;
suggestCategories(client, householdId, kind: "expense" | "income", descriptions: string[]): Promise<...>; // kind is new
```

**Behavior:**

- Order: merchant memory, history, AI, review. Nothing in this task writes to merchant memory.
- History first compares the description, then the party. A category is used only when every linked entry of the same kind agrees. Entries without a category are ignored in that check.
- Income only receives income categories, and expenses only expense categories.
- `yield` entries always go to "Rendimentos" and never to the AI.
- Internal movements never receive a category.
- `aiDescription` for a business returns the description without documents and without numbers of 5 or more digits.
- For a person, the full name is replaced by the short name. If the name cannot be located in the text with certainty, it returns `null` and the entry goes to review.
- A Pix or transfer without a document counts as a person. So does a card purchase made with "Pix no Crédito".
- No test input with a full name, CPF or account number produces an AI request that contains them.
- The existing import flow sends the same requests as before, because its kind stays `expense`.

**Verify:** `pnpm --filter @family-finance/web test && pnpm --filter @family-finance/categorization test`. All pass.

---

### Task 5: Sync engine and actions

**Files:** `sync.ts`, `sync-checking.ts`, `investments.ts` in `apps/web/lib/pluggy/`; `packages/db/src/pluggy.ts`; `apps/web/app/(app)/accounts/sync-actions.ts`; `cards/pluggy-actions.ts`; tests.

**Interfaces:**

- Consumes: tasks 1 to 4.
- Produces server actions, all returning the existing `Result<T>`:
  - `previewAccountAction(syncAccountId)`: created, linked, held, skipped, a count per type, both balance amounts, and member candidates
  - `syncAllAction()`: one result per account
  - `activateAccountAction(syncAccountId)`
  - `confirmPersonAction(partyKey, isMember)`
  - `setEntryTypeAction(transactionId, type)`
  - `categorizeGroupAction(transactionIds, categoryId, subcategoryId)`
  - `resolvePluggyConflictsAction` also accepts the new reasons

**Behavior:**

- The first import of an account reads everything the bank returns. After `history_done_at` is set, it reads from two months before the previous month, like the cards.
- Every sync reads all of the household's checking accounts and card payments to decide types, and writes to one account at a time.
- Operations are saved in parts of 200. If a part fails, the error says how many entries were saved, and the next run continues without duplicates.
- The preview writes nothing, asks the AI nothing and creates no category.
- `syncAllAction` skips accounts that were never activated. One failing account does not stop the others.
- "Rendimentos" is created as an income category on the first real import that needs it, if the household does not have it.
- The AI keeps its 60 second limit. What it did not reach is filled by later syncs, newest entries first.
- Extending a card's history imports older bills without touching entries already synced. The preview lists the total of each bill before and after.
- Balances and investments are saved after the accounts. If this fails, the accounts stay saved and the error is shown.
- An investment that is fully withdrawn, or not in BRL, is not listed as active.
- Confirming a person also changes entries already imported, through `pluggy_confirm_person`.
- `categorizeGroupAction` changes only entries without a category. The choice is remembered because history reads it on the next sync.
- Every action refuses another household, a missing variable and a signed-out user.

**Verify:** `pnpm test`. All pass, with a fake Pluggy server and no network.

---

### Task 6: Screens

**Files:** `apps/web/app/(app)/accounts/`, `cards/pluggy-panel.tsx`, `cards/pluggy-conflicts-dialog.tsx`, `transactions/`, `investments/page.tsx`, and tests. Reuse the existing components and styles.

**Behavior:**

- `/accounts` lists each bank account with its balance and the date of the bank's data, the last sync and any error. Only this household sees the panel.
- **Sincronizar** there and on `/cards` runs the same full sync and lists the result of each account.
- An account that was never activated shows the preview first, with **Ativar sincronização**. Nothing is saved before that press.
- Member candidates appear in the preview as a question with the short name and number of entries: "Maria S. é Karolina?", with **Sim** and **Não**. The name after "é" is the member's `display_name`.
- The conflict dialog lists all items at once with multiple selection, grouped by reason. Each group offers only the answers that make sense for it: link, keep both, mark as internal, choose the type, move to the card, or ignore.
- Items of the `obligation` group with the same amount and date start selected. No item is resolved without a press.
- In `/transactions`, internal movements show their type and direction, and have a filter. Changing the type is part of the entry's edit form.
- Daily yield appears as one line per account and month that opens into its entries.
- **Pra revisar** groups uncategorized entries by person or business, largest count first, and applies one category to the whole group.
- `/investments` shows bank investments and caixinhas in separate blocks, each with its own total and no combined total. Fixed income shows rate and due date.
- Every screen works at 375 px wide and has its empty, loading and error states.

**Verify:** `pnpm --filter @family-finance/web test`, then a visual check on desktop and mobile with made-up data.

---

### Task 7: Monthly numbers

**Files:** `packages/db/src/monthly-overview.ts` and its test; `repositories.ts` (`getMonthlySummary`, `summarizeMonth`).

**Interfaces (Produces):**

```ts
getMonthlyOverview(client, householdId, month): Promise<{
  incomeCents: number; expenseCents: number; balanceCents: number;
  byCategory: { categoryId: string | null; cents: number; previousCents: number }[];
  internal: { type: InternalType; inCents: number; outCents: number }[];
  memberNetCents: number; // sent minus received
}>;
getMonthlySeries(client, householdId, lastMonth, months: 12): Promise<{ month: string; incomeCents: number; expenseCents: number }[]>;
```

**Behavior:**

- Expense is purchases in the month, plus parcels due in the month, minus card refunds. `/resumo` uses the same figure, so the two pages agree.
- A purchase linked to a parcel is counted once.
- Internal movements are in no income, expense or category figure.
- Categories add up exactly to the month's expense. Uncategorized is its own line. A refund reduces its own category.
- The series returns 12 months, with zeros for months without data, and its last month equals the overview.
- Results above 1,000 rows are complete.

**Verify:** `pnpm --filter @family-finance/db test && pnpm --filter @family-finance/web test`. All pass.

---

### Task 8: End-to-end test and docs

**Files:** `apps/web/e2e/accounts-sync.spec.ts`, `fake-pluggy.ts`, `pluggy-fixtures.ts`, `deploy/vercel.md`, `thoughts/tech-debt.md`, `thoughts/features/accounts-and-investments/progress.md`.

**Behavior:**

- With two made-up checking accounts and one card, the test covers: preview saves nothing; confirm the member; activate; totals exclude internal movements; resolve one conflict of each reason; a second sync changes nothing; a failed part is continued; another household sees nothing.
- The existing card sync test still passes.
- Docs cover the new variable and the unused columns on `pluggy_connections`, recorded as tech debt.

**Verify:** `pnpm lint && pnpm typecheck && pnpm test`, then the full local end-to-end suite. All pass.

---

### Task 9: Going live, one approval at a time

1. PR 51 is merged and card sync is running from the open bill.
2. Open the PR for this branch.
3. Back up production and restore the backup into a temporary database to prove it works. Apply the migration.
4. You add `PLUGGY_PARTY_SECRET` in Vercel. Merge and deploy right after the migration, because sync does not work in between.
5. Create the four app accounts and the BTG card (due on day 19; you confirm the closing day), and connect them. There is no screen for this.
6. Preview all accounts. You confirm the member, compare the balances, and compare one month with a bank statement.
7. Import one account at a time. After each, compare the saved counts with the preview.
8. Extend the history of the Nubank and Mercado Pago cards, then import BTG. You approve the bill totals shown before each one.
9. Claude goes through the entries with no bank match and brings you the doubtful ones. Nothing is deleted without your answer.

If an import goes wrong, its entries can be removed through their bank records. Linked entries changed account, so the backup is what restores those.

---

### Task 10: Dashboard

**Files:** `apps/web/app/(app)/dashboard/page.tsx`, `queries.ts`, components and tests.

**Behavior:**

- First a draft of the page, reviewed by you before it is built. It uses made-up numbers with the shape of the real ones.
- The eight sections follow the design's order, with a month selector in the URL.
- **Saldo em contas** and **Investimentos** use the last saved balance and show its date. They do not change with the month selector.
- **Pra revisar** counts link to the filtered lists. At zero, the section is not shown.
- **Movimentações internas** starts closed and shows the net amount sent between members.
- If one section fails to load, the others still appear. A failed section shows an error, never a zero.
- The recent entries list is removed.

**Verify:** `pnpm test`, the end-to-end suite, and a visual check at 375 px and on desktop with real data after it is deployed.
