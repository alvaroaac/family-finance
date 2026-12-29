"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getServerEnv } from "@family-finance/config";
import {
  deletePluggyPlan,
  findHouseholdIdForCurrentUser,
  getCardBillOverview,
  getPluggyBillEntries,
  getPluggyConnection,
  verifyPluggyRecords,
} from "@family-finance/db";
import { addMonthsYm, currentHouseholdDate } from "@family-finance/domain";
import { decodeOfx, nubankOfxAdapter } from "@family-finance/importers";
import {
  checkOfx,
  MAX_OFX_BYTES,
  OFX_CHECK_ERROR,
  OFX_PERIOD_ERROR,
  OFX_READ_ERROR,
} from "../../../lib/pluggy/ofx-check";
import { requireAuthorizedUser } from "../../../lib/auth";
import {
  connectCard,
  PluggySyncError,
  previewSync,
  resolveConflicts,
  runSync,
  type ConflictDecision,
  type SyncPreview,
  type SyncSummary,
} from "../../../lib/pluggy/sync";
import type { CardBillActionState } from "./actions";

export type {
  SyncPreview,
  SyncSummary,
  ConflictItem,
} from "../../../lib/pluggy/sync";
export type { SyncInfo } from "@family-finance/db";
export type ActionState = CardBillActionState;
export type Result<T> = { ok: true; value: T } | { ok: false; message: string };

const previousState = z.union([
  z.object({ status: z.literal("idle") }),
  z.object({ status: z.enum(["success", "error"]), message: z.string() }),
]);
const id = z.string().uuid();
const item = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9_-]+$/);
const choices = z
  .array(
    z
      .object({
        key: z.string().regex(/\S/),
        action: z.enum(["link", "keep", "delete"]),
        candidate: z
          .object({ type: z.enum(["transaction", "plan", "convert"]), id })
          .strict()
          .optional(),
      })
      .strict(),
  )
  .nonempty();

async function authorizedContext() {
  const member = await requireAuthorizedUser();
  const { createServerSupabaseClient } = await import("../../../lib/supabase");
  const client = await createServerSupabaseClient();
  const {
    data: { user },
    error,
  } = await client.auth.getUser();
  const householdId = await findHouseholdIdForCurrentUser(client);
  const {
    PLUGGY_CLIENT_ID: clientId,
    PLUGGY_CLIENT_SECRET: clientSecret,
    PLUGGY_HOUSEHOLD_ID: allowed,
  } = getServerEnv();
  if (
    error ||
    !user ||
    user.id !== member.userId ||
    !householdId ||
    householdId !== member.householdId ||
    !clientId ||
    !clientSecret ||
    householdId !== allowed
  )
    throw new Error("Unavailable");
  return { client, householdId, actorUserId: user.id, clientId, clientSecret };
}

async function execute<T>(
  fallback: string,
  work: (context: Awaited<ReturnType<typeof authorizedContext>>) => Promise<T>,
  write = true,
): Promise<Result<T>> {
  try {
    const value = await work(await authorizedContext());
    if (write) {
      revalidatePath("/cards");
      revalidatePath("/resumo");
      revalidatePath("/dashboard");
      revalidatePath("/transactions");
    }
    return { ok: true, value };
  } catch (error) {
    if (error instanceof OfxCheckError)
      return { ok: false, message: error.message };
    // Name only: other messages could carry bank or household data.
    console.error(
      "[web] pluggy action failed:",
      error instanceof PluggySyncError ? error.code : (error as Error)?.name,
      // The database's error code, when there is one.
      (error as Error)?.cause ?? "",
      fallback,
    );
    return {
      ok: false,
      message: error instanceof PluggySyncError ? error.message : fallback,
    };
  }
}

function actionState(result: Result<unknown>, message: string): ActionState {
  return result.ok
    ? { status: "success", message }
    : { status: "error", message: result.message };
}

export async function connectPluggyAction(
  prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const result = await execute(
    "Não foi possível conectar o cartão.",
    async (context) => {
      previousState.parse(prev);
      const fields = z.instanceof(FormData).parse(formData);
      const itemId = item.safeParse(fields.get("itemId"));
      if (!itemId.success) throw new PluggySyncError("INVALID_ITEM");
      await connectCard(
        context,
        itemId.data,
        id.parse(fields.get("creditCardId")),
      );
    },
  );
  return actionState(result, "Cartão conectado.");
}

export async function previewPluggySyncAction(
  connectionId: string,
): Promise<Result<SyncPreview>> {
  return execute(
    "Não foi possível gerar a prévia da sincronização.",
    (context) => previewSync(context, id.parse(connectionId)),
    false,
  );
}

