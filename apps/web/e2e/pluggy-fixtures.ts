/**
 * Two households for the sync scenario, seeded before Next starts because the
 * server is told which one may sync (PLUGGY_HOUSEHOLD_ID).
 */
import { localAdminClient } from "./local-db";
import { E2E_PASSWORD } from "./local-env";

async function insert(table: string, row: Record<string, unknown>) {
  const { data, error } = await localAdminClient()
    .from(table)
    .insert(row)
    .select()
    .single();
  if (error) throw error;
  return data;
}

async function seedHousehold(name: string, email: string, cardName: string) {
  const { data, error } = await localAdminClient().auth.admin.createUser({
    email,
    password: E2E_PASSWORD,
    email_confirm: true,
  });
  if (error) throw error;
  const household = await insert("households", { name });
  await insert("household_members", {
    household_id: household.id,
    user_id: data.user.id,
    display_name: name,
  });
  const card = await insert("credit_cards", {
    household_id: household.id,
    name: cardName,
    // No closing day, so the open fatura is always the current month.
    closing_day: null,
    due_day: 5,
  });
  return {
    email,
    userId: data.user.id,
    householdId: household.id as string,
    cardId: card.id as string,
    cardName,
  };
}

export async function seedPluggyFixtures() {
  return {
    sync: await seedHousehold(
      "Casa Pluggy",
      "pluggy@family-finance.test",
      "Cartão Pluggy E2E",
    ),
    other: await seedHousehold(
      "Casa Vizinha",
      "vizinha@family-finance.test",
      "Cartão Vizinha E2E",
    ),
  };
}

export type PluggyFixture = Awaited<ReturnType<typeof seedPluggyFixtures>>;
