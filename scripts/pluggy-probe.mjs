#!/usr/bin/env node
/**
 * Read-only Pluggy (Open Finance) probe. Reports what the API returns for the
 * accounts you shared, optionally compared with a Nubank card OFX export.
 *
 * Prints counts, dates and field coverage only: no descriptions, amounts,
 * balances or account numbers. Writes nothing to disk or to the app database.
 */

import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const API_URL = "https://api.pluggy.ai";
const DAY_MS = 86_400_000;
const usage =
  "Usage: node --env-file=.env.pluggy scripts/pluggy-probe.mjs [--days <1-365>] [--ofx <nubank-card.ofx>]";

async function request(url, init) {
  const response = await fetch(url, {
    ...init,
    // Never let credentials follow a redirect to another host.
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    const path = new URL(url).pathname;
    const body = await response.json().catch(() => ({}));
    const code = body.codeDescription ?? body.code ?? "";
    throw new Error(`Pluggy ${path}: HTTP ${response.status} ${code}`.trim());
  }
  return response.json();
}

export async function createClient({
  clientId,
  clientSecret,
  baseUrl = API_URL,
}) {
  const { apiKey } = await request(`${baseUrl}/auth`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clientId, clientSecret, nonExpiring: false }),
  });
  if (!apiKey) throw new Error("Pluggy /auth: response without apiKey");
  const get = (path, params) =>
    request(`${baseUrl}/${path}?${new URLSearchParams(params)}`, {
      headers: { "X-API-KEY": apiKey },
    });

  return {
    accounts: async (itemId) => (await get("accounts", { itemId })).results,
    transactions: async (accountId, dateFrom) => {
      const all = [];
      const seen = new Set();
      let after;
      do {
        const page = await get("v2/transactions", {
          accountId,
          dateFrom,
          ...(after ? { after } : {}),
        });
        all.push(...page.results);
        after = page.next
          ? new URL(page.next, baseUrl).searchParams.get("after")
          : null;
        if (page.next && (!after || seen.has(after)))
          throw new Error("Pluggy /v2/transactions: invalid next cursor");
        seen.add(after);
      } while (after);
      return all;
    },
  };
}

export function summarize(transactions) {
  const dates = transactions.map((tx) => tx.date.slice(0, 10)).sort();
  const count = (test) => transactions.filter(test).length;
  return {
    total: transactions.length,
    first: dates[0] ?? null,
    last: dates.at(-1) ?? null,
    pending: count((tx) => tx.status === "PENDING"),
    foreignCurrency: count((tx) => tx.currencyCode !== "BRL"),
    // Shows the sign convention, which can differ between bank and card.
    debitPositive: count((tx) => tx.type === "DEBIT" && tx.amount > 0),
    debitNegative: count((tx) => tx.type === "DEBIT" && tx.amount < 0),
    creditPositive: count((tx) => tx.type === "CREDIT" && tx.amount > 0),
    creditNegative: count((tx) => tx.type === "CREDIT" && tx.amount < 0),
    withInstallment: count((tx) => tx.creditCardMetadata?.totalInstallments),
    withPurchaseDate: count((tx) => tx.creditCardMetadata?.purchaseDate),
    withBillId: count((tx) => tx.creditCardMetadata?.billId),
    withBillForecast: count((tx) => tx.creditCardMetadata?.billForecastDate),
    repeatedIds:
      transactions.length - new Set(transactions.map((tx) => tx.id)).size,
  };
}

/** Minimal OFX read: only type, date and amount are needed for comparison. */
export function parseOfx(text) {
  const tag = (source, name) =>
    new RegExp(`<${name}>([^<\\r\\n]+)`).exec(source)?.[1].trim();
  const day = (value) =>
    value && /^\d{8}/.test(value)
      ? `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}`
      : null;
  const start = day(tag(text, "DTSTART"));
  const end = day(tag(text, "DTEND"));
  const rows = text
    .split("<STMTTRN>")
    .slice(1)
    .map((block) => ({
      type: tag(block, "TRNTYPE"),
      date: day(tag(block, "DTPOSTED")),
      cents: Math.round(Math.abs(Number(tag(block, "TRNAMT"))) * 100),
    }));
  if (
    !text.includes("<CREDITCARDMSGSRSV1>") ||
    !start ||
    !end ||
    !rows.length ||
    rows.some((row) => !row.type || !row.date || !Number.isFinite(row.cents))
  )
    throw new Error("OFX: expected a Nubank card statement with transactions");
  return { start, end, rows };
}

