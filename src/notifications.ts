import { promises as fs } from "node:fs";
import path from "node:path";
import { Connection, PublicKey, type InflationReward } from "@solana/web3.js";
import type { Telegraf } from "telegraf";
import { formatCoinGeckoAttributionHtml } from "./attribution.js";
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
import { lookupValidatorNames } from "./validators.js";
import { listUsersWithWallets, listWallets } from "./wallets.js";

const DATA_DIR = process.env.WALLET_DATA_DIR?.trim() || path.join(process.cwd(), "data");
const STORE_PATH = path.join(DATA_DIR, "notifications.json");
const LAMPORTS_PER_SOL = 1_000_000_000;
const REWARD_ADDRESS_CHUNK = 64;
/** Cap how many newly completed epochs we scan per poll (safety against backlog). */
const MAX_REWARD_EPOCHS_PER_POLL = 5;
/**
 * Protocol target slot time — fallback only when recent performance samples are
 * unavailable. Mainnet often runs closer to ~200–220ms/slot; using 400ms alone
 * roughly doubles withdraw ETAs vs wallets/explorers.
 */
const FALLBACK_MS_PER_SLOT = 400;
/** Clamp observed ms/slot so a bad RPC sample cannot invent absurd ETAs. */
const MIN_MS_PER_SLOT = 100;
const MAX_MS_PER_SLOT = 800;
/** How many recent performance samples to average for live slot duration. */
const PERF_SAMPLE_COUNT = 30;
/** Fallback ~2.25-day epoch when slot schedule timing is unavailable. */
const FALLBACK_EPOCH_MS = Math.round(2.25 * 24 * 60 * 60 * 1000);
/** Solana uses u64::MAX for “not deactivating”; ignore those for cooldown math. */
const MAX_SAFE_DEACTIVATION_EPOCH = Number.MAX_SAFE_INTEGER;

export type NotifyStakeSnapshot = {
  state: StakeActivationState;
  wallet: string;
  lamports: number;
  /** Vote account at last poll — kept so closed/withdrawn stakes can still name the validator. */
  voter: string | null;
  /** Deactivation epoch when known — used for withdrawable ETA timers. */
  deactivationEpoch: number | null;
};

export type NotifyAlertKind =
  | "reward"
  | "activated"
  | "deactivated"
  | "withdrawable"
  | "withdrawn";

export type NotifyAlertPrefs = Record<NotifyAlertKind, boolean>;

export type UserNotifyState = {
  enabled: boolean;
  /** False until the first successful poll baselines last-seen state (no spam). */
  primed: boolean;
  lastPollAt: string | null;
  lastError: string | null;
  /** Highest completed epoch already considered for reward notifications. */
  lastRewardEpoch: number | null;
  stakes: Record<string, NotifyStakeSnapshot>;
  /**
   * Quiet hours in UTC (`startHour` inclusive → `endHour` exclusive).
   * Nulls mean quiet hours are off. Spans midnight when start > end.
   */
  quietStartHour: number | null;
  quietEndHour: number | null;
  /** Per-alert-type toggles (missing keys default to enabled). */
  alerts: NotifyAlertPrefs;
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
      kind: "activated";
      wallet: string;
      stakePubkey: string;
      fromState: StakeActivationState | null;
      toState: StakeActivationState | null;
      sol: number;
      /** Vote account pubkey when known. */
      voter: string | null;
      /** Vortex display name when resolved. */
      validatorName: string | null;
      /** Human-readable activation wait line for the alert body. */
      activationLine: string;
    }
  | {
      kind: "deactivated";
      wallet: string;
      stakePubkey: string;
      fromState: StakeActivationState | null;
      toState: StakeActivationState | null;
      sol: number;
      /** Vote account pubkey when known (live account or last-seen snapshot). */
      voter: string | null;
      /** Vortex display name when resolved. */
      validatorName: string | null;
      /** Human-readable withdraw / cooldown line for the alert body. */
      withdrawLine: string;
    }
  | {
      kind: "withdrawable";
      wallet: string;
      stakePubkey: string;
      fromState: StakeActivationState | null;
      sol: number;
      voter: string | null;
      validatorName: string | null;
    }
  | {
      /** Stake account closed after cooldown (inactive → gone). */
      kind: "withdrawn";
      wallet: string;
      stakePubkey: string;
      fromState: StakeActivationState | null;
      sol: number;
      voter: string | null;
      validatorName: string | null;
    };

/** Slot/epoch timing used to estimate wall-clock wait until withdrawable. */
export type EpochTiming = {
  currentEpoch: number;
  slotIndex: number;
  slotsInEpoch: number;
  /** Prefer RPC epoch schedule; fall back to current epoch length. */
  slotsPerEpoch: number | null;
  /** Observed or fallback milliseconds per slot. */
  msPerSlot: number;
};

let writeQueue: Promise<void> = Promise.resolve();
let pollTimer: ReturnType<typeof setInterval> | null = null;
let pollInFlight: Promise<void> | null = null;
/** Per-user/stake timers that fire near the withdrawable epoch boundary. */
const withdrawReadyTimers = new Map<string, ReturnType<typeof setTimeout>>();
/** Small delay after the estimated epoch boundary so RPC has caught up. */
const WITHDRAW_READY_BUFFER_MS = 20_000;
/** Minimum delay before a withdrawable timer fires (avoid zero-delay loops). */
const WITHDRAW_READY_MIN_DELAY_MS = 5_000;

function userKey(telegramUserId: number): string {
  return String(telegramUserId);
}

export function defaultNotifyAlertPrefs(): NotifyAlertPrefs {
  return {
    reward: true,
    activated: true,
    deactivated: true,
    withdrawable: true,
    withdrawn: true,
  };
}

function emptyUserState(): UserNotifyState {
  return {
    enabled: false,
    primed: false,
    lastPollAt: null,
    lastError: null,
    lastRewardEpoch: null,
    stakes: {},
    quietStartHour: null,
    quietEndHour: null,
    alerts: defaultNotifyAlertPrefs(),
  };
}

function parseHour(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return null;
  }
  const hour = Math.floor(value);
  if (hour < 0 || hour > 23) {
    return null;
  }
  return hour;
}

