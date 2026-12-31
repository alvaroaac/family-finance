import { z } from "zod";

import {
  chunkAiSuggestionItems,
  planCategorizationBatch,
  validChoice,
  type AiSuggestionRequestItem,
  type CategorizationImportSource,
  type CategorizationMemoryEntry,
  type CategoryCatalog,
  type SourceCategoryMapping,
} from "@family-finance/categorization";
import { getServerEnv } from "@family-finance/config";
import { currentHouseholdDate } from "@family-finance/domain";
import {
  findCategoriesByHousehold,
  findSubcategoriesByCategory,
  listActiveCategorizationMemory,
  listSourceCategoryMappings,
  type AppSupabaseClient,
  type CategoryKind,
  type ImportSource as DbImportSource,
} from "@family-finance/db";

import { requestImportSuggestions } from "../app/(app)/imports/suggestion-client";

export const SOURCE_TO_DB: Record<CategorizationImportSource, DbImportSource> =
  {
    "minhas-financas": "minhas_financas_csv",
    nubank: "nubank_csv",
    "nubank-ofx": "nubank_ofx",
    "mercado-pago": "mercado_pago_pdf",
  };

const suggestionResponseSchema = z
  .object({
    version: z.literal(2),
    requestId: z.string().uuid(),
    outcome: z.enum(["success", "partial", "unavailable"]),
    providerRuns: z.array(z.unknown()).max(2),
    items: z
      .array(
        z
          .object({
            key: z.string().min(1).max(200),
            candidates: z
              .array(
                z
                  .object({
                    categoryId: z.string(),
                    subcategoryId: z.string().nullable(),
                    confidence: z.number().min(0).max(1),
                    explanation: z.string().max(500),
                    provider: z.enum(["jev", "codex", "paid_fallback"]),
                  })
                  .strict(),
              )
              .max(3),
            proposedTaxonomyChange: z
              .object({
                kind: z.enum(["category", "subcategory"]),
                categoryName: z.string().min(1).max(100),
                subcategoryName: z.string().max(100).nullable(),
                explanation: z.string().max(500),
                provider: z.enum(["jev", "codex", "paid_fallback"]),
              })
              .strict()
              .nullable(),
          })
          .strict(),
      )
      .max(50),
    unresolvedKeys: z.array(z.string().min(1).max(200)).max(50),
  })
  .strict();

export type SuggestionResponse = z.infer<typeof suggestionResponseSchema>;

/**
 * The household's active catalogue and learned memory. Source-label mappings are
 * loaded only for rows that come from an imported file.
 */
export async function loadCategorization(
  client: AppSupabaseClient,
  householdId: string,
  source?: CategorizationImportSource,
  kind?: CategoryKind,
) {
  const [allCategories, memoryRows, sourceMappingRows] = await Promise.all([
    findCategoriesByHousehold(client, householdId),
    listActiveCategorizationMemory(client, householdId),
    source === undefined
      ? []
      : listSourceCategoryMappings(client, householdId, SOURCE_TO_DB[source]),
  ]);
  const categories = allCategories.filter(
    (category) => kind === undefined || category.kind === kind,
  );
  const subcategories = (
    await Promise.all(
      categories.map((category) =>
        findSubcategoriesByCategory(client, householdId, category.id),
      ),
    )
  ).flat();
  const catalog: CategoryCatalog = {
    householdId,
    categories: categories.map(({ id, name }) => ({ id, name })),
    subcategories: subcategories.map((item) => ({
      id: item.id,
      categoryId: item.category_id,
      name: item.name,
    })),
  };
  const memoryEntries: CategorizationMemoryEntry[] = memoryRows.map((row) => ({
    id: row.id,
    householdId: row.household_id,
    pattern: row.pattern,
    categoryId: row.category_id,
    subcategoryId: row.subcategory_id,
    confidence: row.confidence ?? 0.95,
    explanation: row.explanation ?? "Correção confirmada anteriormente.",
    isActive: row.is_active,
    ...(row.row_kind == null ? {} : { rowKind: row.row_kind }),
    ...(row.match_kind == null ? {} : { matchKind: row.match_kind }),
    ...(row.normalizer_version == null
      ? {}
      : { normalizerVersion: row.normalizer_version }),
  }));
  const sourceMappings: SourceCategoryMapping[] =
    source === undefined
      ? []
      : sourceMappingRows.map((row) => ({
          id: row.id,
          householdId: row.household_id,
          source,
          sourceLabel: row.normalized_label,
          normalizedSourceLabel: row.normalized_label,
          rowKind: row.row_kind,
          categoryId: row.category_id,
          subcategoryId: row.subcategory_id,
          suppress: row.suppress,
          isActive: row.is_active,
        }));
  return {
    categories,
    subcategories,
    catalog,
    memoryEntries,
    sourceMappings,
  };
}

