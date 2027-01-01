/** Fixed values shared by the fake Pluggy server, the seed and the spec. */
import { resolve } from "node:path";

export const PLUGGY_PORT = 3101;
export const PLUGGY_BASE_URL = `http://127.0.0.1:${PLUGGY_PORT}`;
export const PLUGGY_CLIENT_ID = "fake-pluggy-client-id";
export const PLUGGY_CLIENT_SECRET = "fake-pluggy-client-secret";
export const PLUGGY_API_KEY = "fake-pluggy-api-key";
export const PLUGGY_ITEM_ID = "fake-item-e2e";
export const PLUGGY_CARD_ACCOUNT_ID = "fake-card-account-e2e";

export const PLUGGY_FIXTURE_PATH = resolve(
  __dirname,
  "../test-results/pluggy-fixture.json",
);
