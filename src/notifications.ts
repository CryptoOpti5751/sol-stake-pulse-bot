import { promises as fs } from "node:fs";
import path from "node:path";
import { Connection, PublicKey, type InflationReward } from "@solana/web3.js";
import type { Telegraf } from "telegraf";
import { formatFiatAmount, getSolFiatPrice } from "./coingecko.js";
import { config } from "./config.js";
import { DEFAULT_FIAT, getUserCurrency } from "./currency.js";
import {
  discoverStakeAccounts,
  formatSolAmount,
  StakeRpcError,
  type StakeAccountSummary,
  type StakeActivationState,
} from "./stakes.js";
import { listUsersWithWallets, listWallets } from "./wallets.js";

const DATA_DIR = process.env.WALLET_DATA_DIR?.trim() || path.join(process.cwd(), "data");
const STORE_PATH = path.join(DATA_DIR, "notifications.json");
const LAMPORTS_PER_SOL = 1_000_000_000;
const REWARD_ADDRESS_CHUNK = 64;
/** Cap how many newly completed epochs we scan per poll (safety against backlog). */
const MAX_REWARD_EPOCHS_PER_POLL = 5;

export type NotifyStakeSnapshot = {
  state: StakeActivationState;
  wallet: string;
  lamports: number;
};

export type UserNotifyState = {
  enabled: boolean;
  /** False until the first successful poll baselines last-seen state (no spam). */
  primed: boolean;
  lastPollAt: string | null;
  lastError: string | null;
  /** Highest completed epoch already considered for reward notifications. */
  lastRewardEpoch: number | null;
  stakes: Record<string, NotifyStakeSnapshot>;
};

type NotifyStore = {
  users: Record<string, UserNotifyState>;
};

export type NotifyEvent =
  | {
      kind: "reward";
      epoch: number;
      wallet: string;
      stakePubkey: string;
      lamports: number;
      sol: number;
      fiatNow: number;
      priceNow: number;
      currency: string;
    }
  | {
      kind: "activated" | "deactivated";
      wallet: string;
      stakePubkey: string;
      fromState: StakeActivationState | null;
      toState: StakeActivationState | null;
      sol: number;
    };

let writeQueue: Promise<void> = Promise.resolve();
let pollTimer: ReturnType<typeof setInterval> | null = null;
let pollInFlight: Promise<void> | null = null;

function userKey(telegramUserId: number): string {
  return String(telegramUserId);
}

function emptyUserState(): UserNotifyState {
  return {
    enabled: false,
    primed: false,
    lastPollAt: null,
    lastError: null,
    lastRewardEpoch: null,
    stakes: {},
  };
}

async function ensureStore(): Promise<void> {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try {
    await fs.access(STORE_PATH);
  } catch {
    await fs.writeFile(STORE_PATH, `${JSON.stringify({ users: {} }, null, 2)}\n`, "utf8");
  }
}

function parseUserState(value: unknown): UserNotifyState | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const raw = value as Record<string, unknown>;
  const stakes: Record<string, NotifyStakeSnapshot> = {};
  if (raw.stakes && typeof raw.stakes === "object" && !Array.isArray(raw.stakes)) {
    for (const [pubkey, snap] of Object.entries(raw.stakes as Record<string, unknown>)) {
      if (!snap || typeof snap !== "object" || Array.isArray(snap)) {
        continue;
      }
      const s = snap as Record<string, unknown>;
      const state = s.state;
      if (
        state !== "active" &&
        state !== "activating" &&
        state !== "deactivating" &&
        state !== "inactive"
      ) {
        continue;
      }
      if (typeof s.wallet !== "string" || typeof s.lamports !== "number") {
        continue;
      }
      stakes[pubkey] = {
        state,
        wallet: s.wallet,
        lamports: s.lamports,
      };
    }
  }

  return {
    enabled: Boolean(raw.enabled),
    primed: Boolean(raw.primed),
    lastPollAt: typeof raw.lastPollAt === "string" ? raw.lastPollAt : null,
    lastError: typeof raw.lastError === "string" ? raw.lastError : null,
    lastRewardEpoch:
      typeof raw.lastRewardEpoch === "number" && Number.isFinite(raw.lastRewardEpoch)
        ? Math.floor(raw.lastRewardEpoch)
        : null,
    stakes,
  };
}