/** One-to-one match on direction + cents, closest dates first. */
export function compareWithOfx(transactions, ofx) {
  const candidates = transactions.map((tx) => ({
    type: tx.type,
    cents: Math.round(Math.abs(tx.amountInAccountCurrency ?? tx.amount) * 100),
    date: tx.date.slice(0, 10),
  }));
  const pairs = ofx.rows
    .flatMap((row, rowIndex) =>
      candidates.flatMap((tx, txIndex) =>
        tx.type === row.type && tx.cents === row.cents
          ? [
              {
                rowIndex,
                txIndex,
                gap:
                  Math.abs(Date.parse(tx.date) - Date.parse(row.date)) / DAY_MS,
              },
            ]
          : [],
      ),
    )
    .filter((pair) => pair.gap <= 5)
    .sort((a, b) => a.gap - b.gap);
  const usedRows = new Set();
  const usedTxs = new Set();
  let sameDay = 0;
  for (const { rowIndex, txIndex, gap } of pairs) {
    if (usedRows.has(rowIndex) || usedTxs.has(txIndex)) continue;
    usedRows.add(rowIndex);
    usedTxs.add(txIndex);
    if (gap === 0) sameDay += 1;
  }
  return {
    ofxRows: ofx.rows.length,
    sameDay,
    within5Days: usedRows.size - sameDay,
    onlyInOfx: ofx.rows.length - usedRows.size,
    onlyInPluggy: candidates.filter(
      (tx, index) =>
        !usedTxs.has(index) && tx.date >= ofx.start && tx.date <= ofx.end,
    ).length,
  };
}

async function main() {
  const { values } = parseArgs({
    options: {
      days: { type: "string", default: "90" },
      ofx: { type: "string" },
    },
  });
  const days = Number(values.days);
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new Error(usage);
  const { PLUGGY_CLIENT_ID, PLUGGY_CLIENT_SECRET, PLUGGY_ITEM_IDS } =
    process.env;
  const itemIds = (PLUGGY_ITEM_IDS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
  if (!PLUGGY_CLIENT_ID || !PLUGGY_CLIENT_SECRET || !itemIds.length)
    throw new Error(
      `Set PLUGGY_CLIENT_ID, PLUGGY_CLIENT_SECRET and PLUGGY_ITEM_IDS.\n${usage}`,
    );

  const ofx = values.ofx
    ? parseOfx(await readFile(values.ofx, "latin1"))
    : null;
  let dateFrom = new Date(Date.now() - days * DAY_MS)
    .toISOString()
    .slice(0, 10);
  if (ofx) {
    // Cover the whole statement, plus the matching tolerance.
    const ofxFrom = new Date(Date.parse(ofx.start) - 5 * DAY_MS)
      .toISOString()
      .slice(0, 10);
    if (ofxFrom < dateFrom) dateFrom = ofxFrom;
  }

  const client = await createClient({
    clientId: PLUGGY_CLIENT_ID,
    clientSecret: PLUGGY_CLIENT_SECRET,
  });
  console.log(`Transactions since ${dateFrom}`);
  for (const [index, itemId] of itemIds.entries()) {
    const accounts = await client.accounts(itemId);
    console.log(`\nConnection ${index + 1}: ${accounts.length} account(s)`);
    for (const account of accounts) {
      const transactions = await client.transactions(account.id, dateFrom);
      console.log(`\n${account.type} / ${account.subtype}`);
      console.table(summarize(transactions));
      if (ofx && account.type === "CREDIT") {
        console.log(`Compared with OFX ${ofx.start} to ${ofx.end}`);
        console.table(compareWithOfx(transactions, ofx));
      }
    }
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
