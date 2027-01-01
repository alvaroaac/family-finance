import { once } from "node:events";
import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";

import { createPluggyClient } from "./client";
import { transformCardTransactions } from "./transform";

const credentials = { clientId: "test-id", clientSecret: "test-secret" };
const auth = { apiKey: "test-api-key" };
const dateFrom = "2030-10-01";
const transaction = {
  id: "test-transaction",
  date: "2030-12-14T00:00:00Z",
  description: "Comércio Inventado",
  amount: 52.17,
  amountInAccountCurrency: null,
  currencyCode: "BRL",
  type: "DEBIT",
  status: "PENDING",
  creditCardMetadata: {
    installmentNumber: null,
    totalInstallments: null,
    purchaseDate: null,
    billId: null,
    billForecastDate: "2031-01-10T00:00:00Z",
  },
};

afterEach(() => {
  vi.restoreAllMocks();
});

async function fakeServer(
  replies: { body: unknown; status?: number; location?: string }[],
) {
  const requests: {
    url: URL;
    method?: string;
    key?: string | string[];
    body: string;
  }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const url = new URL(req.url ?? "/", "http://localhost");
    requests.push({
      url,
      method: req.method,
      key: req.headers["x-api-key"],
      body,
    });
    const reply = replies[requests.length - 1];
    if (reply?.location) res.setHeader("Location", reply.location);
    res.writeHead(reply?.status ?? (reply ? 200 : 500), {
      "Content-Type": "application/json",
    });
    res.end(JSON.stringify(reply?.body));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Expected TCP server");
  return {
    requests,
    config: { ...credentials, baseUrl: `http://127.0.0.1:${address.port}` },
    close: () => {
      server.close();
    },
  };
}

function mockRequests(...responses: Response[]) {
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("unexpected request"));
  for (const response of responses) fetch.mockResolvedValueOnce(response);
  return fetch;
}

const config = { ...credentials, baseUrl: "http://localhost" };