async function readStore(): Promise<NotifyStore> {
  await ensureStore();
  const raw = await fs.readFile(STORE_PATH, "utf8");
  if (!raw.trim()) {
    return { users: {} };
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Notification store is corrupt; expected a JSON object");
  }
  const usersRaw =
    (parsed as { users?: unknown }).users &&
    typeof (parsed as { users?: unknown }).users === "object" &&
    !Array.isArray((parsed as { users: unknown }).users)
      ? ((parsed as { users: Record<string, unknown> }).users)
      : {};

  const users: Record<string, UserNotifyState> = {};
  for (const [key, value] of Object.entries(usersRaw)) {
    const state = parseUserState(value);
    if (state) {
      users[key] = state;
    }
  }
  return { users };
}

async function writeStore(store: NotifyStore): Promise<void> {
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

export async function getNotifyState(telegramUserId: number): Promise<UserNotifyState> {
  const store = await readStore();
  return store.users[userKey(telegramUserId)] ?? emptyUserState();
}

export async function setNotifyEnabled(
  telegramUserId: number,
  enabled: boolean,
): Promise<UserNotifyState> {
  return withStoreLock(async () => {
    const store = await readStore();
    const key = userKey(telegramUserId);
    const current = store.users[key] ?? emptyUserState();
    const next: UserNotifyState = {
      ...current,
      enabled,
      // Re-baseline on re-enable so old diffs do not spam.
      primed: enabled ? false : current.primed,
      lastError: null,
    };
    if (!enabled) {
      // Keep last-seen snapshots; just stop polling for this user.
      next.enabled = false;
    }
    store.users[key] = next;
    await writeStore(store);
    return next;
  });
}

async function updateUserState(
  telegramUserId: number,
  updater: (current: UserNotifyState) => UserNotifyState,
): Promise<UserNotifyState> {
  return withStoreLock(async () => {
    const store = await readStore();
    const key = userKey(telegramUserId);
    const current = store.users[key] ?? emptyUserState();
    const next = updater(current);
    store.users[key] = next;
    await writeStore(store);
    return next;
  });
}

function connection(): Connection {
  return new Connection(config.solanaRpcUrl, {
    commitment: "confirmed",
  });
}

function lamportsToSol(lamports: number): number {
  return lamports / LAMPORTS_PER_SOL;
}

function shortAddress(address: string): string {
  if (address.length <= 12) {
    return address;
  }
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

function formatRewardSol(sol: number): string {
  if (sol === 0) {
    return "0";
  }
  if (sol >= 0.0001) {
    return formatSolAmount(sol);
  }
  return sol.toLocaleString("en-US", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 9,
  });
}

async function withRpc<T>(label: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof StakeRpcError) {
      throw err;
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new StakeRpcError(
      `Solana RPC failed while ${label} (${config.solanaRpcUrl}): ${detail}`,
      { cause: err },
    );
  }
}

async function fetchInflationRewardsForEpoch(
  conn: Connection,
  pubkeys: PublicKey[],
  epoch: number,
): Promise<(InflationReward | null)[]> {
  const out: (InflationReward | null)[] = [];
  for (let i = 0; i < pubkeys.length; i += REWARD_ADDRESS_CHUNK) {
    const chunk = pubkeys.slice(i, i + REWARD_ADDRESS_CHUNK);
    const rewards = await withRpc(`fetching inflation rewards for epoch ${epoch}`, () =>
      conn.getInflationReward(chunk, epoch),
    );
    out.push(...rewards);
  }
  return out;
}

function snapshotFromAccounts(
  accountsByWallet: Map<string, StakeAccountSummary[]>,
): Record<string, NotifyStakeSnapshot> {
  const stakes: Record<string, NotifyStakeSnapshot> = {};
  for (const [wallet, accounts] of accountsByWallet) {
    for (const account of accounts) {
      stakes[account.pubkey] = {
        state: account.state,
        wallet,
        lamports: account.lamports,
      };
    }
  }
  return stakes;
}