function parseAlertPrefs(raw: unknown): NotifyAlertPrefs {
  const defaults = defaultNotifyAlertPrefs();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return defaults;
  }
  const obj = raw as Record<string, unknown>;
  return {
    reward: obj.reward === false ? false : true,
    activated: obj.activated === false ? false : true,
    deactivated: obj.deactivated === false ? false : true,
    withdrawable: obj.withdrawable === false ? false : true,
    withdrawn: obj.withdrawn === false ? false : true,
  };
}

/** True when `now` falls inside the user's UTC quiet window. */
export function isQuietHoursActive(state: UserNotifyState, now = new Date()): boolean {
  const start = state.quietStartHour;
  const end = state.quietEndHour;
  if (start === null || end === null) {
    return false;
  }
  const hour = now.getUTCHours();
  if (start === end) {
    return true;
  }
  if (start < end) {
    return hour >= start && hour < end;
  }
  return hour >= start || hour < end;
}

export function isAlertKindEnabled(state: UserNotifyState, kind: NotifyAlertKind): boolean {
  return state.alerts?.[kind] !== false;
}

export function shouldDeliverNotifyEvent(
  state: UserNotifyState,
  kind: NotifyAlertKind,
  now = new Date(),
): boolean {
  if (!state.enabled) {
    return false;
  }
  if (!isAlertKindEnabled(state, kind)) {
    return false;
  }
  if (isQuietHoursActive(state, now)) {
    return false;
  }
  return true;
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
        voter: typeof s.voter === "string" && s.voter.trim() !== "" ? s.voter.trim() : null,
        deactivationEpoch:
          typeof s.deactivationEpoch === "number" &&
          Number.isFinite(s.deactivationEpoch) &&
          s.deactivationEpoch >= 0 &&
          s.deactivationEpoch <= MAX_SAFE_DEACTIVATION_EPOCH
            ? Math.floor(s.deactivationEpoch)
            : null,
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
    quietStartHour: parseHour(raw.quietStartHour),
    quietEndHour: parseHour(raw.quietEndHour),
    alerts: parseAlertPrefs(raw.alerts),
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

export async function setNotifyQuietHours(
  telegramUserId: number,
  quietStartHour: number | null,
  quietEndHour: number | null,
): Promise<UserNotifyState> {
  return withStoreLock(async () => {
    const store = await readStore();
    const key = userKey(telegramUserId);
    const current = store.users[key] ?? emptyUserState();
    const next: UserNotifyState = {
      ...current,
      quietStartHour,
      quietEndHour,
    };
    store.users[key] = next;
    await writeStore(store);
    return next;
  });
}

export async function setNotifyAlertEnabled(
  telegramUserId: number,
  kind: NotifyAlertKind,
  enabled: boolean,
): Promise<UserNotifyState> {
  return withStoreLock(async () => {
    const store = await readStore();
    const key = userKey(telegramUserId);
    const current = store.users[key] ?? emptyUserState();
    const next: UserNotifyState = {
      ...current,
      alerts: {
        ...defaultNotifyAlertPrefs(),
        ...current.alerts,
        [kind]: enabled,
      },
    };
    store.users[key] = next;
    await writeStore(store);
    return next;
  });
}

/** Clear withdraw-ready timers and delete notify state for this Telegram user. */
export async function clearNotifyState(telegramUserId: number): Promise<boolean> {
  const prefix = `${telegramUserId}:`;
  for (const key of [...withdrawReadyTimers.keys()]) {
    if (!key.startsWith(prefix)) {
      continue;
    }
    const pubkey = key.slice(prefix.length);
    clearWithdrawReadyTimer(telegramUserId, pubkey);
  }

  return withStoreLock(async () => {
    const store = await readStore();
    const key = userKey(telegramUserId);
    if (!(key in store.users)) {
      return false;
    }
    delete store.users[key];
    await writeStore(store);
    return true;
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

/** Escape text for Telegram HTML parse mode. */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function validatorDisplayName(voter: string | null, validatorName: string | null): string {
  if (validatorName && validatorName.trim() !== "") {
    return validatorName.trim();
  }
  if (voter) {
    return shortAddress(voter);
  }
  return "unknown validator";
}

/** Option A compact card: bold title, amount·validator, detail, monospace ids. */
function formatStakeAlertCard(input: {
  emoji: string;
  title: string;
  sol: number;
  voter: string | null;
  validatorName: string | null;
  detail: string;
  wallet: string;
  stakePubkey: string;
}): string {
  const amountLine = `${escapeHtml(formatSolAmount(input.sol))} SOL · ${escapeHtml(
    validatorDisplayName(input.voter, input.validatorName),
  )}`;
  return [
    `${input.emoji} <b>${escapeHtml(input.title)}</b>`,
    "",
    amountLine,
    escapeHtml(input.detail),
    "",
    `Wallet           <code>${escapeHtml(shortAddress(input.wallet))}</code>`,
    `Staking account  <code>${escapeHtml(shortAddress(input.stakePubkey))}</code>`,
  ].join("\n");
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

/**
 * True once `currentEpoch` has advanced past `deactivationEpoch`
 * (Solana: withdrawable when currentEpoch > deactivationEpoch).
 */
export function isEpochCooldownComplete(
  deactivationEpoch: number,
  currentEpoch: number,
): boolean {
  return Math.floor(deactivationEpoch) < Math.floor(currentEpoch);
}

/**
 * Notify-layer state vs raw on-chain classification.
 *
 * Same-epoch activate+deactivate is `inactive` on-chain (already withdrawable),
 * but major wallets still show an epoch-end countdown whenever
 * `deactivationEpoch === currentEpoch`. Track those as `deactivating` for alerts
 * so we show wallet-style remaining cooldown and only fire “ready to withdraw”
 * after the epoch boundary.
 */
export function notifyTrackingState(
  onChainState: StakeActivationState,
  deactivationEpoch: number | null,
  currentEpoch: number | null,
): StakeActivationState {
  if (
    onChainState === "inactive" &&
    currentEpoch !== null &&
    isUsableDeactivationEpoch(deactivationEpoch) &&
    !isEpochCooldownComplete(deactivationEpoch, currentEpoch)
  ) {
    return "deactivating";
  }
  return onChainState;
}

function snapshotFromAccounts(
  accountsByWallet: Map<string, StakeAccountSummary[]>,
  currentEpoch: number | null = null,
): Record<string, NotifyStakeSnapshot> {
  const stakes: Record<string, NotifyStakeSnapshot> = {};
  for (const [wallet, accounts] of accountsByWallet) {
    for (const account of accounts) {
      stakes[account.pubkey] = {
        state: notifyTrackingState(
          account.state,
          account.deactivationEpoch ?? null,
          currentEpoch,
        ),
        wallet,
        lamports: account.lamports,
        voter: account.voter ?? null,
        deactivationEpoch: account.deactivationEpoch ?? null,
      };
    }
  }
  return stakes;
}

function indexAccountsByPubkey(
  accountsByWallet: Map<string, StakeAccountSummary[]>,
): Map<string, StakeAccountSummary> {
  const byPubkey = new Map<string, StakeAccountSummary>();
  for (const accounts of accountsByWallet.values()) {
    for (const account of accounts) {
      byPubkey.set(account.pubkey, account);
    }
  }
  return byPubkey;
}

/**
 * Epochs until `currentEpoch` is strictly after `targetEpoch`
 * (activation or deactivation settles at that boundary).
 */
export function epochsUntilAfterTarget(
  targetEpoch: number,
  currentEpoch: number,
): number {
  return Math.max(0, Math.floor(targetEpoch) - Math.floor(currentEpoch) + 1);
}

/**
 * Epochs until the stake is inactive/withdrawable.
 * Withdrawable once currentEpoch > deactivationEpoch.
 */
export function epochsUntilWithdrawable(
  deactivationEpoch: number,
  currentEpoch: number,
): number {
  return epochsUntilAfterTarget(deactivationEpoch, currentEpoch);
}

/**
 * Epochs until the stake is fully active.
 * Active once currentEpoch > activationEpoch.
 */
export function epochsUntilActive(activationEpoch: number, currentEpoch: number): number {
  return epochsUntilAfterTarget(activationEpoch, currentEpoch);
}

function isUsableDeactivationEpoch(value: number | null | undefined): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_SAFE_DEACTIVATION_EPOCH
  );
}

/**
 * Average ms/slot from `getRecentPerformanceSamples` rows.
 * Returns null when samples are empty/unusable so callers can fall back.
 */
export function averageMsPerSlotFromSamples(
  samples: ReadonlyArray<{ numSlots: number; samplePeriodSecs: number }>,
): number | null {
  let weightedMs = 0;
  let totalSlots = 0;
  for (const sample of samples) {
    if (
      !sample ||
      typeof sample.numSlots !== "number" ||
      typeof sample.samplePeriodSecs !== "number" ||
      !Number.isFinite(sample.numSlots) ||
      !Number.isFinite(sample.samplePeriodSecs) ||
      sample.numSlots <= 0 ||
      sample.samplePeriodSecs <= 0
    ) {
      continue;
    }
    weightedMs += sample.samplePeriodSecs * 1000;
    totalSlots += sample.numSlots;
  }
  if (totalSlots <= 0) {
    return null;
  }
  const avg = weightedMs / totalSlots;
  if (!Number.isFinite(avg) || avg <= 0) {
    return null;
  }
  return Math.min(MAX_MS_PER_SLOT, Math.max(MIN_MS_PER_SLOT, avg));
}

export function resolveMsPerSlot(observedMsPerSlot: number | null | undefined): number {
  if (
    typeof observedMsPerSlot === "number" &&
    Number.isFinite(observedMsPerSlot) &&
    observedMsPerSlot > 0
  ) {
    return Math.min(MAX_MS_PER_SLOT, Math.max(MIN_MS_PER_SLOT, observedMsPerSlot));
  }
  return FALLBACK_MS_PER_SLOT;
}

/** Format a coarse wall-clock duration for Telegram alerts (hours + minutes when useful). */
export function formatApproxDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) {
    return "~now";
  }
  const totalMinutes = Math.max(1, Math.round(ms / (60 * 1000)));
  if (totalMinutes < 60) {
    return `~${totalMinutes} minute${totalMinutes === 1 ? "" : "s"}`;
  }

  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 48) {
    const hourLabel = `${hours} hour${hours === 1 ? "" : "s"}`;
    if (minutes === 0) {
      return `~${hourLabel}`;
    }
    const minuteLabel = `${minutes} minute${minutes === 1 ? "" : "s"}`;
    return `~${hourLabel} ${minuteLabel}`;
  }

  const days = Math.round((ms / (24 * 60 * 60 * 1000)) * 10) / 10;
  if (Number.isInteger(days)) {
    return `~${days} day${days === 1 ? "" : "s"}`;
  }
  return `~${days} days`;
}

