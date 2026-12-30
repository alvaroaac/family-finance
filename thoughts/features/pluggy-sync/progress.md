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