/** Compare previous last-seen stake snapshots to the latest discovery results. */
export function detectStakeEvents(
  previous: Record<string, NotifyStakeSnapshot>,
  currentAccounts: Map<string, StakeAccountSummary[]>,
): NotifyEvent[] {
  const current = snapshotFromAccounts(currentAccounts);
  const events: NotifyEvent[] = [];

  for (const [pubkey, snap] of Object.entries(current)) {
    const prev = previous[pubkey];
    const sol = lamportsToSol(snap.lamports);

    if (!prev) {
      if (snap.state === "active" || snap.state === "activating") {
        events.push({
          kind: "activated",
          wallet: snap.wallet,
          stakePubkey: pubkey,
          fromState: null,
          toState: snap.state,
          sol,
        });
      } else if (snap.state === "deactivating" || snap.state === "inactive") {
        // Rare for a brand-new discovery, but treat closed/closing as deactivated.
        events.push({
          kind: "deactivated",
          wallet: snap.wallet,
          stakePubkey: pubkey,
          fromState: null,
          toState: snap.state,
          sol,
        });
      }
      continue;
    }

    if (prev.state === snap.state) {
      continue;
    }

    const activatedTransition =
      (prev.state === "activating" && snap.state === "active") ||
      (prev.state === "inactive" && (snap.state === "activating" || snap.state === "active")) ||
      (prev.state === "deactivating" && (snap.state === "activating" || snap.state === "active"));

    const deactivatedTransition =
      ((prev.state === "active" || prev.state === "activating") &&
        (snap.state === "deactivating" || snap.state === "inactive")) ||
      (prev.state === "deactivating" && snap.state === "inactive");

    if (activatedTransition) {
      events.push({
        kind: "activated",
        wallet: snap.wallet,
        stakePubkey: pubkey,
        fromState: prev.state,
        toState: snap.state,
        sol,
      });
    } else if (deactivatedTransition) {
      events.push({
        kind: "deactivated",
        wallet: snap.wallet,
        stakePubkey: pubkey,
        fromState: prev.state,
        toState: snap.state,
        sol,
      });
    }
  }

  for (const [pubkey, prev] of Object.entries(previous)) {
    if (current[pubkey]) {
      continue;
    }
    if (prev.state === "inactive") {
      continue;
    }
    events.push({
      kind: "deactivated",
      wallet: prev.wallet,
      stakePubkey: pubkey,
      fromState: prev.state,
      toState: null,
      sol: lamportsToSol(prev.lamports),
    });
  }

  return events;
}

async function detectRewardEvents(
  conn: Connection,
  accountsByWallet: Map<string, StakeAccountSummary[]>,
  lastRewardEpoch: number | null,
  currentEpoch: number,
  priceNow: number,
  currency: string,
): Promise<{ events: NotifyEvent[]; scannedThroughEpoch: number }> {
  const lastCompleted = Math.max(0, currentEpoch - 1);
  const scannedThroughEpoch = lastCompleted;
  const vs = currency.trim().toLowerCase() || DEFAULT_FIAT;

  if (lastRewardEpoch !== null && lastRewardEpoch >= lastCompleted) {
    return { events: [], scannedThroughEpoch };
  }

  const startEpoch =
    lastRewardEpoch === null
      ? lastCompleted
      : Math.min(lastCompleted, lastRewardEpoch + 1);
  const firstEpoch = Math.max(0, lastCompleted - MAX_REWARD_EPOCHS_PER_POLL + 1);
  const fromEpoch = Math.max(startEpoch, firstEpoch);

  const stakeToWallet = new Map<string, string>();
  for (const [wallet, accounts] of accountsByWallet) {
    for (const account of accounts) {
      stakeToWallet.set(account.pubkey, wallet);
    }
  }

  const pubkeys = [...stakeToWallet.keys()].map((key) => new PublicKey(key));
  const events: NotifyEvent[] = [];

  if (pubkeys.length === 0) {
    return { events, scannedThroughEpoch };
  }

  for (let epoch = fromEpoch; epoch <= lastCompleted; epoch += 1) {
    const rewards = await fetchInflationRewardsForEpoch(conn, pubkeys, epoch);
    for (let i = 0; i < pubkeys.length; i += 1) {
      const reward = rewards[i];
      if (!reward || typeof reward.amount !== "number" || reward.amount <= 0) {
        continue;
      }
      const stakePubkey = pubkeys[i]!.toBase58();
      const wallet = stakeToWallet.get(stakePubkey) ?? "unknown";
      const sol = lamportsToSol(reward.amount);
      events.push({
        kind: "reward",
        epoch,
        wallet,
        stakePubkey,
        lamports: reward.amount,
        sol,
        fiatNow: sol * priceNow,
        priceNow,
        currency: vs,
      });
    }
  }

  return { events, scannedThroughEpoch };
}

