/**
 * @family-finance/db
 *
 * Supabase client creation, hand-written database types, and RLS-aware
 * repository functions named around domain concepts. All write paths are
 * scoped by `household_id` and protected by the RLS policies defined in
 * `supabase/migrations/0001_initial_schema.sql`.
 */

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { createHmac } from "node:crypto";
import type { AppSupabaseClient } from "./repositories.js";
import type { Database } from "./types.js";

export type DatabaseClientConfig = {
  supabaseUrl: string;
  supabaseAnonKey: string;
};

/**
 * Create a typed Supabase client for the Family Finance schema. The caller is
 * responsible for attaching the authenticated user's session so RLS applies;
 * an anonymous client only sees what the anon policies allow (nothing, here).
 */
export function createDatabaseClient(
  config: DatabaseClientConfig,
): SupabaseClient<Database> {
  return createClient<Database>(config.supabaseUrl, config.supabaseAnonKey);
}

export type ServiceRoleClientConfig = {
  supabaseUrl: string;
  serviceRoleKey: string;
};

/**
 * Create a typed Supabase client that authenticates with the SERVICE ROLE key,
 * bypassing RLS entirely. For the bot process ONLY — never the web app: the
 * web's data access stays behind user sessions + RLS. Session persistence and
 * token refresh are disabled because this is a headless server client with a
 * static key, not a user session.
 */
export function createServiceRoleClient(
  config: ServiceRoleClientConfig,
): SupabaseClient<Database> {
  return createClient<Database>(config.supabaseUrl, config.serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export type MemberClientConfig = {
  supabaseUrl: string;
  anonKey: string;
  jwtSecret: string;
  userId: string;
  ttlSeconds?: number;
};

function signMemberToken(
  userId: string,
  jwtSecret: string,
  ttlSeconds: number,
): string {
  const header = Buffer.from(
    JSON.stringify({ alg: "HS256", typ: "JWT" }),
  ).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      sub: userId,
      role: "authenticated",
      aud: "authenticated",
      exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    }),
  ).toString("base64url");
  const signature = createHmac("sha256", jwtSecret)
    .update(`${header}.${payload}`)
    .digest("base64url");
  return `${header}.${payload}.${signature}`;
}

