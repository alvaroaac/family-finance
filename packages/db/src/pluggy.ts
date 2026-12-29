import { fetchAllRows, type AppSupabaseClient } from "./repositories.js";
import type { Database, PluggyRecordRow } from "./types.js";

type Functions = Database["public"]["Functions"];

export async function getPluggyCard(
  client: AppSupabaseClient,
  householdId: string,
  cardId: string,
) {
  const { data, error } = await client
    .from("credit_cards")
    .select("*")
    .eq("household_id", householdId)
    .eq("id", cardId)
    .single();
  if (error || !data) throw new Error("Invalid card");
  return data;
}

export async function getPluggyConnection(
  client: AppSupabaseClient,
  householdId: string,
  connectionId: string,
) {
  const [connection, account] = await Promise.all([
    client
      .from("pluggy_connections")
      .select("*")
      .eq("household_id", householdId)
      .eq("id", connectionId)
      .single(),
    client
      .from("pluggy_accounts")
      .select("*")
      .eq("household_id", householdId)
      .eq("connection_id", connectionId)
      .single(),
  ]);
  if (
    connection.error ||
    account.error ||
    !connection.data ||
    !account.data?.credit_card_id
  )
    throw new Error("Invalid connection");
  const card = await getPluggyCard(
    client,
    householdId,
    account.data.credit_card_id,
  );
  return { connection: connection.data, account: account.data, card };
}

/** The household's card connections, oldest first, each with its card's ID. */
export async function listPluggyConnections(
  client: AppSupabaseClient,
  householdId: string,
) {
  const [connections, accounts] = await Promise.all([
    client
      .from("pluggy_connections")
      .select("*")
      .eq("household_id", householdId)
      .order("created_at"),
    client.from("pluggy_accounts").select("*").eq("household_id", householdId),
  ]);
  if (connections.error || accounts.error)
    throw new Error("Failed to list Pluggy connections");
  const cardIds = new Map(
    accounts.data.map((a) => [a.connection_id, a.credit_card_id]),
  );
  return connections.data.flatMap((connection) => {
    const creditCardId = cardIds.get(connection.id);
    return creditCardId ? [{ connection, creditCardId }] : [];
  });
}

export function getPluggyRecords(
  client: AppSupabaseClient,
  householdId: string,
  accountId: string,
) {
  return fetchAllRows<PluggyRecordRow>("getPluggyRecords", (from, to) =>
    client
      .from("pluggy_records")
      .select("*")
      .eq("household_id", householdId)
      .eq("pluggy_account_id", accountId)
      .order("id")
      .range(from, to),
  );
}

export async function getPluggyCardRows(
  client: AppSupabaseClient,
  householdId: string,
  cardId: string,
  accountId: string,
  since: string,
) {
  const [transactions, groups, installments, otherLinks] = await Promise.all([
    fetchAllRows("Pluggy transactions", (from, to) =>
      client
        .from("transactions")
        .select("*")
        .eq("household_id", householdId)
        .eq("credit_card_id", cardId)
        .gte("occurred_on", since)
        .order("id")
        .range(from, to),
    ),
    fetchAllRows("Pluggy plans", (from, to) =>
      client
        .from("installment_groups")
        .select("*")
        .eq("household_id", householdId)
        .eq("credit_card_id", cardId)
        .order("id")
        .range(from, to),
    ),
    fetchAllRows("Pluggy parcels", (from, to) =>
      client
        .from("installments")
        .select("*")
        .eq("household_id", householdId)
        .eq("credit_card_id", cardId)
        .order("id")
        .range(from, to),
    ),
    // A user can move a linked purchase to a different card. Its original
    // record still owns the link, but only that account may reconcile it.
    fetchAllRows("Other Pluggy links", (from, to) =>
      client
        .from("pluggy_records")
        .select("transaction_id, installment_id")
        .eq("household_id", householdId)
        .neq("pluggy_account_id", accountId)
        .eq("state", "linked")
        .order("id")
        .range(from, to),
    ),
  ]);
  return { transactions, groups, installments, otherLinks };
}

export function getPluggyImportClaims(
  client: AppSupabaseClient,
  householdId: string,
) {
  return fetchAllRows("Pluggy claims", (from, to) =>
    client
      .from("import_item_claims")
      .select("transaction_id, installment_group_id")
      .eq("household_id", householdId)
      .order("id")
      .range(from, to),
  );
}

export async function connectPluggy(
  client: AppSupabaseClient,
  args: Functions["pluggy_connect"]["Args"],
) {
  const { data, error } = await client.rpc("pluggy_connect", args);
  if (error || !data)
    throw new Error("Pluggy connection failed", { cause: error?.code });
  return data;
}

export async function beginPluggySync(
  client: AppSupabaseClient,
  connectionId: string,
) {
  const { data, error } = await client.rpc("pluggy_begin_sync", {
    target_connection_id: connectionId,
  });
  if (error) throw new Error("Pluggy lock failed", { cause: error?.code });
  return data;
}

