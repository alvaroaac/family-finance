import "server-only";

import { envSchema } from "@family-finance/config";
import { z } from "zod";

const API_URL = "https://api.pluggy.ai";
const nonblank = z.string().regex(/\S/);
const isoDate = z
  .string()
  .datetime({ local: true, offset: true })
  .or(z.string().date());
const isoMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);

const itemSchema = z.object({
  id: nonblank,
  status: nonblank,
  executionStatus: nonblank,
  lastUpdatedAt: isoDate.nullish(),
  consentExpiresAt: isoDate.nullish(),
  connector: z.object({ name: nonblank.nullish() }).nullish(),
});

const accountSchema = z.object({
  id: nonblank,
  type: nonblank,
  subtype: nonblank.nullish(),
});

const billSchema = z.object({ id: nonblank, dueDate: isoDate });

// Keep a null slot for each rejected transaction so the transform can count
// it. The enclosing page schema still rejects a malformed results array.
const transactionSchema = z
  .object({
    id: nonblank,
    date: isoDate,
    description: nonblank,
    amount: z.number().finite(),
    amountInAccountCurrency: z.number().finite().nullish(),
    currencyCode: nonblank,
    type: z.enum(["DEBIT", "CREDIT"]),
    status: z.enum(["PENDING", "POSTED"]),
    creditCardMetadata: z
      .object({
        installmentNumber: z.number().nullish(),
        totalInstallments: z.number().nullish(),
        purchaseDate: isoDate.nullish(),
        billId: nonblank.nullish(),
        billForecastDate: isoDate.or(isoMonth).nullish(),
      })
      .nullish(),
  })
  .nullable()
  .catch(null);

export type PluggyItem = z.infer<typeof itemSchema>;
export type PluggyAccount = z.infer<typeof accountSchema>;
export type PluggyBill = z.infer<typeof billSchema>;
export type PluggyTransaction = z.infer<typeof transactionSchema>;

export type PluggyClient = {
  item(itemId: string): Promise<PluggyItem>;
  accounts(itemId: string): Promise<PluggyAccount[]>;
  bills(accountId: string): Promise<PluggyBill[]>;
  transactions(
    accountId: string,
    dateFrom: string,
  ): Promise<PluggyTransaction[]>;
};

const errorCode = z.union([z.string().regex(/^[A-Z0-9_]+$/), z.number().int()]);
const errorSchema = z.object({
  codeDescription: errorCode.optional().catch(undefined),
  code: errorCode.optional().catch(undefined),
});

async function request<T>(
  path: string,
  url: URL,
  init: RequestInit,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>,
): Promise<T> {
  const response = await fetch(url, {
    ...init,
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  }).catch(() => {
    throw new Error(`Pluggy ${path}`);
  });

  const message = `Pluggy ${path}: HTTP ${response.status}`;
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = errorSchema.safeParse(body);
    const code = error.data?.codeDescription ?? error.data?.code;
    throw new Error(code == null ? message : `${message} ${code}`);
  }
  const result = schema.safeParse(body);
  if (!result.success) throw new Error(message);
  return result.data;
}

function apiBase(baseUrl = API_URL): URL {
  const base = URL.parse(baseUrl);
  if (
    !base ||
    (base.origin !== API_URL &&
      !["localhost", "127.0.0.1"].includes(base.hostname))
  ) {
    throw new Error("Pluggy /auth");
  }
  return base;
}

async function list<T>(
  url: URL,
  headers: HeadersInit,
  row: z.ZodType<T>,
): Promise<T[]> {
  const all: T[] = [];
  let totalPages = 1;
  for (let page = 1; page <= totalPages; page++) {
    url.searchParams.set("page", String(page));
    // Once a list spans pages, require the same page count throughout.
    const schema = z.object({
      results: z.array(row),
      page: z.literal(page).optional(),
      totalPages:
        page === 1
          ? z.number().int().nonnegative().optional()
          : z.literal(totalPages),
    });
    const data = await request(url.pathname, url, { headers }, schema);
    totalPages = data.totalPages ?? 1;
    all.push(...data.results);
  }
  return all;
}

async function transactions(
  url: URL,
  headers: HeadersInit,
): Promise<PluggyTransaction[]> {
  const all: PluggyTransaction[] = [];
  const seen = new Set<string>();
  // Only copy the cursor. Never send the API key to a URL from a response.
  const pageSchema = z.object({
    results: z.array(transactionSchema),
    next: z
      .string()
      .transform((next) => URL.parse(next, url)?.searchParams.get("after"))
      .pipe(nonblank.refine((cursor) => !seen.has(cursor)))
      .nullable(),
  });
  while (true) {
    const page = await request(url.pathname, url, { headers }, pageSchema);
    all.push(...page.results);
    if (page.next === null) return all;
    seen.add(page.next);
    url.searchParams.set("after", page.next);
  }
}

export async function createPluggyClient(config: {
  clientId: string;
  clientSecret: string;
  baseUrl?: string;
}): Promise<PluggyClient> {
  const base = apiBase(
    config.baseUrl ??
      envSchema.shape.PLUGGY_BASE_URL.parse(process.env.PLUGGY_BASE_URL),
  );
  const { clientId, clientSecret } = config;
  const { apiKey } = await request(
    "/auth",
    new URL("/auth", base),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientId, clientSecret, nonExpiring: false }),
    },
    z.object({ apiKey: nonblank }),
  );
  const headers = { "X-API-KEY": apiKey };

  function endpoint(path: string, params: Record<string, string>) {
    const url = new URL(path, base);
    url.search = new URLSearchParams(params).toString();
    return url;
  }

  return {
    item(itemId) {
      const url = new URL(`/items/${encodeURIComponent(itemId)}`, base);
      return request("/items", url, { headers }, itemSchema);
    },
    accounts: (itemId) =>
      list(endpoint("/accounts", { itemId }), headers, accountSchema),
    bills: (accountId) =>
      list(endpoint("/bills", { accountId }), headers, billSchema),
    transactions: (accountId, dateFrom) =>
      transactions(
        endpoint("/v2/transactions", { accountId, dateFrom }),
        headers,
      ),
  };
}
