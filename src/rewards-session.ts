import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

const DATA_DIR = process.env.WALLET_DATA_DIR?.trim() || path.join(process.cwd(), "data");
const STORE_PATH = path.join(DATA_DIR, "rewards-sessions.json");
const CACHE_DIR = path.join(DATA_DIR, "rewards-cache");
/** Sessions older than this are dropped (detail files deleted). */
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
/** Soft cap on retained sessions after purge. */
const MAX_SESSIONS = 200;

export type RewardsSessionRole = "withdrawer" | "staker";

export type RewardsSessionEpoch = {
  epoch: number;
  lamports: number;
};

/** Active filters for the statement view (all optional). */
export type RewardsFilters = {
  dateFrom?: string;
  dateTo?: string;
  epochFrom?: number;
  epochTo?: number;
  solFrom?: number;
  solTo?: number;
  wallet?: string;
  /** Facet key from rewards-query (`n:name` or `v:voteKey`). */
  validatorKey?: string;
  validatorLabel?: string;
};

export type RewardsSessionFacets = {
  wallets: string[];
  validators: Array<{ key: string; label: string }>;
};

export type RewardsSession = {
  id: string;
  userId: number;
  createdAt: number;
  wallets: string[];
  currency: string;
  rolesUsed: RewardsSessionRole[];
  stakeAccountCount: number;
  /** Newest-first unfiltered epoch aggregates. */
  epochLamports: RewardsSessionEpoch[];
  totalLamports: number;
  totalSol: number;
  totalFiatNow: number;
  priceNow: number;
  /** JSONL of normalized Vortex detail rows for CSV / filters / expand. */
  detailPath: string;
  detailRowCount: number;
  filters: RewardsFilters;
  pageOffset: number;
  facets?: RewardsSessionFacets;
  /** Cached YYYY-MM-DD by epoch (string keys in JSON). */
  dateByEpoch?: Record<string, string>;
  /** Telegram message that shows the statement (for edits after filter prompts). */
  viewChatId?: number;
  viewMessageId?: number;
};

type SessionStore = Record<string, RewardsSession>;

let writeQueue: Promise<void> = Promise.resolve();

async function ensureDirs(): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  await fs.mkdir(CACHE_DIR, { recursive: true });
  try {
    await fs.access(STORE_PATH);
  } catch {
    await fs.writeFile(STORE_PATH, "{}\n", "utf8");
  }
}

function normalizeSession(raw: RewardsSession): RewardsSession {
  return {
    ...raw,
    filters: raw.filters ?? {},
    pageOffset: Number.isInteger(raw.pageOffset) && raw.pageOffset >= 0 ? raw.pageOffset : 0,
    dateByEpoch: raw.dateByEpoch ?? {},
  };
}

async function readStore(): Promise<SessionStore> {
  await ensureDirs();
  const raw = await fs.readFile(STORE_PATH, "utf8");
  if (!raw.trim()) {
    return {};
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Rewards session store is corrupt; expected a JSON object");
  }
  const store: SessionStore = {};
  for (const [id, value] of Object.entries(parsed as Record<string, RewardsSession>)) {
    store[id] = normalizeSession(value);
  }
  return store;
}

