/**
 * Stand-in for api.pluggy.ai on loopback, for the local e2e run. It answers the
 * endpoints and shapes lib/pluggy/client.ts uses, with data the test mutates
 * between syncs. Made-up data only.
 */
import { createServer, type IncomingMessage } from "node:http";

import {
  PLUGGY_API_KEY,
  PLUGGY_CARD_ACCOUNT_ID,
  PLUGGY_CLIENT_ID,
  PLUGGY_CLIENT_SECRET,
  PLUGGY_ITEM_ID,
  PLUGGY_PORT,
} from "./pluggy-env";

export type FakeTransaction = {
  id: string;
  date: string;
  description: string;
  amount: number;
  currencyCode: "BRL";
  type: "DEBIT" | "CREDIT";
  status: "PENDING" | "POSTED";
  creditCardMetadata: {
    billId?: string;
    billForecastDate?: string;
    purchaseDate?: string;
    installmentNumber?: number;
    totalInstallments?: number;
  };
};

export type FakeBank = {
  status: "UPDATED" | "UPDATING";
  bills: { id: string; dueDate: string }[];
  transactions: FakeTransaction[];
};

// Small pages, so every list the app reads spans more than one.
const PAGE_SIZE = { accounts: 1, bills: 1, transactions: 4 };

function paged<T>(rows: T[], url: URL, size: number) {
  const page = Number(url.searchParams.get("page") ?? 1);
  return {
    results: rows.slice((page - 1) * size, page * size),
    page,
    totalPages: Math.ceil(rows.length / size),
  };
}

function transactionPage(bank: FakeBank, url: URL) {
  const dateFrom = url.searchParams.get("dateFrom")!;
  const rows = bank.transactions.filter(
    (tx) => tx.date.slice(0, 10) >= dateFrom,
  );
  const start = Number(url.searchParams.get("after") ?? 0);
  const end = start + PAGE_SIZE.transactions;
  return {
    results: rows.slice(start, end),
    next: end < rows.length ? `/v2/transactions?after=${end}` : null,
  };
}

function route(bank: FakeBank, url: URL): object | null {
  if (url.pathname === `/items/${PLUGGY_ITEM_ID}`) {
    return {
      id: PLUGGY_ITEM_ID,
      status: bank.status,
      executionStatus: bank.status === "UPDATED" ? "SUCCESS" : "CREATED",
      lastUpdatedAt: new Date().toISOString(),
      consentExpiresAt: null,
      connector: { name: "Banco Fictício" },
    };
  }
  if (
    url.pathname === "/accounts" &&
    url.searchParams.get("itemId") === PLUGGY_ITEM_ID
  ) {
    const accounts = [
      { id: "fake-checking", type: "BANK", subtype: "CHECKING_ACCOUNT" },
      { id: PLUGGY_CARD_ACCOUNT_ID, type: "CREDIT", subtype: "CREDIT_CARD" },
    ];
    return paged(accounts, url, PAGE_SIZE.accounts);
  }
  const card = url.searchParams.get("accountId") === PLUGGY_CARD_ACCOUNT_ID;
  if (url.pathname === "/bills" && card) {
    return paged(bank.bills, url, PAGE_SIZE.bills);
  }
  if (url.pathname === "/v2/transactions" && card) {
    return transactionPage(bank, url);
  }
  return null;
}

async function isValidLogin(request: IncomingMessage): Promise<boolean> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
  return (
    body.clientId === PLUGGY_CLIENT_ID &&
    body.clientSecret === PLUGGY_CLIENT_SECRET
  );
}

export async function startFakePluggy(bank: FakeBank) {
  /** "METHOD /path?query" of every answered request. */
  const requests: string[] = [];
  const server = createServer(async (request, response) => {
    const url = new URL(request.url!, "http://127.0.0.1");
    const send = (status: number, body: object) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(body));
    };
    if (request.method === "POST" && url.pathname === "/auth") {
      if (!(await isValidLogin(request))) return send(401, {});
      requests.push("POST /auth");
      return send(200, { apiKey: PLUGGY_API_KEY });
    }
    if (request.headers["x-api-key"] !== PLUGGY_API_KEY) return send(401, {});
    const body = request.method === "GET" ? route(bank, url) : null;
    if (body === null) return send(404, {});
    requests.push(`GET ${url.pathname}${url.search}`);
    send(200, body);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(PLUGGY_PORT, "127.0.0.1", resolve);
  });
  return {
    requests,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
