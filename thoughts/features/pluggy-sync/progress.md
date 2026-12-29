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

## Not verified

- The real Pluggy API. The fake answers the shapes the client expects, so a
  wrong expectation would pass.
- The OFX check with a real Nubank file.
- A real database on the VPS, and the migration applied over existing data.
- The preview's "removidos" count after activation is checked from a `/cards`
  tab opened before activation: the app has no preview button once sync is on.

## Remaining

Task 9 (going live), one approval at a time.