async function writeStore(store: SessionStore): Promise<void> {
  await ensureDirs();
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

function newSessionId(): string {
  // 8 chars base64url — keeps callback_data well under Telegram's 64-byte limit.
  return randomBytes(6).toString("base64url");
}

async function removeDetailFile(detailPath: string | undefined): Promise<void> {
  if (!detailPath) {
    return;
  }
  try {
    await fs.unlink(detailPath);
  } catch {
    // ignore missing / already deleted
  }
}

async function purgeExpired(store: SessionStore, now: number): Promise<SessionStore> {
  const kept: SessionStore = {};
  const entries = Object.entries(store).sort((a, b) => b[1].createdAt - a[1].createdAt);

  for (const [id, session] of entries) {
    if (now - session.createdAt > SESSION_TTL_MS) {
      await removeDetailFile(session.detailPath);
      continue;
    }
    kept[id] = session;
  }

  const ids = Object.keys(kept);
  if (ids.length > MAX_SESSIONS) {
    const overflow = ids
      .map((id) => kept[id]!)
      .sort((a, b) => a.createdAt - b.createdAt)
      .slice(0, ids.length - MAX_SESSIONS);
    for (const session of overflow) {
      await removeDetailFile(session.detailPath);
      delete kept[session.id];
    }
  }

  return kept;
}

/** Absolute path for a new rewards detail JSONL cache file. */
export function rewardsDetailPathFor(sessionId: string): string {
  return path.join(CACHE_DIR, `${sessionId}.jsonl`);
}

/**
 * Reserve a short opaque session id + detail JSONL path before fetching Vortex
 * so callback tokens and the cache file stay aligned.
 */
export async function reserveRewardsSessionSlot(): Promise<{
  id: string;
  detailPath: string;
}> {
  return withStoreLock(async () => {
    const now = Date.now();
    const store = await purgeExpired(await readStore(), now);
    let id = newSessionId();
    while (store[id]) {
      id = newSessionId();
    }
    store[id] = {
      id,
      userId: 0,
      createdAt: now,
      wallets: [],
      currency: DEFAULT_PLACEHOLDER_CURRENCY,
      rolesUsed: [],
      stakeAccountCount: 0,
      epochLamports: [],
      totalLamports: 0,
      totalSol: 0,
      totalFiatNow: 0,
      priceNow: 0,
      detailPath: rewardsDetailPathFor(id),
      detailRowCount: 0,
      filters: {},
      pageOffset: 0,
      dateByEpoch: {},
    };
    await writeStore(store);
    return { id, detailPath: store[id]!.detailPath };
  });
}

const DEFAULT_PLACEHOLDER_CURRENCY = "usd";

/**
 * Persist a rewards browsing/export session. Opaque `id` is used in Telegram
 * callback_data (`rp:{id}:{page}`, `rc:{id}`, `rf:…`, `rx:…`, `re:…`).
 */
export async function createRewardsSession(
  input: Omit<RewardsSession, "createdAt" | "filters" | "pageOffset" | "facets" | "dateByEpoch"> & {
    id: string;
    filters?: RewardsFilters;
    pageOffset?: number;
  },
): Promise<RewardsSession> {
  return withStoreLock(async () => {
    const now = Date.now();
    let store = await purgeExpired(await readStore(), now);
    const id = input.id.trim();
    if (!id) {
      throw new Error("Rewards session id is required");
    }

    const detailPath = input.detailPath || rewardsDetailPathFor(id);
    const session: RewardsSession = {
      id,
      userId: input.userId,
      createdAt: now,
      wallets: [...input.wallets],
      currency: input.currency,
      rolesUsed: [...input.rolesUsed],
      stakeAccountCount: input.stakeAccountCount,
      epochLamports: input.epochLamports.map((row) => ({ ...row })),
      totalLamports: input.totalLamports,
      totalSol: input.totalSol,
      totalFiatNow: input.totalFiatNow,
      priceNow: input.priceNow,
      detailPath,
      detailRowCount: input.detailRowCount,
      filters: { ...(input.filters ?? {}) },
      pageOffset: input.pageOffset ?? 0,
      dateByEpoch: {},
    };

    store[id] = session;
    await writeStore(store);
    return session;
  });
}

export async function getRewardsSession(id: string): Promise<RewardsSession | null> {
  const trimmed = id.trim();
  if (!trimmed) {
    return null;
  }
  return withStoreLock(async () => {
    const now = Date.now();
    let store = await purgeExpired(await readStore(), now);
    const session = store[trimmed] ?? null;
    if (!session) {
      await writeStore(store);
      return null;
    }
    if (!session.userId || session.userId <= 0 || session.wallets.length === 0) {
      return null;
    }
    if (now - session.createdAt > SESSION_TTL_MS) {
      await removeDetailFile(session.detailPath);
      delete store[trimmed];
      await writeStore(store);
      return null;
    }
    session.createdAt = now;
    store[trimmed] = normalizeSession(session);
    await writeStore(store);
    return store[trimmed]!;
  });
}

export async function updateRewardsSession(
  id: string,
  patch: Partial<
    Pick<
      RewardsSession,
      | "filters"
      | "pageOffset"
      | "facets"
      | "dateByEpoch"
      | "createdAt"
      | "viewChatId"
      | "viewMessageId"
    >
  >,
): Promise<RewardsSession | null> {
  const trimmed = id.trim();
  if (!trimmed) {
    return null;
  }
  return withStoreLock(async () => {
    const now = Date.now();
    const store = await purgeExpired(await readStore(), now);
    const session = store[trimmed];
    if (!session || !session.userId || session.userId <= 0 || session.wallets.length === 0) {
      return null;
    }
    const next = normalizeSession({
      ...session,
      ...patch,
      filters: patch.filters ? { ...patch.filters } : session.filters,
      dateByEpoch: patch.dateByEpoch ? { ...patch.dateByEpoch } : session.dateByEpoch,
      facets: patch.facets ? structuredClone(patch.facets) : session.facets,
      createdAt: now,
    });
    store[trimmed] = next;
    await writeStore(store);
    return next;
  });
}

/** Drop a reserved/created session and its detail cache (e.g. after a failed /rewards). */
export async function deleteRewardsSession(id: string): Promise<void> {
  const trimmed = id.trim();
  if (!trimmed) {
    return;
  }
  await withStoreLock(async () => {
    const store = await readStore();
    const session = store[trimmed];
    if (!session) {
      return;
    }
    await removeDetailFile(session.detailPath);
    delete store[trimmed];
    await writeStore(store);
  });
}

/** Remove every rewards session (and detail cache) owned by this Telegram user. */
export async function deleteRewardsSessionsForUser(telegramUserId: number): Promise<number> {
  return withStoreLock(async () => {
    const store = await readStore();
    let removed = 0;
    for (const [id, session] of Object.entries(store)) {
      if (session.userId !== telegramUserId) {
        continue;
      }
      await removeDetailFile(session.detailPath);
      delete store[id];
      removed += 1;
    }
    if (removed > 0) {
      await writeStore(store);
    }
    return removed;
  });
}

/** Stable short fingerprint of wallets for filenames (not secret). */
export function walletsFingerprint(wallets: string[]): string {
  const joined = [...wallets].map((w) => w.trim()).filter(Boolean).sort().join(",");
  return createHash("sha256").update(joined).digest("hex").slice(0, 8);
}

export function dateCacheFromSession(session: RewardsSession): Map<number, string> {
  const map = new Map<number, string>();
  for (const [key, value] of Object.entries(session.dateByEpoch ?? {})) {
    const epoch = Number(key);
    if (Number.isInteger(epoch) && typeof value === "string" && value) {
      map.set(epoch, value);
    }
  }
  return map;
}

export function dateCacheToRecord(cache: Map<number, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [epoch, dateIso] of cache) {
    out[String(epoch)] = dateIso;
  }
  return out;
}