export async function applyPluggySync(
  client: AppSupabaseClient,
  connectionId: string,
  runId: string,
  payload: Functions["pluggy_apply_sync"]["Args"]["payload"],
) {
  const { data, error } = await client.rpc("pluggy_apply_sync", {
    target_connection_id: connectionId,
    target_run_id: runId,
    payload,
  });
  if (error || !data)
    throw new Error("Pluggy apply failed", { cause: error?.code });
  return data;
}

export async function failPluggySync(
  client: AppSupabaseClient,
  connectionId: string,
  runId: string,
  code: string,
) {
  const { error } = await client.rpc("pluggy_fail_sync", {
    target_connection_id: connectionId,
    target_run_id: runId,
    error_code: code,
  });
  if (error) throw new Error("Pluggy release failed", { cause: error?.code });
}

export async function verifyPluggyRecords(
  client: AppSupabaseClient,
  householdId: string,
  recordIds: string[],
  source: "user" | "ofx",
) {
  const ids = [...new Set(recordIds)];
  // Keep PostgREST's IN filter short, even for a long plan.
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    const rows = await fetchAllRows("Pluggy verification", (from, to) =>
      client
        .from("pluggy_records")
        .select("id")
        .eq("household_id", householdId)
        .in("id", batch)
        .order("id")
        .range(from, to),
    );
    if (rows.length !== batch.length) throw new Error("Invalid records");
  }
  const { data, error } = await client.rpc("pluggy_verify_records", {
    target_household_id: householdId,
    record_ids: ids,
    source,
  });
  if (error) throw new Error("Pluggy verification failed");
  return data;
}

/** Returns false when an imported bill still refers to the purchase. */
export async function deletePluggyPlan(
  client: AppSupabaseClient,
  householdId: string,
  groupId: string,
): Promise<boolean> {
  const group = await client
    .from("installment_groups")
    .select("id")
    .eq("household_id", householdId)
    .eq("id", groupId)
    .single();
  if (group.error || !group.data) throw new Error("Invalid group");
  const { error } = await client.rpc("pluggy_delete_plan", {
    target_household_id: householdId,
    target_group_id: groupId,
  });
  if (error?.code === "23503") return false;
  if (error) throw new Error("Pluggy deletion failed");
  return true;
}

/** Match the app's invoice attribution, even when a bank date or month differs. */
export async function getPluggyBillEntries(
  client: AppSupabaseClient,
  householdId: string,
  cardId: string,
  accountId: string,
  month: string,
) {
  const [transactions, parcels, groups, links] = await Promise.all([
    fetchAllRows("Pluggy bill transactions", (from, to) =>
      client
        .from("transactions")
        .select("id, kind, amount_cents, occurred_on, description")
        .eq("household_id", householdId)
        .eq("credit_card_id", cardId)
        .eq("invoice_month", month)
        .is("installment_id", null)
        .order("id")
        .range(from, to),
    ),
    fetchAllRows("Pluggy bill parcels", (from, to) =>
      client
        .from("installments")
        .select(
          "id, installment_group_id, number, installment_count, amount_cents, description",
        )
        .eq("household_id", householdId)
        .eq("credit_card_id", cardId)
        .eq("due_month", month)
        .order("id")
        .range(from, to),
    ),
    fetchAllRows("Pluggy bill purchase dates", (from, to) =>
      client
        .from("installment_groups")
        .select("id, purchased_on")
        .eq("household_id", householdId)
        .eq("credit_card_id", cardId)
        .order("id")
        .range(from, to),
    ),
    fetchAllRows("Pluggy bill links", (from, to) =>
      client
        .from("pluggy_records")
        .select("id, transaction_id, installment_id")
        .eq("household_id", householdId)
        .eq("pluggy_account_id", accountId)
        .eq("state", "linked")
        .is("verified_at", null)
        .order("id")
        .range(from, to),
    ),
  ]);

  // Only unverified links need record IDs. Each link column is unique,
  // but a transaction and a parcel can have the same ID.
  const byTransaction = new Map(links.map((r) => [r.transaction_id, [r.id]]));
  const byParcel = new Map(links.map((r) => [r.installment_id, [r.id]]));
  const dates = new Map(groups.map((g) => [g.id, g.purchased_on]));
  return [
    ...transactions.flatMap((t) => {
      if (t.kind === "transfer") return [];
      return [
        {
          id: t.id,
          kind: t.kind,
          amountCents: t.amount_cents,
          occurredOn: t.occurred_on,
          description: t.description,
          recordIds: byTransaction.get(t.id) ?? [],
        },
      ];
    }),
    ...parcels.map((p) => {
      const occurredOn = dates.get(p.installment_group_id);
      if (!occurredOn) throw new Error("Missing bill purchase");
      return {
        id: p.id,
        kind: "expense" as const,
        amountCents: p.amount_cents,
        occurredOn,
        description: p.description,
        installment: { number: p.number, count: p.installment_count },
        recordIds: byParcel.get(p.id) ?? [],
      };
    }),
  ];
}
