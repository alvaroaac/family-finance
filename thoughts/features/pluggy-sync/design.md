# Pluggy sync: design

Date: 2026-12-23
Status: approved on 2026-12-23 (review `rv_rrxap5bf`), updated with the review answers. No code written.

## Goal

A **Sincronizar** button brings bank data into family-finance. Entries are saved without an approval step, except possible duplicates, and labelled **Sincronizado · não verificado** until something confirms them. Future installments are included, so committed spending shows up in the monthly plan.

Out of scope: other households and replacing manual entry or the importer.

Changed on 2026-12-30: Mercado Pago is now in scope, once its data has been checked. Checking accounts and investments come next, with a design of their own.

## What the test showed

- Nubank works through personal access, at no cost so far. It returned one checking account and one credit card.
- For the closed September bill, 107 of 108 OFX rows were found: 99 to the exact cent and 8 within 10 cents. The missing one is a 12/12 installment.
- "Pending" on this card means the whole open bill, so pending entries must be synced.
- Future installments arrive as separate records, currently up to October 2027.
- Pluggy often dates a purchase 1 to 4 days before the OFX does.
- The checking account returned data, but nothing has been compared with a bank statement.

## How it works

1. **Connection.** Each connected bank has a row with its household, owner, Pluggy item ID, consent expiry, last successful sync and last error. Each Pluggy account maps to one account or card in the app.
2. **Pluggy records.** One row per Pluggy transaction: its transaction, account and bill IDs, pending or posted, the bank's amount and date, installment number and count, when it was last seen, and the app entry it belongs to. It does not keep a second copy of the description.
3. **Transformation.** Pure functions turn Pluggy data into app entries: signs, the BRL amount for foreign purchases, installment plans and bill month.
4. **Reconciliation.** Each record then creates, updates or links to an app entry.

The importer is not part of this path. It stays as a separate check: a closed bill's OFX is compared with what was synced.

### First version

The first version covers the credit card only, where the data has been checked against real bills. It starts with the bill that is open on the day sync is turned on, plus the remaining installments of older purchases. Earlier history stays as imported, because syncing it again would mostly produce duplicates.

**Decided:** card first. The checking account follows once it has been compared with a bank statement, because it also contains bill payments and transfers between own accounts.

### Updates and removals

- A sync may change bank facts: amount, date, bill and pending or posted status. It never changes category, description or responsibility after the entry is created.
- If you edited the amount or date yourself, your value stays and the entry shows that the bank differs.
- If you delete a synced entry, it stays deleted.
- Pluggy says a transaction normally keeps its ID when it goes from pending to posted, but it can be recreated with a new ID. When an ID disappears, sync first looks for its replacement by amount, description and date. With no replacement, an untouched unverified entry is removed. An edited or verified one is kept and flagged.
- Removals happen only after a complete, successful fetch, so a partial failure cannot delete anything.
- Running the same sync twice changes nothing.

### Installments

- A purchase becomes one installment plan, with each parcel in its own month. Parcels are never also saved as ordinary transactions, which would count them twice.
- Pluggy gives no ID linking the parcels of a purchase. They are grouped by card, description without the parcel number, purchase date and parcel count. If the same parcel number appears twice, there are two purchases.
- A plan that already exists in the app is linked, not recreated.

### Bill month

The app currently derives a purchase's bill from its calendar month, and moves it forward if that bill is closed. Pluggy says which bill each transaction is in. Synced entries should use Pluggy's bill, which requires changing the database trigger that sets the bill month today. Without that, app totals would not match the real bill.

Pluggy names a bill by its due month and the app by its closing month.

**Checked on 2026-12-23:** across the 11 closed bills since January, every bill due in one month holds the previous month's purchases, with a day or two of overlap at the edges. For this card, app bill month = Pluggy due month minus one. The due date comes from the bill for posted entries and from the forecast for pending ones. The dry run compares this with the bills already in the app.

## Existing entries and duplicates

When a Pluggy record is new, sync looks for an entry from Telegram, the web or an import on the same card:

- **One clear match** (same amount, up to 5 days apart, not linked to another record): link it. Your category, description and responsibility stay.
- **No match:** create the entry.
- **Unclear** (several candidates, or an amount that is only close): hold it as a conflict for you to decide.

**Decided:** conflicts are resolved in one modal.

- It opens after a sync that found conflicts and lists all of them together, each bank entry beside its possible matches.
- You can select several and apply one action: **link** to the existing entry, **keep both**, or **delete** (discard the bank entry; it does not come back on the next sync).
- A conflict is not saved as an entry or counted in totals until it is resolved. Everything else in the sync is saved normally.
- Closing the modal loses nothing. The cards page shows how many conflicts are waiting and reopens it.

## Synced and verified

Saved unverified entries count in every total from the moment they are saved. The label shows how far to trust an entry; it does not hide it. New entries start as **Sincronizado · não verificado**.

**Decided:** your confirmation or a match with a closed bill's OFX. An entry linked to one you typed in Telegram or the web also counts as verified.

The OFX check creates nothing. It marks matches as verified and lists what is only in the bank file, only in the app, or different in amount.

## Categories

**Decided:** merchant memory first, then the AI already used for imports, within its existing usage limits. Descriptions that memory does not recognise are sent to that AI provider. If the AI fails, the entry is saved uncategorised and the sync continues.

## Running it

- The **Sincronizar** button on the cards page starts a sync on Vercel, as the signed-in member. There is no scheduler and there are no webhooks for now.
- Pressing it twice cannot run two syncs of the same connection at once.
- The result shows how many entries were created, linked and updated, and how many conflicts are waiting.
- The Pluggy client ID and secret live only in Vercel's environment settings, never on the VPS. You add them yourself. Item IDs go in the database.
- The cards page shows the last sync and how recent Pluggy's own data is. If the connection has an error or its consent is near expiry, it asks you to reconnect. Entries already synced stay as they are.

**Data freshness:** the button reads what Pluggy already has, so data can be about a day old. On 2026-12-23 Pluggy reported the next automatic refresh for 2026-12-24 14:58 UTC and no practical consent expiry. That the refresh really happens is still to be confirmed after that time.

## Privacy

The privacy research recommends encrypting amounts and descriptions for all tables, estimated there at 3 to 5 weeks. Encrypting only the synced data would leave the same information readable in the other tables.

**Decided:** build sync now, for this household only. Encryption later covers synced and existing data together. No other household uses sync until then.

## Order of work

1. Confirm Pluggy's automatic refresh with the read-only probe after 2026-12-24 14:58 UTC.
2. Add the connection and Pluggy record tables, the verification status and the bill month change.
3. Build the transformation and reconciliation, tested with made-up data shaped like real responses.
4. Do a dry run that prints only counts: created, linked, updated and unclear. You approve the result before the first real write.
5. Add the button, labels and conflict modal.
6. Add the OFX check.
7. Compare the checking account with a bank statement, then add it.

The implementation plan needs a separate approval before any code is written.
