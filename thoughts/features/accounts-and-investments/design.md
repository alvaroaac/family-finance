# Checking accounts, investments and dashboard: design

Date: 2027-01-01
Status: approved 2027-01-01 (plan review `rv_jih0ef10`, round 1). No code written.
Builds on: [pluggy-sync/design.md](../pluggy-sync/design.md) (card sync, PR 51)

## Goal

The app shows the household's full financial picture from bank data: card spending, income and expenses from checking accounts, and investments. Nobody imports files by hand. The file import stays only as a check.

Already agreed:

1. The full history the banks return is imported. Existing entries are linked, not duplicated, and their categories teach the sync how to categorize.
2. Movements between own accounts stay visible but do not count as income or expense.
3. Pix between the two household members is also internal.
4. Investments start with balances and a monthly history. Returns come later.
5. Caixinhas stay as goals, separate from bank investments, and the two are never added together.
6. Everyone in the household sees everything, and other households see nothing. Permissions inside a household come later.

Out of scope: a scheduler, permissions inside a household, investment returns, encryption, and sync for other households.

## What the data shows

Measured read-only on 2026-12-31 and 2027-01-01, so counts can differ by a few entries. The split by type is an estimate from simple rules.

| Checking entries since late December 2025 | Count     |
| ----------------------------------------- | --------- |
| Savings and investment movements          | 672       |
| Real expenses                             | 636       |
| Transfers between own accounts            | 290       |
| Real income                               | 182       |
| Yield and cashback                        | 149       |
| Card bill payments                        | 34        |
| **Total, in 4 accounts at 3 banks**       | **1,963** |

How the entries already in the app compare with the bank, allowing 3 days of difference:

| Existing entries   | Total | Found in the bank                        | Not found |
| ------------------ | ----- | ---------------------------------------- | --------- |
| On "Conta da casa" | 85    | 32, plus 6 that look like card purchases | 47        |
| On cards           | 317   | 285                                      | 32        |

- **Most of the 47 are recurring obligations.** 36 of them are obligation payments. Only 16 of the 47 are within 2% and 5 days of a bank entry, which suggests they were saved with the expected amount and date. They need their own matching rule.
- **Existing categories already help.** Exact repeats of a bank description you have categorized cover about 271 of 820 checking entries and 626 of 1,669 card purchases. This includes the matched entries themselves, so the gain for new ones is smaller.
- **Grouping by person or business helps more.** 585 of the 820 checking entries carry a CPF or CNPJ, and there are only 149 different ones.
- **Pluggy's own categories are not reliable.** Card bill payments appear as "Services", and most Pix as "Transfers".

## Importing the history

Each checking account gets its own account in the app and is imported from the first entry the bank returns. Past months will change: months before July 2026 gain most of their data, and later months gain what was never recorded.

Both BTG connections return the same two accounts. Accounts are read only from BTG Investimentos, which also has the investments. The other connection stays saved and unused.

Card sync was designed to start at the open bill. Importing only the checking history would leave earlier months with income and no card spending.

**Decided:** the card history is imported too, back to the bank's first entry, for both cards. Of the app's 317 card entries, 285 have a match, so about 32 need a look.

PR 51 does not have to wait. Card sync can start at the open bill as built, and the older bills are added later as a separate step.

**Decided:** the BTG card is added for its history. Its last entry is from June 2026. Its bill payments then find their card, and its purchases get categories.

## Linking existing entries

The card rules stay: a single match with the same amount within 5 days is linked automatically, and anything unclear goes to the conflict dialog. Three rules are added.

1. **Right account.** "Conta da casa" is not a real bank account. When one of its entries is linked, it moves to the account where the money moved. Its category, description and responsibility stay as they are.
2. **Recurring obligations.** A payment saved for an obligation is compared with bank entries in the same month, allowing a different amount and date. It is never linked automatically. Once you confirm it, the entry takes the bank's amount and date, and the next payments to the same recipient are suggested for that obligation.
3. **Wrong instrument.** An account entry that matches a card purchase is shown as a conflict. Confirming it moves the entry to the card.

Entries with no match, such as cash, stay on "Conta da casa". It remains the place for what you record on Telegram or the web until the bank entry arrives.

**Decided:** these entries keep counting, and nothing is deleted or hidden on its own. Claude goes through them after the first import and brings the doubtful ones to you when needed. The app gets no screen for this. Until that is done, an entry that is in the bank with another amount counts twice.

## Income, expense or internal

Each checking entry gets one type. The first rule that applies wins.

| Order | Type                  | How it is recognized                                                      | Counts in totals                |
| ----- | --------------------- | ------------------------------------------------------------------------- | ------------------------------- |
| 1     | Card bill payment     | Matches a payment received on a card within 3 days                        | No, the purchases already count |
| 2     | Savings or investment | Operation type, description and direction                                 | No                              |
| 3     | Yield and cashback    | Operation type, description and direction                                 | Yes, as income in "Rendimentos" |
| 4     | Own transfer          | Your own CPF, or the same amount leaving one account and entering another | No                              |
| 5     | Between members       | A person you confirmed as the other member                                | No                              |
| 6     | Income or expense     | Everything else                                                           | Yes                             |

