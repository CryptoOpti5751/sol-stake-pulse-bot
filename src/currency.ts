import { promises as fs } from "node:fs";
import path from "node:path";

const DATA_DIR = process.env.WALLET_DATA_DIR?.trim() || path.join(process.cwd(), "data");
const STORE_PATH = path.join(DATA_DIR, "currency.json");

/** Default fiat when a user has not set a preference. */
export const DEFAULT_FIAT = "usd";

type CurrencyStore = Record<string, string>;

let writeQueue: Promise<void> = Promise.resolve();

function userKey(telegramUserId: number): string {
  return String(telegramUserId);
}

function normalizeCode(code: string): string {
  return code.trim().toLowerCase();
}

async function ensureStore(): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    await fs.access(STORE_PATH);
  } catch {
    await fs.writeFile(STORE_PATH, "{}\n", "utf8");
  }
}

async function readStore(): Promise<CurrencyStore> {
  await ensureStore();
  const raw = await fs.readFile(STORE_PATH, "utf8");
  if (!raw.trim()) {
    return {};
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Currency store is corrupt; expected a JSON object");
  }
  const store: CurrencyStore = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof value === "string" && value.trim()) {
      store[key] = normalizeCode(value);
    }
  }
  return store;
}

async function writeStore(store: CurrencyStore): Promise<void> {
  await ensureStore();
  const tmpPath = `${STORE_PATH}.${process.pid}.tmp`;
  await fs.writeFile(tmpPath, `${JSON.stringify(store, null, 2)}\n`, "utf8");
  await fs.rename(tmpPath, STORE_PATH);
}

function withStoreLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(fn, fn);
  writeQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Preferred fiat vs-currency for this Telegram user (defaults to USD). */
export async function getUserCurrency(telegramUserId: number): Promise<string> {
  const store = await readStore();
  return store[userKey(telegramUserId)] ?? DEFAULT_FIAT;
}

/**
 * Persist a fiat preference. Caller must validate `code` against CoinGecko
 * `/simple/supported_vs_currencies` first.
 */
export async function setUserCurrency(
  telegramUserId: number,
  code: string,
): Promise<string> {
  const normalized = normalizeCode(code);
  if (!normalized) {
    throw new Error("Currency code is empty");
  }

  return withStoreLock(async () => {
    const store = await readStore();
    store[userKey(telegramUserId)] = normalized;
    await writeStore(store);
    return normalized;
  });
}

/** Drop this user's fiat preference (next reads fall back to USD). */
export async function clearUserCurrency(telegramUserId: number): Promise<boolean> {
  return withStoreLock(async () => {
    const store = await readStore();
    const key = userKey(telegramUserId);
    if (!(key in store)) {
      return false;
    }
    delete store[key];
    await writeStore(store);
    return true;
  });
}