export async function runPluggySyncAction(
  connectionId: string,
): Promise<Result<SyncSummary>> {
  return execute("Não foi possível sincronizar o cartão.", (context) =>
    runSync(context, id.parse(connectionId)),
  );
}

export async function resolvePluggyConflictsAction(
  connectionId: string,
  decisions: ConflictDecision[],
): Promise<Result<{ resolved: number }>> {
  return execute("Não foi possível resolver os conflitos.", (context) =>
    resolveConflicts(context, id.parse(connectionId), choices.parse(decisions)),
  );
}

export async function confirmSyncedEntryAction(
  recordIds: string[],
): Promise<ActionState> {
  const result = await execute(
    "Não foi possível confirmar o lançamento.",
    async ({ client, householdId }) => {
      await verifyPluggyRecords(
        client,
        householdId,
        z.array(id).nonempty().parse(recordIds),
        "user",
      );
    },
  );
  return actionState(result, "Lançamento confirmado.");
}

export async function deleteSyncedPlanAction(
  groupId: string,
): Promise<ActionState> {
  const result = await execute(
    "Não foi possível excluir a compra.",
    async ({ client, householdId }) => {
      if (!(await deletePluggyPlan(client, householdId, id.parse(groupId))))
        throw new PluggySyncError("IMPORTED_PLAN");
    },
  );
  return actionState(result, "Compra excluída.");
}

class OfxCheckError extends Error {}

const ofxFile = z
  .instanceof(File)
  .refine(
    (file) =>
      file.size > 0 &&
      file.size <= MAX_OFX_BYTES &&
      file.name.toLowerCase().endsWith(".ofx") &&
      [
        "",
        "application/x-ofx",
        "application/ofx",
        "application/vnd.intu.qfx",
        "application/octet-stream",
        "text/plain",
        "text/ofx",
        "application/xml",
        "text/xml",
      ].includes(file.type),
  );

async function readOfx(file: File, billMonth: string) {
  let parsed;
  try {
    const bytes = new Uint8Array(await ofxFile.parse(file).arrayBuffer());
    if (!bytes.includes(0)) {
      parsed = await nubankOfxAdapter.parse(decodeOfx(bytes));
    }
  } catch {
    // File and parser exceptions can contain private data.
  }
  if (!parsed?.statement || parsed.errors.length || !parsed.rows.length)
    throw new OfxCheckError(OFX_READ_ERROR);
  // The bank's period ends when the bill closes or around its due date.
  const { referenceMonth } = parsed.statement;
  if (![billMonth, addMonthsYm(billMonth, 1)].includes(referenceMonth))
    throw new OfxCheckError(OFX_PERIOD_ERROR);
  return parsed.rows;
}

function billReport(result: ReturnType<typeof checkOfx>) {
  return {
    matched: result.matched.length,
    onlyInBank: result.onlyInBank.map(
      ({ description, occurredOn, amount }) => ({
        description,
        occurredOn,
        amountCents: amount.cents,
      }),
    ),
    onlyInApp: result.onlyInApp.map(
      ({ description, occurredOn, amountCents }) => ({
        description,
        occurredOn,
        amountCents,
      }),
    ),
    differentAmount: result.differentAmount.map(({ bank, app }) => ({
      description: bank.description,
      occurredOn: bank.occurredOn,
      bankAmountCents: bank.amount.cents,
      appAmountCents: app.amountCents,
    })),
  };
}

export type OfxCheckResult = ReturnType<typeof billReport>;

export async function checkClosedBillAction(
  connectionId: string,
  billMonth: string,
  file: File,
): Promise<Result<OfxCheckResult>> {
  return execute(OFX_CHECK_ERROR, async ({ client, householdId }) => {
    const month = z
      .string()
      .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
      .parse(billMonth);
    const { card, account } = await getPluggyConnection(
      client,
      householdId,
      id.parse(connectionId),
    );
    const bills = await getCardBillOverview(
      client,
      householdId,
      month,
      currentHouseholdDate(),
    );
    const bill = bills.find((b) => b.card.id === card.id);
    if (!bill) throw new Error("Missing bill");
    if (!bill.summary.closed)
      throw new OfxCheckError("Só dá para conferir uma fatura fechada.");

    const rows = await readOfx(file, month);
    const entries = await getPluggyBillEntries(
      client,
      householdId,
      card.id,
      account.pluggy_account_id,
      month,
    );
    const result = checkOfx(rows, entries);
    const ids = result.matched.flatMap(({ app }) => app.recordIds);
    if (ids.length) await verifyPluggyRecords(client, householdId, ids, "ofx");
    return billReport(result);
  });
}