describe("createPluggyClient", () => {
  it("authenticates and follows only the decoded cursor, retaining the original account and window", async ({
    onTestFinished,
  }) => {
    const server = await fakeServer([
      { body: auth },
      {
        body: {
          results: [{ ...transaction, ignored: true }],
          next: "/v2/transactions?after=a%2Bb%3D",
        },
      },
      { body: { results: [{ ...transaction, id: "second" }], next: null } },
    ]);
    onTestFinished(server.close);
    const client = await createPluggyClient(server.config);
    expect(await client.transactions("test-card", dateFrom)).toEqual([
      transaction,
      { ...transaction, id: "second" },
    ]);
    const [login, ...pages] = server.requests;
    expect(login?.url.pathname).toBe("/auth");
    expect(login?.method).toBe("POST");
    expect(JSON.parse(login!.body)).toEqual({
      ...credentials,
      nonExpiring: false,
    });
    for (const page of pages) {
      expect(page.method).toBe("GET");
      expect(page.key).toBe(auth.apiKey);
      expect(page.url.pathname).toBe("/v2/transactions");
      expect(page.url.searchParams.get("accountId")).toBe("test-card");
      expect(page.url.searchParams.get("dateFrom")).toBe(dateFrom);
    }
    expect(pages.map(({ url }) => url.searchParams.get("after"))).toEqual([
      null,
      "a+b=",
    ]);
  });

  it("refuses redirects without forwarding credentials", async ({
    onTestFinished,
  }) => {
    const server = await fakeServer([
      { body: {}, status: 307, location: "/elsewhere" },
    ]);
    onTestFinished(server.close);
    await expect(createPluggyClient(server.config)).rejects.toThrow(
      /^Pluggy \/auth$/,
    );
    expect(server.requests).toHaveLength(1);
  });

  it("reads only needed fields and gives every request its own 30 second timeout", async () => {
    const item = {
      id: "item",
      status: "UPDATED",
      executionStatus: "SUCCESS",
      connector: { name: "Banco Teste" },
      lastUpdatedAt: "2030-12-14T00:00:00Z",
      consentExpiresAt: null,
    };
    const account = { id: "card", type: "CREDIT", subtype: "CREDIT_CARD" };
    const bill = { id: "first", dueDate: "2031-01-15T00:00:00" };
    const second = { ...bill, id: "second" };
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const fetch = mockRequests(
      Response.json(auth),
      Response.json({ ...item, ignored: true }),
      Response.json({
        results: [{ ...account, ignored: true }],
        page: 1,
        totalPages: 1,
      }),
      Response.json({ results: [bill], page: 1, totalPages: 2 }),
      Response.json({ results: [second], page: 2, totalPages: 2 }),
      Response.json({ results: [], next: null }),
    );
    const client = await createPluggyClient(config);
    expect(await client.item("item")).toEqual(item);
    expect(await client.accounts("item")).toEqual([account]);
    expect(await client.bills("card")).toEqual([bill, second]);
    expect(await client.transactions("card", dateFrom)).toEqual([]);
    const urls = fetch.mock.calls.map(([url]) => new URL(String(url)));
    expect(urls.map((url) => url.pathname)).toEqual([
      "/auth",
      "/items/item",
      "/accounts",
      "/bills",
      "/bills",
      "/v2/transactions",
    ]);
    expect(urls[2]?.searchParams.get("itemId")).toBe("item");
    expect(urls[4]?.searchParams.get("accountId")).toBe("card");
    expect(urls[4]?.searchParams.get("page")).toBe("2");
    expect(timeout.mock.calls).toEqual(Array(6).fill([30_000]));
    fetch.mock.calls.forEach(([, init], index) => {
      expect(init?.signal).toBe(timeout.mock.results[index]?.value);
      expect(init?.redirect).toBe("error");
    });
  });

  it("rejects an entire fetch when page two fails and exposes only endpoint, status and code", async ({
    onTestFinished,
  }) => {
    const server = await fakeServer([
      { body: auth },
      { body: { results: [transaction], next: "?after=cursor" } },
      {
        status: 503,
        body: {
          codeDescription: "UNAVAILABLE",
          message: "sensitive",
          ...transaction,
        },
      },
    ]);
    onTestFinished(server.close);
    const client = await createPluggyClient(server.config);
    await expect(client.transactions("test-card", dateFrom)).rejects.toThrow(
      /^Pluggy \/v2\/transactions: HTTP 503 UNAVAILABLE$/,
    );
    expect(server.requests).toHaveLength(3);
  });

  it.each([
    { results: [], next: "?after=cursor" },
    { results: [], next: "?page=3" },
    { results: [], next: "?after=" },
    { results: [], next: "http://[" },
    { results: [], next: 1 },
    { results: [] },
    { results: {}, next: null },
    { next: null },
  ])(
    "rejects invalid cursors and malformed envelopes on a later page %#",
    async (page) => {
      mockRequests(
        Response.json(auth),
        Response.json({ results: [transaction], next: "?after=cursor" }),
        Response.json(page),
      );
      const client = await createPluggyClient(config);
      await expect(client.transactions("card", dateFrom)).rejects.toThrow(
        /^Pluggy \/v2\/transactions: HTTP 200$/,
      );
    },
  );

  it("redacts item IDs, response bodies, schema and transport errors", async () => {
    mockRequests(
      Response.json(auth),
      Response.json(
        { code: "NOT_FOUND", message: credentials.clientSecret },
        { status: 404 },
      ),
      Response.json(
        { codeDescription: "message with sensitive details" },
        { status: 400 },
      ),
      new Response("sensitive"),
      Response.json({ results: [{ id: "private" }] }),
    );
    const client = await createPluggyClient(config);
    await expect(client.item("private")).rejects.toThrow(
      /^Pluggy \/items: HTTP 404 NOT_FOUND$/,
    );
    await expect(client.item("private")).rejects.toThrow(
      /^Pluggy \/items: HTTP 400$/,
    );
    await expect(client.accounts("private")).rejects.toThrow(
      /^Pluggy \/accounts: HTTP 200$/,
    );
    await expect(client.bills("private")).rejects.toThrow(
      /^Pluggy \/bills: HTTP 200$/,
    );
    await expect(client.item("private")).rejects.toThrow(/^Pluggy \/items$/);
  });

  it("rejects an authentication response without an API key", async () => {
    mockRequests(Response.json({ secret: "private" }));
    await expect(createPluggyClient(config)).rejects.toThrow(
      /^Pluggy \/auth: HTTP 200$/,
    );
  });

  it("refuses to send credentials to a non-local override", async () => {
    const fetch = mockRequests();
    await expect(
      createPluggyClient({
        ...credentials,
        baseUrl: "https://example.invalid",
      }),
    ).rejects.toThrow(/^Pluggy \/auth$/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("uses PLUGGY_BASE_URL from the environment, authentication included", async ({
    onTestFinished,
  }) => {
    const server = await fakeServer([{ body: auth }]);
    onTestFinished(server.close);
    vi.stubEnv("PLUGGY_BASE_URL", server.config.baseUrl);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    await createPluggyClient(credentials);
    expect(server.requests.map((request) => request.url.pathname)).toEqual([
      "/auth",
    ]);
  });

  it("rejects a numbered page that would silently truncate the bill list", async () => {
    const bill = { id: "first", dueDate: "2031-01-15T00:00:00" };
    mockRequests(
      Response.json(auth),
      Response.json({ results: [bill], page: 1, totalPages: 3 }),
      Response.json({ results: [], page: 2 }),
    );
    const client = await createPluggyClient(config);
    await expect(client.bills("card")).rejects.toThrow(
      /^Pluggy \/bills: HTTP 200$/,
    );
  });

  it("accepts a bill forecast with only year and month", async () => {
    const forecast = {
      ...transaction,
      creditCardMetadata: { billForecastDate: "2031-01" },
    };
    mockRequests(
      Response.json(auth),
      Response.json({ results: [forecast], next: null }),
    );
    const client = await createPluggyClient(config);
    expect(await client.transactions("card", dateFrom)).toMatchObject([
      forecast,
    ]);
  });

  it("keeps each malformed transaction visible to the transformation without losing valid rows", async () => {
    const bad = [
      null,
      "bad",
      { id: "incomplete" },
      { ...transaction, amount: "1" },
      { ...transaction, date: "2030-02-30T12:00:00Z" },
      { ...transaction, type: "UNKNOWN" },
      { ...transaction, status: "UNKNOWN" },
      ...["broken", "2027-00", "2027-13"].map((billForecastDate) => ({
        ...transaction,
        creditCardMetadata: { billForecastDate },
      })),
    ];
    mockRequests(
      Response.json(auth),
      Response.json({ results: [...bad, transaction], next: null }),
    );
    const client = await createPluggyClient(config);
    const transactions = await client.transactions("card", dateFrom);
    expect(transactions).toHaveLength(bad.length + 1);
    const result = transformCardTransactions({
      transactions,
      bills: [],
      creditCardId: "card",
      startBillMonth: "2030-12",
      knownIds: new Set(),
    });
    expect(result.entries).toMatchObject([
      { pluggyTransactionId: transaction.id },
    ]);
    expect(result.skipped.invalid).toBe(bad.length);
  });
});