/** One signed request to the suggestion service. Throws on any failure. */
export async function requestSuggestionChunk(args: {
  baseUrl: string;
  secret: string;
  householdId: string;
  actorUserId: string;
  budgetKey: string;
  catalog: CategoryCatalog;
  items: AiSuggestionRequestItem[];
  timeoutMs?: number;
}): Promise<SuggestionResponse> {
  const raw = await requestImportSuggestions({
    baseUrl: args.baseUrl,
    secret: args.secret,
    timeoutMs: args.timeoutMs,
    body: {
      version: 2,
      requestId: crypto.randomUUID(),
      scopeKey: args.householdId,
      budgetKey: args.budgetKey,
      actorUserId: args.actorUserId,
      catalog: {
        categories: args.catalog.categories,
        subcategories: args.catalog.subcategories,
      },
      items: args.items.map((item) => ({
        key: item.requestKey,
        description: item.description,
        amountCents: item.amountCents ?? 1,
        occurredOn: item.occurredOn ?? currentHouseholdDate(),
        merchantKey: item.merchantKey || undefined,
      })),
    },
  });
  return suggestionResponseSchema.parse(raw);
}

type CategoryChoice = { categoryId: string; subcategoryId: string | null };

type Categorization = Pick<
  Awaited<ReturnType<typeof loadCategorization>>,
  "catalog" | "memoryEntries"
>;

/**
 * Best-effort categories for expense rows, keyed by row key. Rows without a
 * usable suggestion are absent. `deadlineMs` is an epoch timestamp.
 */
export async function suggestCategories(input: {
  categorization: Categorization;
  householdId: string;
  actorUserId: string;
  budgetKey: string;
  rows: {
    key: string;
    description: string;
    amountCents: number;
    occurredOn: string;
  }[];
  deadlineMs: number;
}): Promise<Map<string, CategoryChoice>> {
  const { householdId, actorUserId, budgetKey, deadlineMs } = input;
  const { catalog, memoryEntries } = input.categorization;
  const plan = planCategorizationBatch(
    input.rows.map(({ key, ...row }) => ({
      ...row,
      rowKey: key,
      householdId,
      kind: "expense" as const,
    })),
    { catalog, memoryEntries, rulesVersion: "default-v1" },
  );

  const aiChoices = new Map<string, CategoryChoice>();
  const env = getServerEnv();
  const baseUrl = env.IMPORT_SUGGESTION_URL;
  const secret = env.IMPORT_SUGGESTION_SHARED_SECRET;
  if (baseUrl !== undefined && secret !== undefined) {
    // The plan caps AI items at two chunks, so at most two requests run at once.
    await Promise.all(
      chunkAiSuggestionItems(plan.aiItems).map(async (items) => {
        const timeoutMs = deadlineMs - Date.now();
        if (timeoutMs <= 0) return;
        try {
          const response = await requestSuggestionChunk({
            baseUrl,
            secret,
            householdId,
            actorUserId,
            budgetKey,
            catalog,
            items,
            timeoutMs,
          });
          for (const item of response.items) {
            const best = item.candidates[0];
            if (best === undefined) continue;
            const choice = validChoice(
              catalog,
              best.categoryId,
              best.subcategoryId,
            );
            if (choice === null) continue;
            aiChoices.set(item.key, {
              categoryId: choice.categoryId,
              subcategoryId: choice.subcategoryId ?? null,
            });
          }
        } catch {
          // Suggestions are optional: these rows stay uncategorised.
        }
      }),
    );
  }

  const suggestions = new Map<string, CategoryChoice>();
  for (const row of plan.rows) {
    const choice =
      row.selection ??
      (row.aiRequestKey === undefined
        ? undefined
        : aiChoices.get(row.aiRequestKey));
    if (choice === undefined) continue;
    suggestions.set(row.rowKey, {
      categoryId: choice.categoryId,
      subcategoryId: choice.subcategoryId ?? null,
    });
  }
  return suggestions;
}