/**
 * Estimate milliseconds until the start of the first epoch after `targetEpoch`.
 * Prefer remaining slots in the current epoch + full following epochs, priced with
 * observed ms/slot (performance samples) rather than the 400ms protocol target alone.
 */
export function estimateMsUntilAfterTarget(
  targetEpoch: number,
  timing: EpochTiming,
): number | null {
  const epochsLeft = epochsUntilAfterTarget(targetEpoch, timing.currentEpoch);
  if (epochsLeft <= 0) {
    return 0;
  }

  const slotsInEpoch =
    timing.slotsInEpoch > 0
      ? timing.slotsInEpoch
      : timing.slotsPerEpoch && timing.slotsPerEpoch > 0
        ? timing.slotsPerEpoch
        : null;
  const slotsPerEpoch =
    timing.slotsPerEpoch && timing.slotsPerEpoch > 0
      ? timing.slotsPerEpoch
      : slotsInEpoch;
  const msPerSlot = resolveMsPerSlot(timing.msPerSlot);

  if (slotsInEpoch && slotsPerEpoch) {
    // Remaining slots until epoch boundary, then full epochs after that.
    const remainingInCurrent = Math.max(0, slotsInEpoch - Math.max(0, timing.slotIndex));
    const slotsLeft = remainingInCurrent + Math.max(0, epochsLeft - 1) * slotsPerEpoch;
    return slotsLeft * msPerSlot;
  }

  // No slot schedule — fall back to ~2–2.5 day epochs.
  return epochsLeft * FALLBACK_EPOCH_MS;
}

/** Estimate milliseconds until stake is fully active (same boundary math as withdraw). */
export function estimateMsUntilActive(
  activationEpoch: number,
  timing: EpochTiming,
): number | null {
  return estimateMsUntilAfterTarget(activationEpoch, timing);
}

