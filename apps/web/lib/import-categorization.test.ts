import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppSupabaseClient } from "@family-finance/db";

import { loadCategorization, suggestCategories } from "./import-categorization";

const db = vi.hoisted(() => ({
  findCategoriesByHousehold: vi.fn(),
  findSubcategoriesByCategory: vi.fn(),
  listActiveCategorizationMemory: vi.fn(),
  listSourceCategoryMappings: vi.fn(),
}));
vi.mock("@family-finance/db", () => db);

const env = vi.hoisted(() => ({
  current: {} as Record<string, string | undefined>,
}));
vi.mock("@family-finance/config", () => ({
  getServerEnv: () => env.current,
}));

type SentBody = {
  scopeKey: string;
  budgetKey: string;
  actorUserId: string;
  items: { key: string; description: string }[];
};

const CHOICE = { categoryId: "food", subcategoryId: "market" };

function reply(
  body: SentBody,
  choice: { categoryId: string; subcategoryId: string | null } = CHOICE,
): Response {
  return Response.json({
    version: 2,
    requestId: "11111111-1111-4111-8111-111111111111",
    outcome: "success",
    providerRuns: [],
    items: body.items.map((item) => ({
      key: item.key,
      candidates: [
        {
          ...choice,
          confidence: 0.9,
          explanation: "Sugestão.",
          provider: "jev",
        },
      ],
      proposedTaxonomyChange: null,
    })),
    unresolvedKeys: [],
  });
}

function sentBody(init: RequestInit | undefined): SentBody {
  return JSON.parse(init?.body as string) as SentBody;
}

function stubService(
  respond: (body: SentBody, signal: AbortSignal) => Promise<Response>,
) {
  return vi
    .spyOn(globalThis, "fetch")
    .mockImplementation((_url, init) =>
      respond(sentBody(init), init?.signal as AbortSignal),
    );
}

function untilAborted(signal: AbortSignal): Promise<Response> {
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error("aborted")));
  });
}

function merchant(index: number): string {
  const letter = (value: number) => String.fromCharCode(65 + value);
  return `LOJA ${letter(Math.floor(index / 26))}${letter(index % 26)}QX`;
}

function rows(...descriptions: string[]) {
  return descriptions.map((description, index) => ({
    key: `row-${index}`,
    description,
    amountCents: 1000 + index,
    occurredOn: "2026-12-01",
  }));
}

async function suggest(
  inputRows: ReturnType<typeof rows>,
  deadlineMs = Date.now() + 60_000,
) {
  return suggestCategories({
    categorization: await loadCategorization(
      {} as AppSupabaseClient,
      "home",
      undefined,
      "expense",
    ),
    householdId: "home",
    actorUserId: "user",
    budgetKey: "run",
    rows: inputRows,
    deadlineMs,
  });
}

function remember(
  pattern: string,
  categoryId: string,
  subcategoryId: string | null = null,
) {
  db.listActiveCategorizationMemory.mockResolvedValue([
    {
      id: "memory-1",
      household_id: "home",
      pattern,
      category_id: categoryId,
      subcategory_id: subcategoryId,
      confidence: 0.99,
      explanation: null,
      is_active: true,
    },
  ]);
}