- Internal movements appear in each account's list with their type. Each side of a transfer is its own row, because each account shows its own movement.
- When two candidates are equally good, the entry goes to the conflict dialog. In the measurements this happened with 7 own transfers and 5 bill payments.
- You can change an entry's type. The sync never changes it back.

**Consequence of rule 5:** the other member's bank is not connected. 58 entries are with that member, and what was bought with that money appears only if it is recorded in the app or that bank is connected later. The dashboard shows the net amount sent, so the gap is visible.

**Decided:** nobody types a CPF. The app finds people whose name matches the other member's name and asks you to confirm. The confirmation is remembered, so later Pix with the same person are recognized even when the name is missing. Before you confirm, nothing is treated as a Pix between members.

**Checked on 2027-01-01: the operation type alone is not enough.** Mercado Pago marks 158 yield entries as redemptions, and BTG marks 49 as "other". The description together with the direction of the money separates them. Five outgoing BTG entries mention yield and stay unclear. The preview lists them, and no unclear entry counts as income.

## Categories

For each new entry, in this order:

1. **Merchant memory**, as today.
2. **Your own history.** If linked entries with the same bank description, or the same CPF or CNPJ, always have one category, it is used. If they disagree, it is not.
3. **AI**, within the existing usage limits.
4. **Review.** What is left is grouped by person or business. Choosing a category once applies to the whole group and is remembered.

Step 2 reads the linked entries during each sync. It writes nothing to merchant memory, so it does not depend on the confirmed and inferred memory work that is still on another branch. Income uses the same steps with the income categories.

The usage limits may stop the AI before the whole history is categorized. Later syncs continue with what is left.

**Decided:** every description may go to the AI, but people appear only by first name and one letter, such as "Maria S.". CPFs and other long numbers are removed. If a name cannot be separated safely, the entry goes to the grouped review instead. The same rule covers "Pix no Crédito" purchases on the cards.

## Investments

- Each active investment is listed with its name, type, balance and date. Fixed income also shows its rate and due date. Today there are 11.
- Each sync saves the balance of every account and investment for that day. The monthly history uses the last one saved in each month. It starts at the first sync, and a month without a sync has no point.
- An investment that the bank stops returning stays in the history and leaves the current total.
- Bank investments and caixinhas appear in separate blocks, each with its own total. There is no combined total, because a caixinha may be the same money as a CDB.

## Dashboard

Today "Saiu" leaves out installment parcels. They appear only in the cards figure, so "Sobrou" looks higher than it is. This is fixed here.

**Decided:** spending counts in the month of the purchase, and each parcel in its own month. This is the basis the cards figure uses today.

From top to bottom, with a month selector:

1. **Entrou, Saiu, Sobrou.** Checking and cards together, parcels included, internal movements excluded.
2. **Saldo em contas.** The total and each account, with the date of the bank's data.
3. **Últimos 12 meses.** Income and expense side by side per month.
4. **Para onde foi.** Expenses by category, compared with the month before. Uncategorized is shown as its own line, not hidden.
5. **Cartões e obrigações.** Open bills, parcels to come, and obligations still unpaid.
6. **Investimentos** and **Caixinhas**, as separate blocks.
7. **Pra revisar.** Conflicts and uncategorized groups, each with its count.
8. **Movimentações internas.** One closed line with the totals, including the net amount sent between members.

The recent entries list leaves the dashboard. It stays on the transactions page, with a filter for internal movements. Daily yield is grouped by month in lists.

## Running it

- **Sincronizar** updates cards, accounts and investments. It stays a button, with no scheduler.
- Each account is previewed first, showing only counts: created, linked, internal, unclear. You approve the numbers before anything is written.
- Accounts are imported one at a time. If one fails, the others are not affected, and running it again creates no duplicates.
- Updates, removals and deleted entries follow the card rules.

**Checked on 2027-01-01:** reading the full history of every account and card takes under 3 seconds. The tighter limit is the database, which stops any call after 8 seconds. So the import is saved in parts. If one fails, the parts already saved stay, and running it again continues from there.

## Database changes

One new migration. Nothing is removed from existing entries, and a backup is made before it runs in production.

- A connection can have several accounts, and a checking account does not need a bill month.
- Checking entries can be stored as bank records, including internal ones.
- Transactions gain an internal type and a direction for internal movements.
- New tables hold investments and daily balances, readable only inside the household.
- The people you confirmed, or ruled out, as the other member.

## Order of work

1. Merge PR 51 and start the card sync with the open bill.
2. Migration, entry types and matching, tested with made-up data.
3. Preview each checking account against the real bank. You check the counts, and compare one month with a bank statement.
4. Import the checking accounts, then the card history, including the BTG card.
5. Investments and balances.
6. Dashboard, built last so it is designed with real data.

The implementation plan is in [plan.md](plan.md). It needs its own approval before any code is written.