/**
 * Estimate milliseconds until the start of the first epoch after deactivationEpoch.
 */
export function estimateMsUntilWithdrawable(
  deactivationEpoch: number,
  timing: EpochTiming,
): number | null {
  return estimateMsUntilAfterTarget(deactivationEpoch, timing);
}

/**
 * Build the withdraw/cooldown line for a deactivate alert.
 * Prefer wallet-style remaining wall-clock cooldown while still cooling.
 * Closed / cooldown-complete inactive → ready now (no fake countdown).
 */
export function formatWithdrawCooldownLine(input: {
  toState: StakeActivationState | null;
  deactivationEpoch: number | null;
  timing: EpochTiming | null;
}): string {
  if (input.toState === null) {
    return "Already closed / withdrawn — no cooldown remaining.";
  }
  if (input.toState === "inactive") {
    // Only claim "now" when the deactivation epoch has actually passed.
    if (
      input.timing &&
      isUsableDeactivationEpoch(input.deactivationEpoch) &&
      !isEpochCooldownComplete(input.deactivationEpoch, input.timing.currentEpoch)
    ) {
      // Same-epoch undelegate: on-chain inactive, wallets still show countdown.
      return formatWalletStyleCooldownLine(input.deactivationEpoch, input.timing);
    }
    return "Withdrawable now (inactive).";
  }
  if (input.toState !== "deactivating") {
    return "Cooldown timing unavailable.";
  }

  if (!input.timing || !isUsableDeactivationEpoch(input.deactivationEpoch)) {
    return "Cooling down — withdrawable after this epoch ends (timing unavailable).";
  }

  const epochsLeft = epochsUntilWithdrawable(
    input.deactivationEpoch,
    input.timing.currentEpoch,
  );
  if (epochsLeft <= 0) {
    return "Withdrawable now (inactive).";
  }

  return formatWalletStyleCooldownLine(input.deactivationEpoch, input.timing);
}

/** Wallet-style remaining cooldown: lead with hours/minutes, not “≈N epochs”. */
function formatWalletStyleCooldownLine(
  deactivationEpoch: number,
  timing: EpochTiming,
): string {
  const epochsLeft = epochsUntilWithdrawable(deactivationEpoch, timing.currentEpoch);
  const etaMs = estimateMsUntilWithdrawable(deactivationEpoch, timing);
  if (etaMs === null) {
    if (epochsLeft <= 1) {
      return "Withdrawable after this epoch ends.";
    }
    return `Withdrawable after ≈${epochsLeft} epochs.`;
  }
  if (etaMs <= 0) {
    return "Withdrawable now (inactive).";
  }
  if (epochsLeft <= 1) {
    return `Withdrawable in ${formatApproxDuration(etaMs)} (cooling until this epoch ends).`;
  }
  return `Withdrawable in ${formatApproxDuration(etaMs)} (≈${epochsLeft} epochs left).`;
}

function isUsableActivationEpoch(value: number | null | undefined): value is number {
  return (
    typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= MAX_SAFE_DEACTIVATION_EPOCH
  );
}

/**
 * Build the activation wait line for an activate alert.
 * Already active → ready now. Activating → epochs + hours/minutes ETA.
 */
export function formatActivationWaitLine(input: {
  toState: StakeActivationState | null;
  activationEpoch: number | null;
  timing: EpochTiming | null;
}): string {
  if (input.toState === "active") {
    return "Already active.";
  }
  if (input.toState !== "activating") {
    return "Activation timing unavailable.";
  }
  if (!input.timing || !isUsableActivationEpoch(input.activationEpoch)) {
    return "Activating until next epoch boundary (timing unavailable).";
  }

  const epochsLeft = epochsUntilActive(input.activationEpoch, input.timing.currentEpoch);
  if (epochsLeft <= 0) {
    return "Already active.";
  }

  const etaMs = estimateMsUntilActive(input.activationEpoch, input.timing);
  const epochLabel =
    epochsLeft === 1 ? "≈1 epoch left" : `≈${epochsLeft} epochs left`;
  if (etaMs === null) {
    return `${epochLabel} until active.`;
  }
  return `${epochLabel} until active (${formatApproxDuration(etaMs)}).`;
}

function deactivatedWithdrawLine(
  toState: StakeActivationState | null,
  account: StakeAccountSummary | undefined,
  timing: EpochTiming | null,
): string {
  return formatWithdrawCooldownLine({
    toState,
    deactivationEpoch: account?.deactivationEpoch ?? null,
    timing,
  });
}

function activatedWaitLine(
  toState: StakeActivationState | null,
  account: StakeAccountSummary | undefined,
  timing: EpochTiming | null,
): string {
  return formatActivationWaitLine({
    toState,
    activationEpoch: account?.activationEpoch ?? null,
    timing,
  });
}

/**
 * Fill Vortex validator display names onto activate/deactivate events (best-effort).
 * Prefer `enrichStakeValidatorNames`; the old name remains as an alias.
 */
export async function enrichStakeValidatorNames(events: NotifyEvent[]): Promise<void> {
  const named = events.filter(
    (
      event,
    ): event is Extract<
      NotifyEvent,
      { kind: "activated" | "deactivated" | "withdrawable" | "withdrawn" }
    > =>
      (event.kind === "activated" ||
        event.kind === "deactivated" ||
        event.kind === "withdrawable" ||
        event.kind === "withdrawn") &&
      Boolean(event.voter),
  );
  if (named.length === 0) {
    return;
  }

  const names = await lookupValidatorNames(
    named.map((event) => event.voter!).filter(Boolean),
  );
  for (const event of named) {
    if (!event.voter) {
      continue;
    }
    event.validatorName = names.get(event.voter) ?? null;
  }
}

/** @deprecated Use enrichStakeValidatorNames — kept for call-site compatibility. */
export async function enrichActivatedValidatorNames(events: NotifyEvent[]): Promise<void> {
  await enrichStakeValidatorNames(events);
}

/**
 * On first prime / re-enable, steady `active` stakes and old `inactive` stakes
 * stay silent (otherwise every wallet spam-alerts). In-flight `activating` /
 * `deactivating` stakes still get a catch-up, and stakes that just finished
 * cooldown this epoch (`inactive` with deactivationEpoch === current-1) get a
 * ready-to-withdraw catch-up.
 */
