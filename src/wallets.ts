import { promises as fs } from "node:fs";
import path from "node:path";
import bs58 from "bs58";

const PUBKEY_BYTES = 32;
const DATA_DIR = process.env.WALLET_DATA_DIR?.trim() || path.join(process.cwd(), "data");
const STORE_PATH = path.join(DATA_DIR, "wallets.json");

type WalletStore = Record<string, string[]>;

let writeQueue: Promise<void> = Promise.resolve();

function userKey(telegramUserId: number): string {
  return String(telegramUserId);
}

async function ensureStore(): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    await fs.access(STORE_PATH);
  } catch {
    await fs.writeFile(STORE_PATH, "{}\n", "utf8");
  }
}

async function readStore(): Promise<WalletStore> {
  await ensureStore();
  const raw = await fs.readFile(STORE_PATH, "utf8");
  if (!raw.trim()) {
    return {};
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Wallet store is corrupt; expected a JSON object");
  }
  const store: WalletStore = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) {
      store[key] = value;
    }
  }
  return store;
}

async function writeStore(store: WalletStore): Promise<void> {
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

/** True when `address` is a base58-encoded 32-byte Solana pubkey. */
export function isValidSolanaAddress(address: string): boolean {
  const trimmed = address.trim();
  if (!trimmed) {
    return false;
  }
  try {
    return bs58.decode(trimmed).length === PUBKEY_BYTES;
  } catch {
    return false;
  }
}

export async function listWallets(telegramUserId: number): Promise<string[]> {
  const store = await readStore();
  return [...(store[userKey(telegramUserId)] ?? [])];
}

/** All Telegram users who currently have at least one tracked wallet. */
export async function listUsersWithWallets(): Promise<number[]> {
  const store = await readStore();
  const userIds: number[] = [];
  for (const [key, wallets] of Object.entries(store)) {
    if (wallets.length === 0) {
      continue;
    }
    const id = Number(key);
    if (Number.isInteger(id) && id > 0) {
      userIds.push(id);
    }
  }
  return userIds.sort((a, b) => a - b);
}

export async function addWallet(
  telegramUserId: number,
  address: string,
): Promise<"added" | "exists" | "invalid"> {
  const trimmed = address.trim();
  if (!isValidSolanaAddress(trimmed)) {
    return "invalid";
  }

  return withStoreLock(async () => {
    const store = await readStore();
    const key = userKey(telegramUserId);
    const current = store[key] ?? [];
    if (current.includes(trimmed)) {
      return "exists";
    }
    store[key] = [...current, trimmed];
    await writeStore(store);
    return "added";
  });
}

export async function removeWallet(
  telegramUserId: number,
  address: string,
): Promise<"removed" | "missing" | "invalid"> {
  const trimmed = address.trim();
  if (!isValidSolanaAddress(trimmed)) {
    return "invalid";
  }

  return withStoreLock(async () => {
    const store = await readStore();
    const key = userKey(telegramUserId);
    const current = store[key] ?? [];
    if (!current.includes(trimmed)) {
      return "missing";
    }
    const next = current.filter((item) => item !== trimmed);
    if (next.length === 0) {
      delete store[key];
    } else {
      store[key] = next;
    }
    await writeStore(store);
    return "removed";
  });
}

/** Remove every tracked wallet for this Telegram user. Returns how many were stored. */
export async function clearWallets(telegramUserId: number): Promise<number> {
  return withStoreLock(async () => {
    const store = await readStore();
    const key = userKey(telegramUserId);
    const count = store[key]?.length ?? 0;
    if (key in store) {
      delete store[key];
      await writeStore(store);
    }
    return count;
  });
}