export function formatNotifyEvents(events: NotifyEvent[]): string[] {
  if (events.length === 0) {
    return [];
  }

  const rewards = events.filter((e): e is Extract<NotifyEvent, { kind: "reward" }> => e.kind === "reward");
  const activated = events.filter((e) => e.kind === "activated");
  const deactivated = events.filter((e) => e.kind === "deactivated");

  const messages: string[] = [];

  if (rewards.length > 0) {
    const byEpoch = new Map<number, Extract<NotifyEvent, { kind: "reward" }>[]>();
    for (const event of rewards) {
      const list = byEpoch.get(event.epoch) ?? [];
      list.push(event);
      byEpoch.set(event.epoch, list);
    }

    const lines = ["New epoch inflation rewards"];
    for (const epoch of [...byEpoch.keys()].sort((a, b) => b - a)) {
      const epochEvents = byEpoch.get(epoch)!;
      const totalSol = epochEvents.reduce((sum, e) => sum + e.sol, 0);
      const totalFiat = epochEvents.reduce((sum, e) => sum + e.fiatNow, 0);
      const price = epochEvents[0]!.priceNow;
      const currency = epochEvents[0]!.currency;
      const pair = `SOL/${currency.toUpperCase()}`;
      lines.push(
        `Epoch ${epoch}: ${formatRewardSol(totalSol)} SOL · ${formatFiatAmount(totalFiat, currency)} now`,
      );
      for (const event of epochEvents) {
        lines.push(
          `  ${shortAddress(event.wallet)} / ${shortAddress(event.stakePubkey)}: ${formatRewardSol(event.sol)} SOL · ${formatFiatAmount(event.fiatNow, event.currency)}`,
        );
      }
      lines.push(`${pair}: ${formatFiatAmount(price, currency)}`);
    }
    lines.push("Data by CoinGecko API");
    messages.push(lines.join("\n"));
  }

  for (const event of activated) {
    if (event.kind !== "activated") {
      continue;
    }
    const transition =
      event.fromState === null
        ? `new (${event.toState})`
        : `${event.fromState} → ${event.toState}`;
    messages.push(
      [
        "Stake activated",
        `Wallet ${shortAddress(event.wallet)}`,
        `Stake ${shortAddress(event.stakePubkey)} · ${formatSolAmount(event.sol)} SOL`,
        `State: ${transition}`,
      ].join("\n"),
    );
  }

  for (const event of deactivated) {
    if (event.kind !== "deactivated") {
      continue;
    }
    const transition =
      event.toState === null
        ? `${event.fromState} → closed/unstaked`
        : `${event.fromState} → ${event.toState}`;
    messages.push(
      [
        "Stake deactivated / unstaked",
        `Wallet ${shortAddress(event.wallet)}`,
        `Stake ${shortAddress(event.stakePubkey)} · ${formatSolAmount(event.sol)} SOL`,
        `State: ${transition}`,
      ].join("\n"),
    );
  }

  return messages;
}

export function formatNotifyStatus(state: UserNotifyState, walletCount: number): string {
  const lines = [
    "Notification status",
    `Enabled: ${state.enabled ? "yes" : "no"}`,
    `Wallets tracked: ${walletCount}`,
    `Baseline primed: ${state.primed ? "yes" : "no (next poll will baseline silently)"}`,
    `Last poll: ${state.lastPollAt ?? "never"}`,
    `Last reward epoch checked: ${state.lastRewardEpoch ?? "n/a"}`,
    `Stake accounts remembered: ${Object.keys(state.stakes).length}`,
    `Poll interval: ${Math.round(config.notifyPollIntervalMs / 1000)}s`,
  ];
  if (state.lastError) {
    lines.push(`Last error: ${state.lastError}`);
  }
  lines.push("");
  lines.push("Use /notify on or /notify off to change.");
  return lines.join("\n");
}

/**
 * Poll one user: discover stakes, detect reward/activation changes, persist last-seen.
 * When not yet primed, baselines silently (no Telegram messages).
 */