export function detectInFlightPrimeEvents(
  currentAccounts: Map<string, StakeAccountSummary[]>,
  timing: EpochTiming | null = null,
): NotifyEvent[] {
  const current = snapshotFromAccounts(currentAccounts, timing?.currentEpoch ?? null);
  const accountsByPubkey = indexAccountsByPubkey(currentAccounts);
  const events: NotifyEvent[] = [];

  for (const [pubkey, snap] of Object.entries(current)) {
    const account = accountsByPubkey.get(pubkey);
    const sol = lamportsToSol(snap.lamports);
    if (snap.state === "activating") {
      events.push({
        kind: "activated",
        wallet: snap.wallet,
        stakePubkey: pubkey,
        fromState: null,
        toState: snap.state,
        sol,
        voter: account?.voter ?? snap.voter ?? null,
        validatorName: null,
        activationLine: activatedWaitLine(snap.state, account, timing),
      });
    } else if (snap.state === "deactivating") {
      events.push({
        kind: "deactivated",
        wallet: snap.wallet,
        stakePubkey: pubkey,
        fromState: "active",
        toState: snap.state,
        sol,
        voter: account?.voter ?? snap.voter ?? null,
        validatorName: null,
        withdrawLine: deactivatedWithdrawLine(snap.state, account, timing),
      });
    } else if (
      snap.state === "inactive" &&
      timing &&
      isUsableDeactivationEpoch(account?.deactivationEpoch ?? snap.deactivationEpoch) &&
      (account?.deactivationEpoch ?? snap.deactivationEpoch) === timing.currentEpoch - 1
    ) {
      events.push({
        kind: "withdrawable",
        wallet: snap.wallet,
        stakePubkey: pubkey,
        fromState: "deactivating",
        sol,
        voter: account?.voter ?? snap.voter ?? null,
        validatorName: null,
      });
    }
  }

  return events;
}

