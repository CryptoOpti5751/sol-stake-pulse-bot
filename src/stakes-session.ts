import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type {
  StakesReportOptions,
  StakeActivationState,
  StakesSortMode,
  WalletStakeSummary,
} from "./stakes.js";

const DATA_DIR = process.env.WALLET_DATA_DIR?.trim() || path.join(process.cwd(), "data");
const STORE_PATH = path.join(DATA_DIR, "stakes-sessions.json");
const CACHE_DIR = path.join(DATA_DIR, "stakes-cache");
const SESSION_TTL_MS = 6 * 60 * 60 * 1000;
const MAX_SESSIONS = 200;

export type StakesSessionOptions = {
  validatorQuery?: string;
  states?: StakeActivationState[];
  sort?: StakesSortMode;
  validatorMatchUsedVortex?: boolean;
  /** Vote keys matched at session create / last refresh (serializable). */
  validatorMatchedVotes?: string[];
};

export type StakesSession = {
  id: string;
  userId: number;
  createdAt: number;
  wallets: string[];
  options: StakesSessionOptions | null;
  /** Durable JSON cache of discovered summaries (+ optional validator names). */
  summariesPath?: string;
};

export type StakesSessionCachePayload = {
  fetchedAt: number;
  summaries: WalletStakeSummary[];
  /** voteAddress → display name (null when unnamed). */
  names: Record<string, string | null>;
};

type SessionStore = Record<string, StakesSession>;

let writeQueue: Promise<void> = Promise.resolve();

async function ensureStore(): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(CACHE_DIR, { recursive: true });
  try {
    await fs.access(STORE_PATH);
  } catch {
    await fs.writeFile(STORE_PATH, "{}\n", "utf8");
  }
}

async function readStore(): Promise<SessionStore> {
  await ensureStore();
  const raw = await fs.readFile(STORE_PATH, "utf8");
  if (!raw.trim()) {
    return {};
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Stakes session store is corrupt; expected a JSON object");
  }
  return parsed as SessionStore;
}