export async function pollUserNotifications(
  telegramUserId: number,
): Promise<{ events: NotifyEvent[]; primedNow: boolean; state: UserNotifyState }> {
  const prior = await getNotifyState(telegramUserId);
  if (!prior.enabled) {
    return { events: [], primedNow: false, state: prior };
  }

  const wallets = await listWallets(telegramUserId);
  if (wallets.length === 0) {
    const state = await updateUserState(telegramUserId, (current) => ({
      ...current,
      lastPollAt: new Date().toISOString(),
      lastError: null,
      stakes: {},
    }));
    return { events: [], primedNow: false, state };
  }

  try {
    const conn = connection();
    const epochInfo = await withRpc("reading epoch info", () => conn.getEpochInfo());
    const currentEpoch = epochInfo.epoch;
    const lastCompleted = Math.max(0, currentEpoch - 1);

    const accountsByWallet = new Map<string, StakeAccountSummary[]>();
    for (const wallet of wallets) {
      accountsByWallet.set(wallet, await discoverStakeAccounts(wallet));
    }

    if (!prior.primed) {
      const stakes = snapshotFromAccounts(accountsByWallet);
      const state = await updateUserState(telegramUserId, (current) => ({
        ...current,
        primed: true,
        lastPollAt: new Date().toISOString(),
        lastError: null,
        lastRewardEpoch: lastCompleted,
        stakes,
      }));
      return { events: [], primedNow: true, state };
    }

    const currency = await getUserCurrency(telegramUserId);
    const quoteNow = await getSolFiatPrice(currency);
    const stakeEvents = detectStakeEvents(prior.stakes, accountsByWallet);
    const { events: rewardEvents, scannedThroughEpoch } = await detectRewardEvents(
      conn,
      accountsByWallet,
      prior.lastRewardEpoch,
      currentEpoch,
      quoteNow.price,
      currency,
    );

    const events = [...rewardEvents, ...stakeEvents];
    const stakes = snapshotFromAccounts(accountsByWallet);
    const state = await updateUserState(telegramUserId, (current) => ({
      ...current,
      lastPollAt: new Date().toISOString(),
      lastError: null,
      lastRewardEpoch: scannedThroughEpoch,
      stakes,
    }));

    return { events, primedNow: false, state };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const state = await updateUserState(telegramUserId, (current) => ({
      ...current,
      lastPollAt: new Date().toISOString(),
      lastError: message,
    }));
    throw Object.assign(err instanceof Error ? err : new Error(message), { notifyState: state });
  }
}

async function deliverEvents(
  bot: Telegraf,
  telegramUserId: number,
  events: NotifyEvent[],
): Promise<void> {
  const messages = formatNotifyEvents(events);
  for (const text of messages) {
    try {
      await bot.telegram.sendMessage(telegramUserId, text);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(`Failed to send notification to ${telegramUserId}:`, detail);
    }
  }
}

/** Run one full poll cycle across all users with notifications enabled. */
export async function runNotificationPoll(bot: Telegraf): Promise<void> {
  const store = await readStore();
  const enabledIds = Object.entries(store.users)
    .filter(([, state]) => state.enabled)
    .map(([key]) => Number(key))
    .filter((id) => Number.isInteger(id) && id > 0)
    .sort((a, b) => a - b);

  // Ensure we only poll users who still have wallets when possible.
  const walletUsers = new Set(await listUsersWithWallets());

  for (const userId of enabledIds) {
    if (!walletUsers.has(userId)) {
      // Still poll once so state can clear stakes / record empty wallets.
      console.log(`User ${userId} has notifications on but no wallets; polling to refresh state.`);
    }
    try {
      const result = await pollUserNotifications(userId);
      if (result.primedNow) {
        console.log(`Notifications primed for user ${userId} (silent baseline).`);
        continue;
      }
      if (result.events.length > 0) {
        await deliverEvents(bot, userId, result.events);
        console.log(
          `Sent ${result.events.length} notification event(s) to user ${userId}.`,
        );
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(`Notification poll failed for user ${userId}:`, detail);
    }
  }
}

export function startNotificationPoller(bot: Telegraf): void {
  if (pollTimer) {
    return;
  }

  const tick = () => {
    if (pollInFlight) {
      return;
    }
    pollInFlight = runNotificationPoll(bot)
      .catch((err) => {
        const detail = err instanceof Error ? err.message : String(err);
        console.error("Notification poll cycle failed:", detail);
      })
      .finally(() => {
        pollInFlight = null;
      });
  };

  console.log(
    `Staking notification poller starting (interval ${config.notifyPollIntervalMs}ms).`,
  );
  // Delay the first tick slightly so Telegram launch can finish.
  setTimeout(tick, 15_000);
  pollTimer = setInterval(tick, config.notifyPollIntervalMs);
  if (typeof pollTimer.unref === "function") {
    pollTimer.unref();
  }
}

export function stopNotificationPoller(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}