beforeEach(() => {
  env.current = {
    IMPORT_SUGGESTION_URL: "https://bot.example.com",
    IMPORT_SUGGESTION_SHARED_SECRET: "s".repeat(32),
  };
  db.findCategoriesByHousehold.mockResolvedValue([
    { id: "food", name: "Categoria A", kind: "expense" },
    { id: "home-goods", name: "Categoria B", kind: "expense" },
    { id: "salary", name: "Categoria C", kind: "income" },
  ]);
  db.findSubcategoriesByCategory.mockImplementation(
    async (_client, _householdId, categoryId: string) =>
      categoryId === "food"
        ? [{ id: "market", category_id: "food", name: "Subcategoria A" }]
        : [],
  );
  db.listActiveCategorizationMemory.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("suggestCategories", () => {
  it("applies merchant memory first and sends only unrecognised rows to the AI", async () => {
    remember(merchant(0), "home-goods");
    const fetch = stubService(async (body) => reply(body));

    const result = await suggest(rows(merchant(0), merchant(1)));

    expect(Object.fromEntries(result)).toEqual({
      "row-0": { categoryId: "home-goods", subcategoryId: null },
      "row-1": CHOICE,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const body = sentBody(fetch.mock.calls[0]?.[1]);
    expect(body).toMatchObject({
      scopeKey: "home",
      actorUserId: "user",
      budgetKey: "run",
    });
    expect(body.items.map((item) => item.description)).toEqual([merchant(1)]);
  });

  it("applies one AI suggestion to every row of the same merchant", async () => {
    stubService(async (body) => reply(body));

    const result = await suggest(rows(merchant(0), merchant(0)));

    expect([...result.keys()]).toEqual(["row-0", "row-1"]);
  });

  it("sends at most 25 items per request and 2 requests at a time", async () => {
    let running = 0;
    let peak = 0;
    const sizes: number[] = [];
    stubService(async (body) => {
      running += 1;
      peak = Math.max(peak, running);
      sizes.push(body.items.length);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return reply(body);
    });

    const result = await suggest(
      rows(...Array.from({ length: 60 }, (_, index) => merchant(index))),
    );

    expect(sizes).toEqual([25, 25]);
    expect(peak).toBe(2);
    expect(result.size).toBe(50);
  });

  it("starts no request after the deadline and keeps memory suggestions", async () => {
    remember(merchant(0), "home-goods");
    const fetch = stubService(async (body) => reply(body));

    const result = await suggest(rows(merchant(0), merchant(1)), Date.now());

    expect(fetch).not.toHaveBeenCalled();
    expect([...result.keys()]).toEqual(["row-0"]);
  });

  it("cancels running requests at the deadline and returns what finished", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    stubService(async (body, signal) => {
      signals.push(signal);
      return signals.length === 1 ? reply(body) : untilAborted(signal);
    });

    const pending = suggest(
      rows(...Array.from({ length: 30 }, (_, index) => merchant(index))),
      Date.now() + 45_000,
    );
    await vi.advanceTimersByTimeAsync(44_999);
    expect(signals[1]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    expect((await pending).size).toBe(25);
    expect(signals[1]?.aborted).toBe(true);
  });

  it.each([
    ["a failed request", () => Promise.reject(new Error("offline"))],
    ["a saturated service", async () => new Response(null, { status: 503 })],
    ["an invalid response", async () => Response.json({ version: 1 })],
  ])("leaves rows out after %s without throwing", async (_name, respond) => {
    remember(merchant(0), "home-goods");
    stubService(respond);

    const result = await suggest(rows(merchant(0), merchant(1)));

    expect([...result.keys()]).toEqual(["row-0"]);
  });

  it("returns only memory suggestions when the service is not configured", async () => {
    env.current = {};
    remember(merchant(0), "home-goods");
    const fetch = stubService(async (body) => reply(body));

    const result = await suggest(rows(merchant(0), merchant(1)));

    expect(fetch).not.toHaveBeenCalled();
    expect([...result.keys()]).toEqual(["row-0"]);
  });

  it.each([
    ["category", { categoryId: "archived", subcategoryId: null }],
    ["subcategory", { categoryId: "food", subcategoryId: "archived" }],
    [
      "subcategory of another category",
      { categoryId: "home-goods", subcategoryId: "market" },
    ],
  ])("leaves out an unknown %s from the AI", async (_name, choice) => {
    stubService(async (body) => reply(body, choice));

    expect((await suggest(rows(merchant(0)))).size).toBe(0);
  });

  it("leaves out a remembered category that is no longer active", async () => {
    env.current = {};
    remember(merchant(0), "archived");

    expect((await suggest(rows(merchant(0)))).size).toBe(0);
  });

  it("never gives an expense an income category, from memory or from the AI", async () => {
    remember(merchant(0), "salary");
    stubService(async (body) =>
      reply(body, { categoryId: "salary", subcategoryId: null }),
    );

    expect((await suggest(rows(merchant(0), merchant(1)))).size).toBe(0);
  });
});
