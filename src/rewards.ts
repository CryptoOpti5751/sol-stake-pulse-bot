import { createReadStream, createWriteStream } from "node:fs";
import { promises as fs } from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { finished } from "node:stream/promises";
import { formatPriceAndRewardsAttributionHtml } from "./attribution.js";
import {
  formatFiatAmount,
  getSolFiatPrice,
  getSolFiatPricesOnDates,
  toIsoDateUtc,
} from "./coingecko.js";
import { DEFAULT_FIAT } from "./currency.js";
import { formatSolAmount } from "./stakes.js";
import { isValidSolanaAddress } from "./wallets.js";

const LAMPORTS_PER_SOL = 1_000_000_000;
/** How many reward epochs to list per Telegram page (lifetime total is always full). */
export const DEFAULT_REWARD_EPOCHS = 15;
/** Free Vortex stake explorer — no API key. */
const VORTEX_BASE = "https://api.vx.tools";
/** Large authorities can take tens of seconds to stream. */
const VORTEX_TIMEOUT_MS = 120_000;
/** Soft cap while streaming so a pathological response cannot OOM the process. */
const MAX_STREAM_ROWS = 500_000;
/** Telegram Bot API document upload soft cap (official limit is 50 MB). */
const MAX_CSV_BYTES = 45 * 1024 * 1024;
/** ~2-day Solana epochs — used only if Vortex epoch timing is unavailable. */
const APPROX_EPOCH_MS = 2 * 24 * 60 * 60 * 1000;

export type EpochRewardRow = {
  epoch: number;
  dateIso: string;
  lamports: number;
  sol: number;
  fiatThen: number | null;
  fiatNow: number;
  priceThen: number | null;
  priceNow: number;
};

export type RewardsReport = {
  wallets: string[];
  currency: string;
  /** Unique stake accounts seen in the authority rewards stream (includes inactive/closed historically). */
  stakeAccountCount: number;
  /** Epochs that had a positive inflation reward. */
  epochsWithRewards: number;
  /** Oldest / newest epoch that contributed to the lifetime total. */
  firstEpoch: number;
  lastEpoch: number;
  /** Epoch rows shown on this page (newest-first within the page). */
  rows: EpochRewardRow[];
  /** True when more reward epochs exist beyond this page. */
  rowsTruncated: boolean;
  /** Zero-based page index into newest-first epoch list. */
  pageOffset: number;
  pageSize: number;
  hasOlder: boolean;
  hasNewer: boolean;
  totalLamports: number;
  totalSol: number;
  /** Fiat-then for displayed rows only (null if any displayed row lacks a historical price). */
  totalFiatThen: number | null;
  totalFiatNow: number;
  priceNow: number;
  /** Roles used per wallet when fetching Vortex data. */
  rolesUsed: Array<"withdrawer" | "staker">;
  /** When set, statement totals/meta describe the active filter set. */
  filterSummary?: string[];
  /** Unfiltered lifetime SOL (shown when filters are active). */
  lifetimeTotalSol?: number;
};

export type LifetimeRewardBundle = {
  wallets: string[];
  rolesUsed: Array<"withdrawer" | "staker">;
  stakeAccountCount: number;
  /** Newest-first epochs with positive inflation rewards. */
  epochLamports: Array<{ epoch: number; lamports: number }>;
  totalLamports: number;
  detailPath: string;
  detailRowCount: number;
};

export type RewardsBuildResult = {
  report: RewardsReport;
  bundle: LifetimeRewardBundle;
};

export class VortexRewardsError extends Error {
  readonly status: number | null;
  readonly code: "not_found" | "too_large" | "timeout" | "bad_request" | "upstream";

  constructor(
    message: string,
    options: {
      status?: number | null;
      code: VortexRewardsError["code"];
      cause?: unknown;
    },
  ) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "VortexRewardsError";
    this.status = options.status ?? null;
    this.code = options.code;
  }
}

type VortexRole = "withdrawer" | "staker";

type VortexRewardRow = {
  epoch?: unknown;
  stakeAccount?: unknown;
  voteKey?: unknown;
  name?: unknown;
  state?: unknown;
  delegatedStake?: unknown;
  effective?: unknown;
  inflationReward?: unknown;
  blockReward?: unknown;
  locked?: unknown;
};

type DetailRewardRow = {
  authority: string;
  role: VortexRole;
  epoch: number;
  stakeAccount: string;
  voteKey: string | null;
  name: string | null;
  state: string | null;
  delegatedStake: number | null;
  effective: number | null;
  inflationReward: number;
  blockReward: number | null;
  locked: boolean | null;
};

type AuthorityRewardAggregate = {
  lamportsByEpoch: Map<number, number>;
  stakeAccounts: Set<string>;
  role: VortexRole;
  rowCount: number;
};

type DetailSink = {
  write(row: DetailRewardRow): Promise<void>;
};

