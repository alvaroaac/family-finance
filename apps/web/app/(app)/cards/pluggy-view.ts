import { getServerEnv } from "@family-finance/config";
import {
  listPluggyConnections,
  type AppSupabaseClient,
} from "@family-finance/db";
import { HOUSEHOLD_TIME_ZONE } from "@family-finance/domain";

import {
  listPluggyConflicts,
  type ConflictItem,
} from "../../../lib/pluggy/sync";

type CardOption = { id: string; name: string };

export type PluggyConnectionView = {
  id: string;
  cardName: string;
  bankName: string;
  /** False until the first real sync, which needs a preview before it. */
  active: boolean;
  reconnect: boolean;
  lastSyncedAt: string | null;
  bankUpdatedAt: string | null;
  conflicts: ConflictItem[];
};

export type PluggyView = {
  connections: PluggyConnectionView[];
  /** Cards that can still be connected. */
  freeCards: CardOption[];
};

const CONSENT_WARNING_MS = 7 * 24 * 60 * 60 * 1000;

const TIMESTAMP_FORMAT = new Intl.DateTimeFormat("pt-BR", {
  timeZone: HOUSEHOLD_TIME_ZONE,
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

function formatTimestamp(iso: string | null): string | null {
  return iso === null ? null : TIMESTAMP_FORMAT.format(new Date(iso));
}

/** The same rule the Pluggy actions apply. An invalid environment means no sync. */
function isSyncAvailable(householdId: string): boolean {
  try {
    const env = getServerEnv();
    return (
      env.PLUGGY_CLIENT_ID !== undefined &&
      env.PLUGGY_CLIENT_SECRET !== undefined &&
      env.PLUGGY_HOUSEHOLD_ID === householdId
    );
  } catch {
    return false;
  }
}

/**
 * Data for the sync panel of /cards, read only from the database. Null when
 * sync is not available to this household, and then the panel is not rendered.
 */
export async function loadPluggyView(
  client: AppSupabaseClient,
  householdId: string,
  cards: CardOption[],
  now: Date = new Date(),
): Promise<PluggyView | null> {
  if (!isSyncAvailable(householdId)) return null;

  const rows = await listPluggyConnections(client, householdId);
  const connections = await Promise.all(
    rows.map(async ({ connection, creditCardId }) => ({
      id: connection.id,
      cardName:
        cards.find((card) => card.id === creditCardId)?.name ?? "cartão",
      bankName: connection.bank_name,
      active: connection.activated_at !== null,
      reconnect:
        connection.last_error === "RECONNECT" ||
        (connection.consent_expires_at !== null &&
          Date.parse(connection.consent_expires_at) - now.getTime() <=
            CONSENT_WARNING_MS),
      lastSyncedAt: formatTimestamp(connection.last_synced_at),
      bankUpdatedAt: formatTimestamp(connection.bank_updated_at),
      conflicts: await listPluggyConflicts(client, householdId, connection.id),
    })),
  );
  const connected = new Set(rows.map((row) => row.creditCardId));
  return {
    connections,
    freeCards: cards
      .filter((card) => !connected.has(card.id))
      .map(({ id, name }) => ({ id, name })),
  };
}