/** Create a short-lived, RLS-scoped client for a resolved household member. */
export function createMemberClient(
  config: MemberClientConfig,
): AppSupabaseClient {
  const { supabaseUrl, anonKey, jwtSecret, userId, ttlSeconds = 300 } = config;
  let token = signMemberToken(userId, jwtSecret, ttlSeconds);

  return createClient<Database>(supabaseUrl, anonKey, {
    accessToken: async () => token,
    global: {
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        if (response.status !== 401) {
          return response;
        }
        const errorBody = await response.clone().text();
        if (
          !/\b(?:jwt|token)\b.*\bexpired\b|\bexpired\b.*\b(?:jwt|token)\b/i.test(
            errorBody,
          )
        ) {
          return response;
        }

        token = signMemberToken(userId, jwtSecret, ttlSeconds);
        const headers = new Headers(init?.headers);
        headers.set("Authorization", `Bearer ${token}`);
        return fetch(input, { ...init, headers });
      },
    },
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

// Database types (hand-written, static — no live connection required).
export type {
  Database,
  AccountKind,
  TransactionKind,
  ImportSource,
  ImportBatchStatus,
  ImportArtifactKind,
  ImportRowDisposition,
  CategorizationMemoryMatchKind,
  ResponsibilityScope,
  BotChannel,
  HouseholdRow,
  HouseholdMemberRow,
  TelegramLinkCodeRow,
  AccountRow,
  InvestmentBucketRow,
  CreditCardRow,
  CardBillClosureRow,
  CategoryKind,
  CategoryRow,
  SubcategoryRow,
  TransactionRow,
  TransactionInsert,
  InstallmentGroupRow,
  InstallmentRow,
  InstallmentGroupInsertPayload,
  InstallmentInsertPayload,
  MergeCategoryResult,
  ImportBatchRow,
  ImportBatchInsert,
  ConfirmImportBatchPayload,
  ConfirmImportRowPayload,
  ConfirmImportResult,
  ConfirmImportV2BatchPayload,
  ImportCategoryLearning,
  ConfirmImportV2Learning,
  ConfirmImportV2TransactionItem,
  ConfirmImportV2InstallmentItem,
  ConfirmImportV2AuditItem,
  ConfirmImportV2Item,
  ConfirmImportV2Result,
  ImportRowRow,
  ImportItemClaimRow,
  SourceCategoryMappingRow,
  SourceCategoryMappingInsert,
  CategorizationMemoryRow,
  CategorizationMemoryInsert,
  BotInteractionRow,
  BotInteractionInsert,
  BotConversationRow,
  BotConversationInsert,
  ObligationStatus,
  ObligationRow,
  ObligationInsert,
  MaterializeObligationPaymentResult,
  SettleCardBillResult,
} from "./types.js";

// Repository functions and pure mappers.
export type {
  AppSupabaseClient,
  PersistedTransaction,
  MonthlySummary,
  CardPressure,
  UpcomingInstallment,
  DashboardTransaction,
  RecentExpense,
  CardChargeSummary,
  TransactionFilters,
  TransactionListItem,
  InstallmentPurchaseListItem,
  TransactionLedgerItem,
  TransactionPage,
  TransactionLedgerPage,
  TransactionPatch,
  InstallmentGroupPatch,
  HouseholdMemberProfile,
  BotMemberIdentity,
  PersistedObligation,
  ObligationChanges,
  ObligationPaymentKey,
  ObligationsPressure,
  CurrentHousehold,
  CardBillPayment,
  CardBillClosure,
  CardBillOverview,
  CardFaturaPair,
} from "./repositories.js";
export {
  transactionInsertFromDraft,
  mapTransactionRow,
  mapTransactionListItem,
  monthDateRange,
  summarizeMonth,
  createTransaction,
  findCategoriesByHousehold,
  findSubcategoriesByCategory,
  getMonthlySummary,
  // Import batches (Task 5).
  findAccountsByHousehold,
  createImportBatch,
  confirmImport,
  confirmImportV2,
  reserveImportAiPaidItems,
  recordImportAiPaidResult,
  claimImportSuggestionNonce,
  findImportRowsByFileFingerprint,
  findImportBatchById,
  listImportRowsByBatchId,
  findTransactionsForInstrumentBetween,
  findManualExpensesBetween,
  findImportItemClaims,
  // Category cleanup + categorization memory (Task 6).
  findHouseholdIdForCurrentUser,
  getCurrentHousehold,
  listAllCategories,
  listAllSubcategories,
  archiveCategory,
  restoreCategory,
  restoreSubcategory,
  createCategory,
  createSubcategory,
  mergeCategory,
  listCategorizationMemory,
  listActiveCategorizationMemory,
  listSourceCategoryMappings,
  createCategorizationMemory,
  setCategorizationMemoryActive,
  // Bot interactions (auditing).
  createBotInteraction,
  // Accounts, investment buckets (caixinhas), credit cards (Task 9).
  accountInsert,
  investmentBucketInsert,
  creditCardInsert,
  installmentGroupInsertFromPlan,
  installmentInsertsFromPlan,
  installmentInsertPayloadsFromPlan,
  listAccounts,
  createAccount,
  updateAccount,
  deleteAccount,
  listInvestmentBuckets,
  createInvestmentBucket,
  renameInvestmentBucket,
  deleteInvestmentBucket,
  listCreditCards,
  createCreditCard,
  updateCreditCard,
  deleteCreditCard,
  createInstallmentPurchase,
  // Import-preview dedupe (Task 5).
  listInstallmentGroupsByHousehold,
  listInstallmentsByDueMonth,
  findCardChargesBetween,
  // Dashboard aggregation + reads (Task 10).
  currentMonth,
  summarizeCardPressure,
  mapUpcomingInstallment,
  mapDashboardTransaction,
  mapRecentExpense,
  needsReview,
  getCardPressure,
  getCardPressureForCard,
  findUpcomingInstallments,
  findRecentTransactions,
  findLatestExpenses,
  findPendingReviewTransactions,
  // Transações view + member profiles + caixinha balance + bot heartbeat
  // (v1.0 Task 2).
  transactionUpdateFromPatch,
  findTransactionsFiltered,
  findInstallmentPurchasesFiltered,
  findTransactionLedgerFiltered,
  updateTransaction,
  updateInstallmentGroup,
  deleteTransaction,
  listHouseholdMembers,
  updateHouseholdMember,
  updateInvestmentBucketBalance,
  BUCKET_USER_ERRORS,
  findLastBotInteraction,
  // Bot identity + persistent conversations (v1.0 Task 8).
  resolveTelegramMember,
  createTelegramLinkCode,
  redeemTelegramLinkCode,
  discardTelegramLinkCode,
  unlinkTelegram,
  loadBotConversation,
  saveBotConversation,
  deleteBotConversation,
  // Obligations (recurring fixed obligations — migration 0011).
  obligationInsertFromDraft,
  mapObligationRow,
  obligationUpdateFromChanges,
  obligationMonthYm,
  summarizeObligationsPressure,
  createObligation,
  listObligations,
  cancelObligation,
  updateObligation,
  materializeObligationPayment,
  listObligationPayments,
  deleteObligationPayment,
  getObligationsPressure,
  settleCardBill,
  CardBillSettlementError,
  findInstallmentPurchaseFirstDueMonth,
  reconcileLegacyCardBillPayment,
  findCardBillPayments,
  deleteCardBillPayment,
  findCardBillClosures,
  closeCardBill,
  reopenCardBill,
  setCardBillTotal,
  getCardBillCharges,
  getCardBillOverview,
  getCardFaturaPairs,
  planWithOpenFaturas,
} from "./repositories.js";

export type {
  PluggyRecordRow,
  PluggyAccountRow,
  PluggyConnectionRow,
} from "./types.js";
export type { SyncInfo } from "./repositories.js";
export {
  getPluggyCard,
  getPluggyConnection,
  listPluggyConnections,
  getPluggyRecords,
  getPluggyCardRows,
  getPluggyBillEntries,
  getPluggyImportClaims,
  connectPluggy,
  beginPluggySync,
  applyPluggySync,
  failPluggySync,
  verifyPluggyRecords,
  deletePluggyPlan,
} from "./pluggy.js";