function lamportsToSol(lamports: number): number {
  return lamports / LAMPORTS_PER_SOL;
}

export function shortRewardsAddress(address: string): string {
  if (address.length <= 12) {
    return address;
  }
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

function shortAddress(address: string): string {
  return shortRewardsAddress(address);
}

/** Escape text for Telegram HTML parse mode. */
function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** SOL formatting that keeps sub-0.0001 rewards visible (up to lamport precision). */
export function formatRewardSolForDisplay(sol: number): string {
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

function formatRewardSol(sol: number): string {
  return formatRewardSolForDisplay(sol);
}

function formatSolCsv(lamports: number | null): string {
  if (lamports === null) {
    return "";
  }
  return (lamports / LAMPORTS_PER_SOL).toFixed(9).replace(/\.?0+$/, "") || "0";
}

function csvEscape(value: string): string {
  if (/[",\n\r]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

const MONTH_SHORT = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

/** `2026-03-04` → `Mar 4, 2026` (friendlier for new stakers than ISO). */
export function formatFriendlyDateForRewards(dateIso: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateIso.trim());
  if (!match) {
    return dateIso;
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31
  ) {
    return dateIso;
  }
  return `${MONTH_SHORT[month - 1]} ${day}, ${year}`;
}

function formatFriendlyDate(dateIso: string): string {
  return formatFriendlyDateForRewards(dateIso);
}

/**
 * Statement / bank-receipt epoch blocks for Telegram (Option C).
 * Date-first, +SOL as the action line, fiat as a quieter “was / now” line.
 *
 * Example:
 *   Mar 4, 2026 · epoch 1104
 *   +0.0372 SOL
 *   was $5.12 · now $5.40
 */
function formatStatementEpochBlocks(report: RewardsReport): string {
  const blocks = report.rows.map((row) => {
    const fiatLine =
      row.fiatThen === null
        ? `was n/a · now ${formatFiatAmount(row.fiatNow, report.currency)}`
        : `was ${formatFiatAmount(row.fiatThen, report.currency)} · now ${formatFiatAmount(row.fiatNow, report.currency)}`;
    return [
      `${formatFriendlyDate(row.dateIso)} · epoch ${row.epoch}`,
      `+${formatRewardSol(row.sol)} SOL`,
      fiatLine,
    ].join("\n");
  });
  return blocks.join("\n\n");
}

function userMessageForStatus(status: number, bodyText: string): {
  message: string;
  code: VortexRewardsError["code"];
} {
  const trimmed = bodyText.trim().slice(0, 280);
  if (status === 404) {
    return {
      code: "not_found",
      message:
        "Vortex has no stake-authority history for this wallet as withdrawer/staker (no rewards indexed, or not an authority in those roles).",
    };
  }
  if (status === 422) {
    return {
      code: "too_large",
      message:
        "This wallet has controlled more than 100,000 stake accounts historically. Vortex cannot export a full rewards stream for authorities that large.",
    };
  }
  if (status === 400) {
    return {
      code: "bad_request",
      message: trimmed
        ? `Vortex rejected the rewards request: ${trimmed}`
        : "Vortex rejected the rewards request (bad address or parameters).",
    };
  }
  return {
    code: "upstream",
    message: trimmed
      ? `Vortex rewards API failed (HTTP ${status}): ${trimmed}`
      : `Vortex rewards API failed (HTTP ${status}).`,
  };
}

function isAbortError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const name = "name" in err ? String((err as { name?: unknown }).name) : "";
  return name === "AbortError" || name === "TimeoutError";
}

async function readResponseText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "";
  }
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asStringOrNull(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function asBooleanOrNull(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function parseDetailLine(
  line: string,
  authority: string,
  role: VortexRole,
): DetailRewardRow | null {
  let parsed: VortexRewardRow;
  try {
    parsed = JSON.parse(line) as VortexRewardRow;
  } catch {
    return null;
  }
  const epoch = parsed.epoch;
  const stakeAccount = parsed.stakeAccount;
  if (typeof epoch !== "number" || !Number.isFinite(epoch)) {
    return null;
  }
  if (typeof stakeAccount !== "string" || !stakeAccount) {
    return null;
  }
  const reward = asFiniteNumber(parsed.inflationReward);
  return {
    authority,
    role,
    epoch,
    stakeAccount,
    voteKey: asStringOrNull(parsed.voteKey),
    name: asStringOrNull(parsed.name),
    state: asStringOrNull(parsed.state),
    delegatedStake: asFiniteNumber(parsed.delegatedStake),
    effective: asFiniteNumber(parsed.effective),
    inflationReward: reward === null ? 0 : Math.max(0, reward),
    blockReward: asFiniteNumber(parsed.blockReward),
    locked: asBooleanOrNull(parsed.locked),
  };
}

async function createDetailSink(detailPath: string): Promise<{
  sink: DetailSink;
  close: () => Promise<void>;
}> {
  await fs.mkdir(path.dirname(detailPath), { recursive: true });
  const stream = createWriteStream(detailPath, { encoding: "utf8", flags: "w" });
  let chain: Promise<void> = Promise.resolve();

  const sink: DetailSink = {
    write(row: DetailRewardRow): Promise<void> {
      const line = `${JSON.stringify(row)}\n`;
      chain = chain.then(
        () =>
          new Promise<void>((resolve, reject) => {
            stream.write(line, (err) => {
              if (err) {
                reject(err);
                return;
              }
              resolve();
            });
          }),
      );
      return chain;
    },
  };

  return {
    sink,
    close: async () => {
      await chain;
      stream.end();
      await finished(stream);
    },
  };
}

async function consumeJsonlRewards(
  res: Response,
  into: { lamportsByEpoch: Map<number, number>; stakeAccounts: Set<string> },
  authority: string,
  role: VortexRole,
  detail: DetailSink | null,
): Promise<number> {
  if (!res.body) {
    const text = await readResponseText(res);
    return consumeJsonlText(text, into, authority, role, detail);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let rows = 0;

  const handleLine = async (line: string): Promise<void> => {
    const parsed = parseDetailLine(line, authority, role);
    if (!parsed) {
      return;
    }
    rows += 1;
    if (rows > MAX_STREAM_ROWS) {
      throw new VortexRewardsError(
        `Vortex rewards stream exceeded ${MAX_STREAM_ROWS.toLocaleString("en-US")} rows; refusing to continue.`,
        { status: null, code: "too_large" },
      );
    }
    into.stakeAccounts.add(parsed.stakeAccount);
    if (parsed.inflationReward > 0) {
      into.lamportsByEpoch.set(
        parsed.epoch,
        (into.lamportsByEpoch.get(parsed.epoch) ?? 0) + parsed.inflationReward,
      );
    }
    if (detail) {
      await detail.write(parsed);
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    pending += decoder.decode(value, { stream: true });
    let newline = pending.indexOf("\n");
    while (newline !== -1) {
      const line = pending.slice(0, newline).trim();
      pending = pending.slice(newline + 1);
      if (line) {
        await handleLine(line);
      }
      newline = pending.indexOf("\n");
    }
  }

  pending += decoder.decode();
  const last = pending.trim();
  if (last) {
    await handleLine(last);
  }

  return rows;
}

async function consumeJsonlText(
  text: string,
  into: { lamportsByEpoch: Map<number, number>; stakeAccounts: Set<string> },
  authority: string,
  role: VortexRole,
  detail: DetailSink | null,
): Promise<number> {
  let rows = 0;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    const parsed = parseDetailLine(line, authority, role);
    if (!parsed) {
      continue;
    }
    rows += 1;
    if (rows > MAX_STREAM_ROWS) {
      throw new VortexRewardsError(
        `Vortex rewards stream exceeded ${MAX_STREAM_ROWS.toLocaleString("en-US")} rows; refusing to continue.`,
        { status: null, code: "too_large" },
      );
    }
    into.stakeAccounts.add(parsed.stakeAccount);
    if (parsed.inflationReward > 0) {
      into.lamportsByEpoch.set(
        parsed.epoch,
        (into.lamportsByEpoch.get(parsed.epoch) ?? 0) + parsed.inflationReward,
      );
    }
    if (detail) {
      await detail.write(parsed);
    }
  }
  return rows;
}

/**
 * Stream every (epoch, stakeAccount) reward row for an authority role from the
 * free Vortex API. Prefer `withdrawer` (wallet that receives / can withdraw rewards).
 */
async function fetchAuthorityRewards(
  address: string,
  role: VortexRole,
  detail: DetailSink | null,
): Promise<AuthorityRewardAggregate | null> {
  const url = new URL(`${VORTEX_BASE}/stake/authority/rewards`);
  url.searchParams.set("address", address);
  url.searchParams.set("role", role);
  url.searchParams.set("format", "jsonl");
  url.searchParams.set("units", "lamports");

  let res: Response;
  try {
    res = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/x-ndjson, application/json, text/plain" },
      signal: AbortSignal.timeout(VORTEX_TIMEOUT_MS),
    });
  } catch (err) {
    if (isAbortError(err)) {
      throw new VortexRewardsError(
        `Vortex rewards timed out after ${Math.round(VORTEX_TIMEOUT_MS / 1000)}s for ${shortAddress(address)}. Large authorities can take a while — try again, or pass a single wallet.`,
        { status: null, code: "timeout", cause: err },
      );
    }
    const detailMsg = err instanceof Error ? err.message : String(err);
    throw new VortexRewardsError(`Could not reach Vortex rewards API: ${detailMsg}`, {
      status: null,
      code: "upstream",
      cause: err,
    });
  }

  if (res.status === 404) {
    return null;
  }

  if (!res.ok) {
    const bodyText = await readResponseText(res);
    const mapped = userMessageForStatus(res.status, bodyText);
    throw new VortexRewardsError(mapped.message, { status: res.status, code: mapped.code });
  }

  const lamportsByEpoch = new Map<number, number>();
  const stakeAccounts = new Set<string>();
  let rowCount: number;
  try {
    rowCount = await consumeJsonlRewards(res, { lamportsByEpoch, stakeAccounts }, address, role, detail);
  } catch (err) {
    if (err instanceof VortexRewardsError) {
      throw err;
    }
    if (isAbortError(err)) {
      throw new VortexRewardsError(
        `Vortex rewards timed out while streaming ${shortAddress(address)}. Try again in a moment.`,
        { status: null, code: "timeout", cause: err },
      );
    }
    const detailMsg = err instanceof Error ? err.message : String(err);
    throw new VortexRewardsError(`Failed while reading Vortex rewards stream: ${detailMsg}`, {
      status: null,
      code: "upstream",
      cause: err,
    });
  }

  return { lamportsByEpoch, stakeAccounts, role, rowCount };
}

/**
 * Prefer withdrawer (matches “wallet received”); fall back to staker when the
 * address is not indexed as a withdrawer authority.
 */
async function fetchRewardsForWallet(
  address: string,
  detail: DetailSink | null,
): Promise<AuthorityRewardAggregate | null> {
  const asWithdrawer = await fetchAuthorityRewards(address, "withdrawer", detail);
  if (asWithdrawer && (asWithdrawer.rowCount > 0 || asWithdrawer.stakeAccounts.size > 0)) {
    return asWithdrawer;
  }
  const asStaker = await fetchAuthorityRewards(address, "staker", detail);
  if (asStaker && (asStaker.rowCount > 0 || asStaker.stakeAccounts.size > 0)) {
    return asStaker;
  }
  // Explicit empty withdrawer stream (200 with no rows) beats a later staker miss.
  return asWithdrawer ?? asStaker;
}

export async function resolveRewardsEpochDateIso(
  epoch: number,
  newestEpoch: number,
): Promise<string> {
  return resolveEpochDateIso(epoch, newestEpoch);
}

async function resolveEpochDateIso(epoch: number, newestEpoch: number): Promise<string> {
  const url = new URL(`${VORTEX_BASE}/epoch`);
  url.searchParams.set("epoch", String(epoch));

  try {
    const res = await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.ok) {
      const body = (await res.json()) as {
        endTime?: number | null;
        startTime?: number | null;
      };
      // Rewards for epoch N are credited around the epoch boundary (endTime).
      const seconds =
        typeof body.endTime === "number" && body.endTime > 0
          ? body.endTime
          : typeof body.startTime === "number" && body.startTime > 0
            ? body.startTime
            : null;
      if (seconds !== null) {
        return toIsoDateUtc(seconds * 1000);
      }
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.warn(`Vortex /epoch ${epoch} date lookup failed: ${detail}`);
  }

  const approxMs = Date.now() - Math.max(0, newestEpoch - epoch) * APPROX_EPOCH_MS;
  return toIsoDateUtc(approxMs);
}

/**
 * Fetch lifetime Vortex reward history for wallets, write normalized detail JSONL
 * for CSV export, and return epoch aggregates for paging.
 */
export async function fetchLifetimeRewardBundle(
  walletAddresses: string[],
  detailPath: string,
): Promise<LifetimeRewardBundle> {
  const wallets = [...new Set(walletAddresses.map((w) => w.trim()).filter(Boolean))];
  if (wallets.length === 0) {
    throw new Error("No wallets provided");
  }
  for (const wallet of wallets) {
    if (!isValidSolanaAddress(wallet)) {
      throw new Error(`Invalid Solana address: ${wallet}`);
    }
  }

  const { sink, close } = await createDetailSink(detailPath);
  const lamportsByEpoch = new Map<number, number>();
  const stakeAccounts = new Set<string>();
  const rolesUsed: Array<"withdrawer" | "staker"> = [];
  let anyAuthority = false;
  let detailRowCount = 0;

  try {
    for (const wallet of wallets) {
      const aggregate = await fetchRewardsForWallet(wallet, sink);
      if (!aggregate) {
        continue;
      }
      anyAuthority = true;
      rolesUsed.push(aggregate.role);
      detailRowCount += aggregate.rowCount;
      for (const account of aggregate.stakeAccounts) {
        stakeAccounts.add(account);
      }
      for (const [epoch, lamports] of aggregate.lamportsByEpoch) {
        lamportsByEpoch.set(epoch, (lamportsByEpoch.get(epoch) ?? 0) + lamports);
      }
    }
  } catch (err) {
    await close().catch(() => undefined);
    await fs.unlink(detailPath).catch(() => undefined);
    throw err;
  }

  await close();

  if (!anyAuthority) {
    await fs.unlink(detailPath).catch(() => undefined);
    throw new VortexRewardsError(
      wallets.length === 1
        ? "Vortex has no stake-authority rewards history for this wallet as withdrawer or staker."
        : "Vortex has no stake-authority rewards history for these wallets as withdrawer or staker.",
      { status: 404, code: "not_found" },
    );
  }

  const epochLamports = [...lamportsByEpoch.entries()]
    .filter(([, lamports]) => lamports > 0)
    .sort((a, b) => b[0] - a[0])
    .map(([epoch, lamports]) => ({ epoch, lamports }));

  const totalLamports = epochLamports.reduce((sum, row) => sum + row.lamports, 0);

  return {
    wallets,
    rolesUsed: [...new Set(rolesUsed)],
    stakeAccountCount: stakeAccounts.size,
    epochLamports,
    totalLamports,
    detailPath,
    detailRowCount,
  };
}

/**
 * Build one page of the rewards report from an already-fetched lifetime bundle.
 * Lifetime totals stay stable across pages; only the shown epoch blocks change.
 */
export async function buildRewardsReportPage(
  bundle: Pick<
    LifetimeRewardBundle,
    "wallets" | "rolesUsed" | "stakeAccountCount" | "epochLamports" | "totalLamports"
  >,
  vsCurrency: string = DEFAULT_FIAT,
  pageOffset: number = 0,
  pageSize: number = DEFAULT_REWARD_EPOCHS,
  priceNowOverride?: number,
): Promise<RewardsReport> {
  const currency = vsCurrency.trim().toLowerCase() || DEFAULT_FIAT;
  const size = Math.max(1, pageSize);
  const epochsWithRewards = bundle.epochLamports.length;
  const maxPage = Math.max(0, Math.ceil(epochsWithRewards / size) - 1);
  const offset = Math.min(Math.max(0, Math.floor(pageOffset)), maxPage);
  const firstEpoch =
    epochsWithRewards > 0 ? bundle.epochLamports[epochsWithRewards - 1]!.epoch : 0;
  const lastEpoch = epochsWithRewards > 0 ? bundle.epochLamports[0]!.epoch : 0;
  const totalSol = lamportsToSol(bundle.totalLamports);

  const start = offset * size;
  const pageEpochs = bundle.epochLamports.slice(start, start + size);
  const hasNewer = offset > 0;
  const hasOlder = start + pageEpochs.length < epochsWithRewards;
  const rowsTruncated = hasOlder || hasNewer;

  const quoteNow =
    typeof priceNowOverride === "number" && Number.isFinite(priceNowOverride)
      ? { price: priceNowOverride }
      : await getSolFiatPrice(currency);
  const priceNow = quoteNow.price;

  const dateByEpoch = new Map<number, string>();
  for (const row of pageEpochs) {
    dateByEpoch.set(row.epoch, await resolveEpochDateIso(row.epoch, lastEpoch));
  }
  const historical = await getSolFiatPricesOnDates([...dateByEpoch.values()], currency);

  const rows: EpochRewardRow[] = pageEpochs.map((row) => {
    const sol = lamportsToSol(row.lamports);
    const dateIso = dateByEpoch.get(row.epoch)!;
    const priceThen = historical.get(dateIso) ?? null;
    return {
      epoch: row.epoch,
      dateIso,
      lamports: row.lamports,
      sol,
      fiatThen: priceThen === null ? null : sol * priceThen,
      fiatNow: sol * priceNow,
      priceThen,
      priceNow,
    };
  });

  const allThenPriced = rows.length > 0 && rows.every((row) => row.fiatThen !== null);
  const totalFiatThen = allThenPriced
    ? rows.reduce((sum, row) => sum + (row.fiatThen ?? 0), 0)
    : null;

  return {
    wallets: bundle.wallets,
    currency,
    stakeAccountCount: bundle.stakeAccountCount,
    epochsWithRewards,
    firstEpoch,
    lastEpoch,
    rows,
    rowsTruncated,
    pageOffset: offset,
    pageSize: size,
    hasOlder,
    hasNewer,
    totalLamports: bundle.totalLamports,
    totalSol,
    totalFiatThen,
    totalFiatNow: totalSol * priceNow,
    priceNow,
    rolesUsed: [...bundle.rolesUsed],
    filterSummary: undefined,
    lifetimeTotalSol: undefined,
  };
}

/**
 * Build a lifetime inflation-rewards report for one or more wallets.
 * Uses the free Vortex `/stake/authority/rewards` stream (inactive/closed accounts
 * included) and CoinGecko Pro for every fiat figure on displayed epochs.
 */
export async function buildRewardsReport(
  walletAddresses: string[],
  recentEpochsToShow: number = DEFAULT_REWARD_EPOCHS,
  vsCurrency: string = DEFAULT_FIAT,
  detailPath?: string,
): Promise<RewardsBuildResult> {
  const currency = vsCurrency.trim().toLowerCase() || DEFAULT_FIAT;
  const cachePath =
    detailPath ??
    path.join(
      process.env.WALLET_DATA_DIR?.trim() || path.join(process.cwd(), "data"),
      "rewards-cache",
      `tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jsonl`,
    );

  const bundle = await fetchLifetimeRewardBundle(walletAddresses, cachePath);
  const report = await buildRewardsReportPage(bundle, currency, 0, recentEpochsToShow);
  return { report, bundle };
}

/**
 * Format a rewards report for Telegram as a statement / bank-receipt layout
 * (Option C): lifetime total first, then date-first epoch entries with +SOL
 * and a quieter was/now fiat line. Send with `parse_mode: "HTML"`.
 */
export function formatRewardsReport(report: RewardsReport): string {
  const walletLabel =
    report.wallets.length === 1
      ? shortAddress(report.wallets[0]!)
      : `${report.wallets.length} wallets`;
  const pair = `SOL/${report.currency.toUpperCase()}`;
  const roleLabel = report.rolesUsed.length > 0 ? report.rolesUsed.join("+") : "withdrawer";
  const totalPages = Math.max(1, Math.ceil(report.epochsWithRewards / Math.max(1, report.pageSize)));
  const pageNumber = Math.min(report.pageOffset + 1, totalPages);

  const filtered = Boolean(report.filterSummary && report.filterSummary.length > 0);
  const title = `<b>${escapeHtml("Rewards")}</b>`;
  const walletLine = escapeHtml(walletLabel);
  const totalSolLine = `<b>${escapeHtml(`${formatRewardSol(report.totalSol)} SOL`)}</b>`;
  const totalFiatLine = escapeHtml(
    filtered
      ? `${formatFiatAmount(report.totalFiatNow, report.currency)} filtered value now`
      : `${formatFiatAmount(report.totalFiatNow, report.currency)} lifetime value now`,
  );
  const metaLine = escapeHtml(
    report.epochsWithRewards > 0
      ? `${report.stakeAccountCount} stake accounts · epochs ${report.firstEpoch}–${report.lastEpoch} · ${roleLabel}`
      : `${report.stakeAccountCount} stake accounts · ${roleLabel}`,
  );
  const filterLines =
    filtered && report.filterSummary
      ? [
          escapeHtml(`Filters: ${report.filterSummary.join(" · ")}`),
          ...(typeof report.lifetimeTotalSol === "number"
            ? [
                escapeHtml(
                  `Lifetime (unfiltered): ${formatRewardSol(report.lifetimeTotalSol)} SOL`,
                ),
              ]
            : []),
        ]
      : [];

  if (report.stakeAccountCount === 0 || report.epochsWithRewards === 0) {
    return [
      title,
      walletLine,
      "",
      totalSolLine,
      totalFiatLine,
      ...filterLines,
      "",
      escapeHtml(
        filtered
          ? "No reward epochs match these filters."
          : "No inflation rewards found in Vortex history for these wallets.",
      ),
      ...(filtered
        ? []
        : [escapeHtml("Includes inactive and closed stake accounts when indexed.")]),
      "",
      formatPriceAndRewardsAttributionHtml(),
    ].join("\n");
  }

  let pageLine: string;
  if (!report.hasOlder && !report.hasNewer) {
    pageLine = filtered
      ? "All matching reward epochs · newest first"
      : "All reward epochs · newest first";
  } else if (report.pageOffset === 0) {
    pageLine = `Page ${pageNumber} of ${totalPages} · newest first`;
  } else {
    pageLine = `Page ${pageNumber} of ${totalPages} · older epochs`;
  }

  const rule = escapeHtml("────────────────");
  const epochBlocks = escapeHtml(formatStatementEpochBlocks(report));

  return [
    title,
    walletLine,
    "",
    totalSolLine,
    totalFiatLine,
    metaLine,
    ...filterLines,
    "",
    escapeHtml(pageLine),
    "",
    rule,
    epochBlocks,
    rule,
    "",
    escapeHtml(`${pair} ${formatFiatAmount(report.priceNow, report.currency)}`),
    formatPriceAndRewardsAttributionHtml(),
  ].join("\n");
}

/** Inline keyboard for rewards paging + filters/expand/CSV. callback_data under 64 bytes. */
export function rewardsInlineKeyboard(
  sessionId: string,
  pageOffset: number,
  hasOlder: boolean,
  hasNewer: boolean,
  options?: { filtersActive?: boolean },
): {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
} {
  const navRow: Array<{ text: string; callback_data: string }> = [];
  if (hasNewer) {
    navRow.push({
      text: "Show newer",
      callback_data: `rp:${sessionId}:${pageOffset - 1}`,
    });
  }
  if (hasOlder) {
    navRow.push({
      text: "Show older",
      callback_data: `rp:${sessionId}:${pageOffset + 1}`,
    });
  }

  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  if (navRow.length > 0) {
    rows.push(navRow);
  }
  rows.push([
    {
      text: options?.filtersActive ? "Filters ●" : "Filters",
      callback_data: `rf:${sessionId}`,
    },
    { text: "Expand epoch", callback_data: `rx:${sessionId}:0` },
  ]);
  rows.push([{ text: "Export CSV", callback_data: `rc:${sessionId}` }]);
  return { inline_keyboard: rows };
}

export function rewardsFiltersMenuKeyboard(sessionId: string): {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
} {
  return {
    inline_keyboard: [
      [
        { text: "Date range", callback_data: `rf:${sessionId}:d` },
        { text: "Epoch range", callback_data: `rf:${sessionId}:e` },
      ],
      [
        { text: "SOL range", callback_data: `rf:${sessionId}:s` },
        { text: "Wallet", callback_data: `rf:${sessionId}:w:0` },
      ],
      [
        { text: "Validator", callback_data: `rf:${sessionId}:v:0` },
        { text: "Clear filters", callback_data: `rf:${sessionId}:c` },
      ],
      [{ text: "Back to rewards", callback_data: `rf:${sessionId}:b` }],
    ],
  };
}

export function rewardsExpandEpochKeyboard(
  sessionId: string,
  epochs: number[],
  pickerPage: number,
  hasMore: boolean,
): {
  inline_keyboard: Array<Array<{ text: string; callback_data: string }>>;
} {
  const rows: Array<Array<{ text: string; callback_data: string }>> = [];
  for (let i = 0; i < epochs.length; i += 3) {
    const chunk = epochs.slice(i, i + 3);
    rows.push(
      chunk.map((epoch) => ({
        text: String(epoch),
        callback_data: `re:${sessionId}:${epoch}`,
      })),
    );
  }
  const nav: Array<{ text: string; callback_data: string }> = [];
  if (pickerPage > 0) {
    nav.push({ text: "Newer epochs", callback_data: `rx:${sessionId}:${pickerPage - 1}` });
  }
  if (hasMore) {
    nav.push({ text: "Older epochs", callback_data: `rx:${sessionId}:${pickerPage + 1}` });
  }
  if (nav.length > 0) {
    rows.push(nav);
  }
  rows.push([{ text: "Back to rewards", callback_data: `rf:${sessionId}:b` }]);
  return { inline_keyboard: rows };
}

export type RewardsCsvResult = {
  filename: string;
  /** Absolute path to a temp CSV ready for Telegram upload. */
  filePath: string;
  rowCount: number;
  byteLength: number;
};

export type RewardsCsvOptions = {
  /** User fiat vs-currency (CoinGecko), e.g. gbp. */
  currency: string;
  /** Current SOL price in `currency`. */
  priceNow: number;
  /** Optional epoch→YYYY-MM-DD cache from the rewards session. */
  dateByEpoch?: Map<number, string>;
};

/** Fiat value of a staking reward (reward SOL × SOL spot), for CSV cells. */
function formatRewardFiatCsv(rewardLamports: number, solPrice: number | null): string {
  if (solPrice === null || !Number.isFinite(solPrice)) {
    return "";
  }
  const sol = rewardLamports / LAMPORTS_PER_SOL;
  const fiat = sol * solPrice;
  if (!Number.isFinite(fiat)) {
    return "";
  }
  const abs = Math.abs(fiat);
  const digits = abs > 0 && abs < 0.01 ? 6 : abs > 0 && abs < 1 ? 4 : 2;
  return fiat.toFixed(digits).replace(/\.?0+$/, "") || "0";
}

/** Active/earning stake for the epoch: prefer Vortex `effective`, else delegated. */
function activeStakeLamports(row: DetailRewardRow): number | null {
  if (row.effective !== null && Number.isFinite(row.effective)) {
    return row.effective;
  }
  if (row.delegatedStake !== null && Number.isFinite(row.delegatedStake)) {
    return row.delegatedStake;
  }
  return null;
}

/**
 * Build a beginner-friendly CSV from a cached Vortex detail JSONL file.
 * Newest epochs first. Includes epoch date + fiat reward value then/now (CoinGecko).
 */
export async function buildRewardsCsv(
  detailPath: string,
  filenameHint: string,
  options: RewardsCsvOptions,
): Promise<RewardsCsvResult> {
  const currency = options.currency.trim().toLowerCase() || DEFAULT_FIAT;
  const currencyUpper = currency.toUpperCase();
  const priceNow = options.priceNow;
  // Mutate caller cache in place so session can persist newly resolved epoch dates.
  const dateCache = options.dateByEpoch ?? new Map<number, string>();

  const safeHint = filenameHint.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 40) || "rewards";
  const filename = `sol-stake-rewards-${safeHint}.csv`;
  const outPath = path.join(
    path.dirname(detailPath),
    `${path.basename(detailPath, path.extname(detailPath))}.csv`,
  );

  let input: ReturnType<typeof createReadStream>;
  try {
    input = createReadStream(detailPath, { encoding: "utf8" });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new VortexRewardsError(
      `Rewards CSV cache is missing or unreadable. Run /rewards again, then tap Export CSV. (${detail})`,
      { status: null, code: "upstream", cause: err },
    );
  }

  const rows: DetailRewardRow[] = [];
  const epochs = new Set<number>();
  try {
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    for await (const rawLine of rl) {
      const line = rawLine.trim();
      if (!line) {
        continue;
      }
      let row: DetailRewardRow;
      try {
        row = JSON.parse(line) as DetailRewardRow;
      } catch {
        continue;
      }
      if (typeof row.epoch !== "number" || typeof row.stakeAccount !== "string") {
        continue;
      }
      rows.push(row);
      epochs.add(row.epoch);
      if (rows.length > MAX_STREAM_ROWS) {
        throw new VortexRewardsError(
          `Rewards CSV would exceed ${MAX_STREAM_ROWS.toLocaleString("en-US")} rows; try exporting a single wallet with /rewards <address>.`,
          { status: null, code: "too_large" },
        );
      }
    }
  } catch (err) {
    input.destroy();
    if (err instanceof VortexRewardsError) {
      throw err;
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new VortexRewardsError(
      `Rewards CSV cache is missing or unreadable. Run /rewards again, then tap Export CSV. (${detail})`,
      { status: null, code: "upstream", cause: err },
    );
  }

  // Newest → oldest, then stable by stake account for readability.
  rows.sort((a, b) => {
    if (b.epoch !== a.epoch) {
      return b.epoch - a.epoch;
    }
    return a.stakeAccount.localeCompare(b.stakeAccount);
  });

  const newestEpoch = rows.length > 0 ? rows[0]!.epoch : 0;
  for (const epoch of epochs) {
    if (!dateCache.has(epoch)) {
      dateCache.set(epoch, await resolveEpochDateIso(epoch, newestEpoch));
    }
  }
  const historical = await getSolFiatPricesOnDates([...dateCache.values()], currency);

  const header = [
    "Epoch",
    "Date",
    "Staking Reward",
    `Reward value when earned (${currencyUpper})`,
    `Reward value now (${currencyUpper})`,
    "Wallet Address",
    "Stake Account Address",
    "Validator Name",
    "Stake State",
    "Active stake (SOL)",
  ]
    .map(csvEscape)
    .join(",");

  const output = createWriteStream(outPath, { encoding: "utf8", flags: "w" });
  const writeChunk = (chunk: string): Promise<void> =>
    new Promise((resolve, reject) => {
      output.write(chunk, (err) => (err ? reject(err) : resolve()));
    });

  let rowCount = 0;
  let byteLength = 0;

  try {
    const headerLine = `${header}\n`;
    byteLength += Buffer.byteLength(headerLine, "utf8");
    await writeChunk(headerLine);

    for (const row of rows) {
      const dateIso = dateCache.get(row.epoch) ?? "";
      const priceThen = dateIso ? (historical.get(dateIso) ?? null) : null;
      const rewardLamports = row.inflationReward ?? 0;
      const csvLine = [
        String(row.epoch),
        csvEscape(dateIso),
        formatSolCsv(rewardLamports),
        formatRewardFiatCsv(rewardLamports, priceThen),
        formatRewardFiatCsv(rewardLamports, priceNow),
        csvEscape(typeof row.authority === "string" ? row.authority : ""),
        csvEscape(row.stakeAccount),
        csvEscape(row.name ?? ""),
        csvEscape(row.state ?? ""),
        formatSolCsv(activeStakeLamports(row)),
      ].join(",");

      const next = `${csvLine}\n`;
      const nextBytes = Buffer.byteLength(next, "utf8");
      if (byteLength + nextBytes > MAX_CSV_BYTES) {
        throw new VortexRewardsError(
          `Rewards CSV would exceed ${Math.round(MAX_CSV_BYTES / (1024 * 1024))} MB (Telegram document limit). Try exporting a single wallet with /rewards <address>.`,
          { status: null, code: "too_large" },
        );
      }

      await writeChunk(next);
      byteLength += nextBytes;
      rowCount += 1;
    }

    output.end();
    await finished(output);
  } catch (err) {
    output.destroy();
    await fs.unlink(outPath).catch(() => undefined);
    if (err instanceof VortexRewardsError) {
      throw err;
    }
    const detail = err instanceof Error ? err.message : String(err);
    throw new VortexRewardsError(
      `Could not write rewards CSV: ${detail}`,
      { status: null, code: "upstream", cause: err },
    );
  }

  return {
    filename,
    filePath: outPath,
    rowCount,
    byteLength,
  };
}
