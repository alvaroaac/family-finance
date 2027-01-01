# Pluggy card sync: progress

## Built

Tasks 1 to 8 of [plan.md](plan.md): the three `pluggy_*` tables and their RPCs,
the Pluggy client, matching, the sync panel on `/cards`, the conflicts dialog,
the labels on synced entries, the OFX check of closed bills, and the end-to-end
test.

## Verified

`pnpm --filter @family-finance/web test:e2e:local` drives the real Next.js app
against a local Supabase database and a fake Pluggy on loopback
(`apps/web/e2e/pluggy-sync.spec.ts`). It covers preview without writes,
activation, repeat syncs, each conflict action, deletions, an edited amount,
removals, a bank still updating, a refund, the OFX check with a synthetic file,
and a second household.

Checked read-only against the real card on 2026-12-29, printing counts only:
Pluggy's times are UTC, its date filter includes the first day, statuses are
only `PENDING` and `POSTED`, and payments read exactly "Pagamento recebido".
Three real OFX files end on the first day of the month after the bill's month.

## Changed after review

- A record that is skipped or missing no longer hands its entry to a lookalike,
  and a returned purchase or parcel can be linked to its old entry again.
- A saved entry follows the bank into a bill before the start month.
- Totals of plans created by the sync allow for parcels not yet received.
- An OFX file of another month is refused: its period must end in the bill's
  month or the next one.
- A bill with a negative sum closes with the total left empty.
- The sync only suggests expense categories.
- Failures log the database error code, never messages or values.

Second review, 2026-12-30:

- While the bank is still updating, a purchase or plan that could lose a match is
  left for the next sync as a whole.
- `billForecastDate` is accepted as a month without a day.
- Conflict state and categorization no longer repeat the same queries.
- The migration check starts two syncs at once and expects one to be refused.
- The end-to-end test starts clean on a retry, and covers the conflicts dialog by
  keyboard and at phone width.
- Declined: the OFX check compares every pair of rows. A file is at most 1 MB and
  the app side is one bill, so it does not matter in practice.

## Connecting a bank

There is no form: the app has one user of sync, so connections are saved by hand
through `pluggy_connect`, and the panel on `/cards` shows only once one exists.
Item IDs never go in the repo. Set `start_bill_month` to the month before the
earliest `billForecastDate` among pending rows; without pending rows, the card's
first open month. Saving a connection does not activate sync.

## Not verified

- A full sync against the real Pluggy API. The fake answers the shapes the
  client expects, so a wrong expectation would pass.
- The OFX check with a real Nubank file.
- The preview's "removidos" count after activation is checked from a `/cards`
  tab opened before activation: the app has no preview button once sync is on.

## Remaining

Task 9 (going live), one approval at a time.

- Done 2026-12-30: production backup
  (`/var/backups/family-finance/pre-pluggy-20261230T232020Z.dump` on the VPS),
  then `202612230000_pluggy_sync.sql` applied through `deploy/migrate.sh`.
  Existing transactions and installments were identical before and after.
- Until PR 51 is merged, do not rsync `supabase/migrations/` from `main` to the
  VPS: `--delete` would remove the applied file and `migrate.sh` would refuse
  to run.
- Done 2026-12-31: four connections saved, none activated. Nubank and Mercado
  Pago are linked to their cards from 2026-12. BTG and BTG Investimentos are
  connection rows only.
- Both BTG connections return the same two checking accounts and the same card,
  under different Pluggy IDs. Read accounts from only one of them, or every
  entry counts twice. BTG Investimentos returned 16 investments, including the
  only one BTG returned.
- Mercado Pago's card data has the fields the sync needs, checked read-only by
  counts: every row has a bill or a forecast, every installment a purchase date,
  and payments also read "Pagamento recebido".

## Checking accounts and investments: read-only findings (2027-01-01)

- Privacy decision: data is visible to the whole household (tenant), never to
  other households. Permissions inside a household come later.
- History starts at the end of 2025. Every entry has a date, amount, direction
  and operation type; almost all have a Pluggy category.
- Most entries are not income or expense. Own transfers, savings movements and
  card bill payments must be recognised first. Useful signals: counterparty
  CPF, a matching entry in another own account, and the operation type.
- Every "Pagamento recebido" on the two linked cards matched a checking debit
  of the same amount within 3 days; a few had more than one candidate.
- Pluggy's category alone is not reliable for this: some card bill payments
  come as "Services", and many Pix payments only as "Transfers".
- Every investment has a balance with its date, and a status. Fixed income also
  has rates and due dates. Movements are available; a return figure is not.
- "Conta da casa" has manual entries that could duplicate synced ones.