/** Compare previous last-seen stake snapshots to the latest discovery results. */
export function detectStakeEvents(
  previous: Record<string, NotifyStakeSnapshot>,
  currentAccounts: Map<string, StakeAccountSummary[]>,
  timing: EpochTiming | null = null,
): NotifyEvent[] {
  const current = snapshotFromAccounts(currentAccounts, timing?.currentEpoch ?? null);
  const accountsByPubkey = indexAccountsByPubkey(currentAccounts);
  const events: NotifyEvent[] = [];

  for (const [pubkey, snap] of Object.entries(current)) {
    const prev = previous[pubkey];
    const sol = lamportsToSol(snap.lamports);
    const account = accountsByPubkey.get(pubkey);

    if (!prev) {
      if (snap.state === "active" || snap.state === "activating") {
        events.push({
          kind: "activated",
          wallet: snap.wallet,
          stakePubkey: pubkey,
          fromState: null,
          toState: snap.state,
          sol,
          voter: account?.voter ?? null,
          validatorName: null,
          activationLine: activatedWaitLine(snap.state, account, timing),
        });
      } else if (snap.state === "deactivating") {
        events.push({
          kind: "deactivated",
          wallet: snap.wallet,
          stakePubkey: pubkey,
          fromState: null,
          toState: snap.state,
          sol,
          voter: account?.voter ?? snap.voter ?? null,
          validatorName: null,
          withdrawLine: deactivatedWithdrawLine(snap.state, account, timing),
        });
      } else if (snap.state === "inactive") {
        // Newly seen inactive with cooldown already finished (notify-layer).
        // Same-epoch undelegate is tracked as deactivating above until epoch end.
        events.push({
          kind: "withdrawable",
          wallet: snap.wallet,
          stakePubkey: pubkey,
          fromState: null,
          sol,
          voter: account?.voter ?? snap.voter ?? null,
          validatorName: null,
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

    const unstakeStartedTransition =
      (prev.state === "active" || prev.state === "activating") && snap.state === "deactivating";

    const becameWithdrawableTransition =
      ((prev.state === "active" || prev.state === "activating" || prev.state === "deactivating") &&
        snap.state === "inactive");

    if (activatedTransition) {
      events.push({
        kind: "activated",
        wallet: snap.wallet,
        stakePubkey: pubkey,
        fromState: prev.state,
        toState: snap.state,
        sol,
        voter: account?.voter ?? null,
        validatorName: null,
        activationLine: activatedWaitLine(snap.state, account, timing),
      });
    } else if (unstakeStartedTransition) {
      events.push({
        kind: "deactivated",
        wallet: snap.wallet,
        stakePubkey: pubkey,
        fromState: prev.state,
        toState: snap.state,
        sol,
        voter: account?.voter ?? prev.voter ?? snap.voter ?? null,
        validatorName: null,
        withdrawLine: deactivatedWithdrawLine(snap.state, account, timing),
      });
    } else if (becameWithdrawableTransition) {
      events.push({
        kind: "withdrawable",
        wallet: snap.wallet,
        stakePubkey: pubkey,
        fromState: prev.state,
        sol,
        voter: account?.voter ?? prev.voter ?? snap.voter ?? null,
        validatorName: null,
      });
    }
  }

  for (const [pubkey, prev] of Object.entries(previous)) {
    if (current[pubkey]) {
      continue;
    }
    if (prev.state === "inactive") {
      // Account closed after ready-to-withdraw — confirm withdrawal separately.
      events.push({
        kind: "withdrawn",
        wallet: prev.wallet,
        stakePubkey: pubkey,
        fromState: prev.state,
        sol: lamportsToSol(prev.lamports),
        voter: prev.voter ?? null,
        validatorName: null,
      });
      continue;
    }
    events.push({
      kind: "deactivated",
      wallet: prev.wallet,
      stakePubkey: pubkey,
      fromState: prev.state,
      toState: null,
      sol: lamportsToSol(prev.lamports),
      voter: prev.voter ?? null,
      validatorName: null,
      withdrawLine: deactivatedWithdrawLine(null, undefined, timing),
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
  const withdrawable = events.filter((e) => e.kind === "withdrawable");
  const withdrawn = events.filter((e) => e.kind === "withdrawn");

  const messages: string[] = [];

  if (rewards.length > 0) {
    const byEpoch = new Map<number, Extract<NotifyEvent, { kind: "reward" }>[]>();
    for (const event of rewards) {
      const list = byEpoch.get(event.epoch) ?? [];
      list.push(event);
      byEpoch.set(event.epoch, list);
    }

    // Option D mini-statement: title with epoch, total, one row per stake, CoinGecko price attribution.
    const lines: string[] = [];
    const epochs = [...byEpoch.keys()].sort((a, b) => b - a);
    const footerPrice = rewards[0]!.priceNow;
    const footerCurrency = rewards[0]!.currency;
    const pair = `SOL/${footerCurrency.toUpperCase()}`;

    for (const epoch of epochs) {
      const epochEvents = byEpoch.get(epoch)!;
      const totalSol = epochEvents.reduce((sum, e) => sum + e.sol, 0);
      const totalFiat = epochEvents.reduce((sum, e) => sum + e.fiatNow, 0);
      if (lines.length > 0) {
        lines.push("");
      }
      lines.push(
        `💰 <b>Epoch ${epoch} rewards</b>`,
        "",
        `Total   +${escapeHtml(formatRewardSol(totalSol))} SOL · ${escapeHtml(
          formatFiatAmount(totalFiat, footerCurrency),
        )}`,
        "",
      );
      for (const event of epochEvents) {
        lines.push(
          `<code>${escapeHtml(shortAddress(event.wallet))}</code> / <code>${escapeHtml(
            shortAddress(event.stakePubkey),
          )}</code>    +${escapeHtml(formatRewardSol(event.sol))} SOL · ${escapeHtml(
            formatFiatAmount(event.fiatNow, event.currency),
          )}`,
        );
      }
    }
    lines.push(
      "",
      `${escapeHtml(pair)} ${escapeHtml(formatFiatAmount(footerPrice, footerCurrency))}`,
      formatCoinGeckoAttributionHtml(),
    );
    messages.push(lines.join("\n"));
  }

  for (const event of activated) {
    if (event.kind !== "activated") {
      continue;
    }
    const title = event.toState === "active" ? "Stake active" : "Stake activating";
    messages.push(
      formatStakeAlertCard({
        emoji: "🔵",
        title,
        sol: event.sol,
        voter: event.voter,
        validatorName: event.validatorName,
        detail: event.activationLine,
        wallet: event.wallet,
        stakePubkey: event.stakePubkey,
      }),
    );
  }

  for (const event of deactivated) {
    if (event.kind !== "deactivated") {
      continue;
    }
    const closed = event.toState === null;
    messages.push(
      formatStakeAlertCard({
        emoji: closed ? "⚪" : "🟠",
        title: closed ? "Stake closed" : "Unstaking started",
        sol: event.sol,
        voter: event.voter,
        validatorName: event.validatorName,
        detail: event.withdrawLine,
        wallet: event.wallet,
        stakePubkey: event.stakePubkey,
      }),
    );
  }

  for (const event of withdrawable) {
    if (event.kind !== "withdrawable") {
      continue;
    }
    messages.push(
      formatStakeAlertCard({
        emoji: "🟢",
        title: "Ready to withdraw",
        sol: event.sol,
        voter: event.voter,
        validatorName: event.validatorName,
        detail: "Cooldown finished — withdraw anytime.",
        wallet: event.wallet,
        stakePubkey: event.stakePubkey,
      }),
    );
  }

  for (const event of withdrawn) {
    if (event.kind !== "withdrawn") {
      continue;
    }
    messages.push(
      formatStakeAlertCard({
        emoji: "⚪",
        title: "Stake withdrawn",
        sol: event.sol,
        voter: event.voter,
        validatorName: event.validatorName,
        detail: "Stake account closed — SOL withdrawn.",
        wallet: event.wallet,
        stakePubkey: event.stakePubkey,
      }),
    );
  }

  return messages;
}

function formatQuietHoursLine(state: UserNotifyState): string {
  if (state.quietStartHour === null || state.quietEndHour === null) {
    return "Quiet hours (UTC): off";
  }
  const start = String(state.quietStartHour).padStart(2, "0");
  const end = String(state.quietEndHour).padStart(2, "0");
  const active = isQuietHoursActive(state) ? " · active now" : "";
  return `Quiet hours (UTC): ${start}:00→${end}:00${active}`;
}

function formatAlertsLine(state: UserNotifyState): string {
  const alerts = { ...defaultNotifyAlertPrefs(), ...state.alerts };
  const parts = (Object.keys(alerts) as NotifyAlertKind[]).map(
    (kind) => `${kind}:${alerts[kind] ? "on" : "off"}`,
  );
  return `Alert types: ${parts.join(" · ")}`;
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
    formatQuietHoursLine(state),
    formatAlertsLine(state),
  ];
  if (state.lastError) {
    lines.push(`Last error: ${state.lastError}`);
  }
  lines.push("");
  lines.push("Use /notify on|off|status");
  lines.push("Quiet hours: /notify quiet <startHour> <endHour> (UTC) · /notify quiet off");
  lines.push(
    "Alert toggles: /notify alerts · /notify alerts <reward|activated|deactivated|withdrawable|withdrawn> <on|off>",
  );
  return lines.join("\n");
}

function withdrawReadyTimerKey(telegramUserId: number, stakePubkey: string): string {
  return `${telegramUserId}:${stakePubkey}`;
}

function clearWithdrawReadyTimer(telegramUserId: number, stakePubkey: string): void {
  const key = withdrawReadyTimerKey(telegramUserId, stakePubkey);
  const existing = withdrawReadyTimers.get(key);
  if (existing) {
    clearTimeout(existing);
    withdrawReadyTimers.delete(key);
  }
}

function clearAllWithdrawReadyTimers(): void {
  for (const timer of withdrawReadyTimers.values()) {
    clearTimeout(timer);
  }
  withdrawReadyTimers.clear();
}

/**
 * Arm one-shot timers so "SOL ready to withdraw" fires near the epoch boundary
 * instead of waiting for the next 5-minute poll (when users often withdraw first).
 */
export function armWithdrawReadyTimers(
  bot: Telegraf,
  telegramUserId: number,
  state: UserNotifyState,
  timing: EpochTiming | null,
): void {
  if (!state.enabled || !timing) {
    return;
  }

  const liveKeys = new Set<string>();
  for (const [pubkey, snap] of Object.entries(state.stakes)) {
    if (snap.state !== "deactivating" || !isUsableDeactivationEpoch(snap.deactivationEpoch)) {
      clearWithdrawReadyTimer(telegramUserId, pubkey);
      continue;
    }

    liveKeys.add(pubkey);
    const etaMs = estimateMsUntilWithdrawable(snap.deactivationEpoch, timing);
    if (etaMs === null) {
      continue;
    }

    const delay = Math.max(WITHDRAW_READY_MIN_DELAY_MS, etaMs + WITHDRAW_READY_BUFFER_MS);
    const key = withdrawReadyTimerKey(telegramUserId, pubkey);
    const existing = withdrawReadyTimers.get(key);
    if (existing) {
      clearTimeout(existing);
    }

    const timer = setTimeout(() => {
      withdrawReadyTimers.delete(key);
      void checkAndNotifyWithdrawable(bot, telegramUserId, pubkey).catch((err) => {
        const detail = err instanceof Error ? err.message : String(err);
        console.error(
          `Withdraw-ready check failed for user ${telegramUserId} stake ${shortAddress(pubkey)}:`,
          detail,
        );
      });
    }, delay);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    withdrawReadyTimers.set(key, timer);
  }

  for (const key of [...withdrawReadyTimers.keys()]) {
    if (!key.startsWith(`${telegramUserId}:`)) {
      continue;
    }
    const pubkey = key.slice(String(telegramUserId).length + 1);
    if (!liveKeys.has(pubkey)) {
      clearWithdrawReadyTimer(telegramUserId, pubkey);
    }
  }
}

async function checkAndNotifyWithdrawable(
  bot: Telegraf,
  telegramUserId: number,
  stakePubkey: string,
): Promise<void> {
  const prior = await getNotifyState(telegramUserId);
  if (!prior.enabled) {
    return;
  }
  const remembered = prior.stakes[stakePubkey];
  if (!remembered || remembered.state === "inactive") {
    // Already marked inactive (poll already notified) or unknown.
    return;
  }

  const accounts = await discoverStakeAccounts(remembered.wallet);
  const account = accounts.find((entry) => entry.pubkey === stakePubkey) ?? null;

  if (!account) {
    // Already withdrawn/closed before this timer — send the closed path once.
    const closed: NotifyEvent = {
      kind: "deactivated",
      wallet: remembered.wallet,
      stakePubkey,
      fromState: remembered.state,
      toState: null,
      sol: lamportsToSol(remembered.lamports),
      voter: remembered.voter ?? null,
      validatorName: null,
      withdrawLine: "Already closed / withdrawn — no cooldown remaining.",
    };
    await enrichStakeValidatorNames([closed]);
    await deliverEvents(bot, telegramUserId, [closed]);
    await updateUserState(telegramUserId, (current) => {
      const stakes = { ...current.stakes };
      delete stakes[stakePubkey];
      return { ...current, stakes };
    });
    console.log(
      `Sent closed-stake alert to user ${telegramUserId} for stake ${shortAddress(stakePubkey)} (gone at withdraw-ready check).`,
    );
    return;
  }

  // Align with wallets: do not claim ready while still in the deactivation epoch
  // (includes same-epoch undelegate, which is inactive on-chain but still counting down in UIs).
  const deact = account.deactivationEpoch ?? remembered.deactivationEpoch ?? null;
  if (account.state !== "inactive") {
    // Still cooling down — re-arm on next poll.
    return;
  }
  if (isUsableDeactivationEpoch(deact)) {
    let currentEpoch: number;
    try {
      const epochInfo = await withRpc("reading epoch info for withdraw-ready check", () =>
        connection().getEpochInfo(),
      );
      currentEpoch = epochInfo.epoch;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.warn(
        `Withdraw-ready epoch check failed for user ${telegramUserId} stake ${shortAddress(stakePubkey)}: ${detail}`,
      );
      return;
    }
    if (!isEpochCooldownComplete(deact, currentEpoch)) {
      return;
    }
  }

  const event: NotifyEvent = {
    kind: "withdrawable",
    wallet: remembered.wallet,
    stakePubkey,
    fromState: remembered.state,
    sol: account.sol,
    voter: account.voter ?? remembered.voter ?? null,
    validatorName: null,
  };
  await enrichStakeValidatorNames([event]);
  await deliverEvents(bot, telegramUserId, [event]);

  // Persist inactive snapshot so the next poll does not re-send.
  await updateUserState(telegramUserId, (current) => {
    const stakes = { ...current.stakes };
    stakes[stakePubkey] = {
      state: "inactive",
      wallet: remembered.wallet,
      lamports: account.lamports,
      voter: account.voter ?? remembered.voter ?? null,
      deactivationEpoch: account.deactivationEpoch ?? remembered.deactivationEpoch ?? null,
    };
    return { ...current, stakes };
  });

  console.log(
    `Sent withdraw-ready alert to user ${telegramUserId} for stake ${shortAddress(stakePubkey)}.`,
  );
}

/**
 * Poll one user: discover stakes, detect reward/activation changes, persist last-seen.
 * When not yet primed, baselines silently (no Telegram messages).
 */
export async function pollUserNotifications(
  telegramUserId: number,
): Promise<{
  events: NotifyEvent[];
  primedNow: boolean;
  state: UserNotifyState;
  timing: EpochTiming | null;
}> {
  const prior = await getNotifyState(telegramUserId);
  if (!prior.enabled) {
    return { events: [], primedNow: false, state: prior, timing: null };
  }

  const wallets = await listWallets(telegramUserId);
  if (wallets.length === 0) {
    const state = await updateUserState(telegramUserId, (current) => ({
      ...current,
      lastPollAt: new Date().toISOString(),
      lastError: null,
      stakes: {},
    }));
    return { events: [], primedNow: false, state, timing: null };
  }

  try {
    const conn = connection();
    const epochInfo = await withRpc("reading epoch info", () => conn.getEpochInfo());
    const currentEpoch = epochInfo.epoch;
    const lastCompleted = Math.max(0, currentEpoch - 1);

    let slotsPerEpoch: number | null = null;
    try {
      const schedule = await withRpc("reading epoch schedule", () => conn.getEpochSchedule());
      if (typeof schedule.slotsPerEpoch === "number" && schedule.slotsPerEpoch > 0) {
        slotsPerEpoch = schedule.slotsPerEpoch;
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.warn(`Epoch schedule unavailable; using fallback epoch timing: ${detail}`);
    }

    let observedMsPerSlot: number | null = null;
    try {
      const samples = await withRpc("reading recent performance samples", () =>
        conn.getRecentPerformanceSamples(PERF_SAMPLE_COUNT),
      );
      observedMsPerSlot = averageMsPerSlotFromSamples(samples);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.warn(
        `Performance samples unavailable; using ${FALLBACK_MS_PER_SLOT}ms/slot fallback: ${detail}`,
      );
    }

    const timing: EpochTiming = {
      currentEpoch,
      slotIndex: epochInfo.slotIndex,
      slotsInEpoch: epochInfo.slotsInEpoch,
      slotsPerEpoch,
      msPerSlot: resolveMsPerSlot(observedMsPerSlot),
    };

    const accountsByWallet = new Map<string, StakeAccountSummary[]>();
    for (const wallet of wallets) {
      accountsByWallet.set(wallet, await discoverStakeAccounts(wallet));
    }

    if (!prior.primed) {
      const stakes = snapshotFromAccounts(accountsByWallet, currentEpoch);
      const primeEvents = detectInFlightPrimeEvents(accountsByWallet, timing);
      await enrichStakeValidatorNames(primeEvents);
      const state = await updateUserState(telegramUserId, (current) => ({
        ...current,
        primed: true,
        lastPollAt: new Date().toISOString(),
        lastError: null,
        lastRewardEpoch: lastCompleted,
        stakes,
      }));
      return { events: primeEvents, primedNow: true, state, timing };
    }

    const currency = await getUserCurrency(telegramUserId);
    const quoteNow = await getSolFiatPrice(currency);
    const stakeEvents = detectStakeEvents(prior.stakes, accountsByWallet, timing);
    await enrichStakeValidatorNames(stakeEvents);
    const { events: rewardEvents, scannedThroughEpoch } = await detectRewardEvents(
      conn,
      accountsByWallet,
      prior.lastRewardEpoch,
      currentEpoch,
      quoteNow.price,
      currency,
    );

    const events = [...rewardEvents, ...stakeEvents];
    const stakes = snapshotFromAccounts(accountsByWallet, currentEpoch);
    const state = await updateUserState(telegramUserId, (current) => ({
      ...current,
      lastPollAt: new Date().toISOString(),
      lastError: null,
      lastRewardEpoch: scannedThroughEpoch,
      stakes,
    }));

    return { events, primedNow: false, state, timing };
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
  const state = await getNotifyState(telegramUserId);
  const deliverable = events.filter((event) => shouldDeliverNotifyEvent(state, event.kind));
  if (deliverable.length === 0) {
    return;
  }
  const messages = formatNotifyEvents(deliverable);
  for (const text of messages) {
    try {
      await bot.telegram.sendMessage(telegramUserId, text, { parse_mode: "HTML" });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(`Failed to send notification to ${telegramUserId}:`, detail);
    }
  }
}

/**
 * Live epoch timing from RPC (epoch info + schedule + recent performance samples).
 * Used by `/epoch` and notification ETA math.
 */
export async function fetchLiveEpochTiming(): Promise<EpochTiming> {
  const conn = connection();
  const epochInfo = await withRpc("reading epoch info", () => conn.getEpochInfo());

  let slotsPerEpoch: number | null = null;
  try {
    const schedule = await withRpc("reading epoch schedule", () => conn.getEpochSchedule());
    if (typeof schedule.slotsPerEpoch === "number" && schedule.slotsPerEpoch > 0) {
      slotsPerEpoch = schedule.slotsPerEpoch;
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.warn(`Epoch schedule unavailable; using fallback epoch timing: ${detail}`);
  }

  let observedMsPerSlot: number | null = null;
  try {
    const samples = await withRpc("reading recent performance samples", () =>
      conn.getRecentPerformanceSamples(PERF_SAMPLE_COUNT),
    );
    observedMsPerSlot = averageMsPerSlotFromSamples(samples);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.warn(
      `Performance samples unavailable; using ${FALLBACK_MS_PER_SLOT}ms/slot fallback: ${detail}`,
    );
  }

  return {
    currentEpoch: epochInfo.epoch,
    slotIndex: epochInfo.slotIndex,
    slotsInEpoch: epochInfo.slotsInEpoch,
    slotsPerEpoch,
    msPerSlot: resolveMsPerSlot(observedMsPerSlot),
  };
}

export function formatEpochStatus(timing: EpochTiming): string {
  const slotsLeft = Math.max(0, timing.slotsInEpoch - timing.slotIndex);
  const msLeft = slotsLeft * timing.msPerSlot;
  const progress =
    timing.slotsInEpoch > 0
      ? Math.min(100, Math.max(0, (timing.slotIndex / timing.slotsInEpoch) * 100))
      : 0;
  const slotsPerEpoch = timing.slotsPerEpoch ?? timing.slotsInEpoch;
  const epochMs = slotsPerEpoch > 0 ? slotsPerEpoch * timing.msPerSlot : FALLBACK_EPOCH_MS;

  return [
    "Solana epoch",
    `Current epoch: ${timing.currentEpoch}`,
    `Progress: ${progress.toFixed(1)}% · slot ${timing.slotIndex.toLocaleString("en-US")} / ${timing.slotsInEpoch.toLocaleString("en-US")}`,
    `Slots left this epoch: ${slotsLeft.toLocaleString("en-US")}`,
    `Approx time to next epoch: ${formatApproxDuration(msLeft)}`,
    `Observed slot time: ~${Math.round(timing.msPerSlot)}ms`,
    `Approx full epoch length: ${formatApproxDuration(epochMs)}`,
  ].join("\n");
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
      armWithdrawReadyTimers(bot, userId, result.state, result.timing);
      if (result.primedNow) {
        if (result.events.length > 0) {
          await deliverEvents(bot, userId, result.events);
          console.log(
            `Notifications primed for user ${userId} with ${result.events.length} in-flight catch-up event(s).`,
          );
        } else {
          console.log(`Notifications primed for user ${userId} (silent baseline).`);
        }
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
  clearAllWithdrawReadyTimers();
}