async function writeStore(store: SessionStore): Promise<void> {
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

async function removeCacheFile(summariesPath: string | undefined): Promise<void> {
  if (!summariesPath) {
    return;
  }
  try {
    await fs.unlink(summariesPath);
  } catch {
    // ignore missing / already deleted
  }
}

async function purgeExpired(store: SessionStore, now = Date.now()): Promise<void> {
  for (const [id, session] of Object.entries(store)) {
    if (now - session.createdAt > SESSION_TTL_MS) {
      await removeCacheFile(session.summariesPath);
      delete store[id];
    }
  }
  const ids = Object.keys(store);
  if (ids.length <= MAX_SESSIONS) {
    return;
  }
  const overflow = ids
    .sort((a, b) => (store[a]?.createdAt ?? 0) - (store[b]?.createdAt ?? 0))
    .slice(0, ids.length - MAX_SESSIONS);
  for (const id of overflow) {
    await removeCacheFile(store[id]?.summariesPath);
    delete store[id];
  }
}

/** Absolute path for a stakes discovery cache JSON file. */
export function stakesCachePathFor(sessionId: string): string {
  return path.join(CACHE_DIR, `${sessionId}.json`);
}

function namesToRecord(
  names: Map<string, string | null> | Record<string, string | null> | undefined,
): Record<string, string | null> {
  if (!names) {
    return {};
  }
  if (names instanceof Map) {
    return Object.fromEntries(names.entries());
  }
  return { ...names };
}

export function namesRecordToMap(
  names: Record<string, string | null> | undefined,
): Map<string, string | null> {
  return new Map(Object.entries(names ?? {}));
}

export function toStakesSessionOptions(
  options: StakesReportOptions | null | undefined,
): StakesSessionOptions | null {
  if (!options) {
    return null;
  }
  return {
    validatorQuery: options.validatorQuery,
    states: options.states,
    sort: options.sort,
    validatorMatchUsedVortex: options.validatorMatchUsedVortex,
    validatorMatchedVotes: options.validatorMatchedVotes
      ? [...options.validatorMatchedVotes]
      : undefined,
  };
}

export function fromStakesSessionOptions(
  options: StakesSessionOptions | null | undefined,
): StakesReportOptions | null {
  if (!options) {
    return null;
  }
  const out: StakesReportOptions = {};
  if (options.validatorQuery) {
    out.validatorQuery = options.validatorQuery;
  }
  if (options.states && options.states.length > 0) {
    out.states = options.states;
  }
  if (options.sort) {
    out.sort = options.sort;
  }
  if (options.validatorMatchUsedVortex !== undefined) {
    out.validatorMatchUsedVortex = options.validatorMatchUsedVortex;
  }
  if (options.validatorMatchedVotes && options.validatorMatchedVotes.length > 0) {
    out.validatorMatchedVotes = new Set(options.validatorMatchedVotes);
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Persist discovered stake summaries (+ optional validator names) for a session
 * so filter/sort/CSV taps can re-filter in memory without Solana RPC.
 */
export async function writeStakesSessionCache(
  sessionId: string,
  summaries: WalletStakeSummary[],
  names?: Map<string, string | null> | Record<string, string | null>,
): Promise<string> {
  return withStoreLock(async () => {
    const store = await readStore();
    await purgeExpired(store);
    const session = store[sessionId];
    if (!session) {
      throw new Error(`Stakes session ${sessionId} not found`);
    }
    const summariesPath = session.summariesPath || stakesCachePathFor(sessionId);
    await ensureStore();
    const payload: StakesSessionCachePayload = {
      fetchedAt: Date.now(),
      summaries,
      names: namesToRecord(names),
    };
    const tmpPath = `${summariesPath}.${process.pid}.tmp`;
    await fs.writeFile(tmpPath, `${JSON.stringify(payload)}\n`, "utf8");
    await fs.rename(tmpPath, summariesPath);
    store[sessionId] = { ...session, summariesPath };
    await writeStore(store);
    return summariesPath;
  });
}

/** Read cached summaries for a session; returns null on miss/corrupt/expired file. */
export async function readStakesSessionCache(
  session: StakesSession,
): Promise<StakesSessionCachePayload | null> {
  if (!session.summariesPath) {
    return null;
  }
  if (Date.now() - session.createdAt > SESSION_TTL_MS) {
    return null;
  }
  try {
    const raw = await fs.readFile(session.summariesPath, "utf8");
    if (!raw.trim()) {
      return null;
    }
    const parsed = JSON.parse(raw) as Partial<StakesSessionCachePayload>;
    if (!parsed || !Array.isArray(parsed.summaries)) {
      return null;
    }
    return {
      fetchedAt: typeof parsed.fetchedAt === "number" ? parsed.fetchedAt : session.createdAt,
      summaries: parsed.summaries,
      names: parsed.names && typeof parsed.names === "object" ? parsed.names : {},
    };
  } catch {
    return null;
  }
}

export async function createStakesSession(input: {
  userId: number;
  wallets: string[];
  options: StakesReportOptions | null;
  summaries?: WalletStakeSummary[];
  names?: Map<string, string | null> | Record<string, string | null>;
}): Promise<StakesSession> {
  return withStoreLock(async () => {
    const store = await readStore();
    await purgeExpired(store);
    const id = randomBytes(6).toString("hex");
    const summariesPath =
      input.summaries !== undefined ? stakesCachePathFor(id) : undefined;
    const session: StakesSession = {
      id,
      userId: input.userId,
      createdAt: Date.now(),
      wallets: [...input.wallets],
      options: toStakesSessionOptions(input.options),
      summariesPath,
    };
    if (input.summaries !== undefined && summariesPath) {
      await ensureStore();
      const payload: StakesSessionCachePayload = {
        fetchedAt: Date.now(),
        summaries: input.summaries,
        names: namesToRecord(input.names),
      };
      const tmpPath = `${summariesPath}.${process.pid}.tmp`;
      await fs.writeFile(tmpPath, `${JSON.stringify(payload)}\n`, "utf8");
      await fs.rename(tmpPath, summariesPath);
    }
    store[id] = session;
    await writeStore(store);
    return session;
  });
}

export async function getStakesSession(id: string): Promise<StakesSession | null> {
  const store = await readStore();
  const session = store[id];
  if (!session) {
    return null;
  }
  if (Date.now() - session.createdAt > SESSION_TTL_MS) {
    return null;
  }
  return session;
}

export async function updateStakesSession(
  id: string,
  updater: (current: StakesSession) => StakesSession,
): Promise<StakesSession | null> {
  return withStoreLock(async () => {
    const store = await readStore();
    await purgeExpired(store);
    const current = store[id];
    if (!current) {
      return null;
    }
    const next = updater(current);
    store[id] = next;
    await writeStore(store);
    return next;
  });
}

/** Remove every stakes session (and discovery cache) owned by this Telegram user. */
export async function deleteStakesSessionsForUser(telegramUserId: number): Promise<number> {
  return withStoreLock(async () => {
    const store = await readStore();
    let removed = 0;
    for (const [id, session] of Object.entries(store)) {
      if (session.userId !== telegramUserId) {
        continue;
      }
      await removeCacheFile(session.summariesPath);
      delete store[id];
      removed += 1;
    }
    if (removed > 0) {
      await writeStore(store);
    }
    return removed;
  });
}
