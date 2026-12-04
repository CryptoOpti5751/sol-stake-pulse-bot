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
/** How many recent reward epochs to list in the Telegram message (lifetime total is always full). */
export const DEFAULT_REWARD_EPOCHS = 15;
/** Free Vortex stake explorer — no API key. */
const VORTEX_BASE = "https://api.vx.tools";
/** Large authorities can take tens of seconds to stream. */
const VORTEX_TIMEOUT_MS = 120_000;
/** Soft cap while streaming so a pathological response cannot OOM the process. */
const MAX_STREAM_ROWS = 500_000;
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
  /** Recent epoch rows shown in the message (newest first). */
  rows: EpochRewardRow[];
  /** True when more reward epochs exist than were listed in `rows`. */
  rowsTruncated: boolean;
  totalLamports: number;
  totalSol: number;
  /** Fiat-then for displayed rows only (null if any displayed row lacks a historical price). */
  totalFiatThen: number | null;
  totalFiatNow: number;
  priceNow: number;
  /** Roles used per wallet when fetching Vortex data. */
  rolesUsed: Array<"withdrawer" | "staker">;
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
  inflationReward?: unknown;
};

type AuthorityRewardAggregate = {
  lamportsByEpoch: Map<number, number>;
  stakeAccounts: Set<string>;
  role: VortexRole;
  rowCount: number;
};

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

/** SOL formatting that keeps sub-0.0001 rewards visible (up to lamport precision). */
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

/**
 * Compact per-epoch blocks for Telegram — readable on narrow phones without a
 * wide monospace table, and still clear on tablet/desktop.
 *
 * Example:
 *   Epoch 894  2026-03-04
 *   0.0082 SOL  $1.02 then / $1.08 now
 */
function formatCompactEpochBlocks(report: RewardsReport): string {
  const blocks = report.rows.map((row) => {
    const then =
      row.fiatThen === null
        ? "n/a then"
        : `${formatFiatAmount(row.fiatThen, report.currency)} then`;
    const now = `${formatFiatAmount(row.fiatNow, report.currency)} now`;
    return [
      `Epoch ${row.epoch}  ${row.dateIso}`,
      `${formatRewardSol(row.sol)} SOL  ${then} / ${now}`,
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

function parseRewardLine(line: string): { epoch: number; stakeAccount: string; lamports: number } | null {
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
  const reward = parsed.inflationReward;
  const lamports = typeof reward === "number" && Number.isFinite(reward) ? Math.max(0, reward) : 0;
  return { epoch, stakeAccount, lamports };
}

async function consumeJsonlRewards(
  res: Response,
  into: { lamportsByEpoch: Map<number, number>; stakeAccounts: Set<string> },
): Promise<number> {
  if (!res.body) {
    const text = await readResponseText(res);
    return consumeJsonlText(text, into);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  let rows = 0;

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
        const parsed = parseRewardLine(line);
        if (parsed) {
          rows += 1;
          if (rows > MAX_STREAM_ROWS) {
            throw new VortexRewardsError(
              `Vortex rewards stream exceeded ${MAX_STREAM_ROWS.toLocaleString("en-US")} rows; refusing to continue.`,
              { status: null, code: "too_large" },
            );
          }
          into.stakeAccounts.add(parsed.stakeAccount);
          if (parsed.lamports > 0) {
            into.lamportsByEpoch.set(
              parsed.epoch,
              (into.lamportsByEpoch.get(parsed.epoch) ?? 0) + parsed.lamports,
            );
          }
        }
      }
      newline = pending.indexOf("\n");
    }
  }

  pending += decoder.decode();
  const last = pending.trim();
  if (last) {
    const parsed = parseRewardLine(last);
    if (parsed) {
      rows += 1;
      into.stakeAccounts.add(parsed.stakeAccount);
      if (parsed.lamports > 0) {
        into.lamportsByEpoch.set(
          parsed.epoch,
          (into.lamportsByEpoch.get(parsed.epoch) ?? 0) + parsed.lamports,
        );
      }
    }
  }

  return rows;
}

function consumeJsonlText(
  text: string,
  into: { lamportsByEpoch: Map<number, number>; stakeAccounts: Set<string> },
): number {
  let rows = 0;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) {
      continue;
    }
    const parsed = parseRewardLine(line);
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
    if (parsed.lamports > 0) {
      into.lamportsByEpoch.set(
        parsed.epoch,
        (into.lamportsByEpoch.get(parsed.epoch) ?? 0) + parsed.lamports,
      );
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
    const detail = err instanceof Error ? err.message : String(err);
    throw new VortexRewardsError(`Could not reach Vortex rewards API: ${detail}`, {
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
    rowCount = await consumeJsonlRewards(res, { lamportsByEpoch, stakeAccounts });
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
    const detail = err instanceof Error ? err.message : String(err);
    throw new VortexRewardsError(`Failed while reading Vortex rewards stream: ${detail}`, {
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
async function fetchRewardsForWallet(address: string): Promise<AuthorityRewardAggregate | null> {
  const asWithdrawer = await fetchAuthorityRewards(address, "withdrawer");
  if (asWithdrawer && (asWithdrawer.rowCount > 0 || asWithdrawer.stakeAccounts.size > 0)) {
    return asWithdrawer;
  }
  const asStaker = await fetchAuthorityRewards(address, "staker");
  if (asStaker && (asStaker.rowCount > 0 || asStaker.stakeAccounts.size > 0)) {
    return asStaker;
  }
  // Explicit empty withdrawer stream (200 with no rows) beats a later staker miss.
  return asWithdrawer ?? asStaker;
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
 * Build a lifetime inflation-rewards report for one or more wallets.
 * Uses the free Vortex `/stake/authority/rewards` stream (inactive/closed accounts
 * included) and CoinGecko Pro for every fiat figure on displayed epochs.
 */
export async function buildRewardsReport(
  walletAddresses: string[],
  recentEpochsToShow: number = DEFAULT_REWARD_EPOCHS,
  vsCurrency: string = DEFAULT_FIAT,
): Promise<RewardsReport> {
  const wallets = [...new Set(walletAddresses.map((w) => w.trim()).filter(Boolean))];
  if (wallets.length === 0) {
    throw new Error("No wallets provided");
  }
  for (const wallet of wallets) {
    if (!isValidSolanaAddress(wallet)) {
      throw new Error(`Invalid Solana address: ${wallet}`);
    }
  }

  const currency = vsCurrency.trim().toLowerCase() || DEFAULT_FIAT;
  const displayLimit = Math.max(1, recentEpochsToShow);

  const lamportsByEpoch = new Map<number, number>();
  const stakeAccounts = new Set<string>();
  const rolesUsed: Array<"withdrawer" | "staker"> = [];
  let anyAuthority = false;

  for (const wallet of wallets) {
    const aggregate = await fetchRewardsForWallet(wallet);
    if (!aggregate) {
      continue;
    }
    anyAuthority = true;
    rolesUsed.push(aggregate.role);
    for (const account of aggregate.stakeAccounts) {
      stakeAccounts.add(account);
    }
    for (const [epoch, lamports] of aggregate.lamportsByEpoch) {
      lamportsByEpoch.set(epoch, (lamportsByEpoch.get(epoch) ?? 0) + lamports);
    }
  }

  if (!anyAuthority) {
    throw new VortexRewardsError(
      wallets.length === 1
        ? "Vortex has no stake-authority rewards history for this wallet as withdrawer or staker."
        : "Vortex has no stake-authority rewards history for these wallets as withdrawer or staker.",
      { status: 404, code: "not_found" },
    );
  }

  const epochsWithRewards = [...lamportsByEpoch.keys()].sort((a, b) => b - a);
  const totalLamports = epochsWithRewards.reduce(
    (sum, epoch) => sum + (lamportsByEpoch.get(epoch) ?? 0),
    0,
  );
  const totalSol = lamportsToSol(totalLamports);
  const firstEpoch = epochsWithRewards.length > 0 ? epochsWithRewards[epochsWithRewards.length - 1]! : 0;
  const lastEpoch = epochsWithRewards.length > 0 ? epochsWithRewards[0]! : 0;

  const displayEpochs = epochsWithRewards.slice(0, displayLimit);
  const rowsTruncated = epochsWithRewards.length > displayEpochs.length;

  const dateByEpoch = new Map<number, string>();
  for (const epoch of displayEpochs) {
    dateByEpoch.set(epoch, await resolveEpochDateIso(epoch, lastEpoch));
  }

  const quoteNow = await getSolFiatPrice(currency);
  const priceNow = quoteNow.price;
  const historical = await getSolFiatPricesOnDates([...dateByEpoch.values()], currency);

  const rows: EpochRewardRow[] = displayEpochs.map((epoch) => {
    const lamports = lamportsByEpoch.get(epoch) ?? 0;
    const sol = lamportsToSol(lamports);
    const dateIso = dateByEpoch.get(epoch)!;
    const priceThen = historical.get(dateIso) ?? null;
    return {
      epoch,
      dateIso,
      lamports,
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
    wallets,
    currency,
    stakeAccountCount: stakeAccounts.size,
    epochsWithRewards: epochsWithRewards.length,
    firstEpoch,
    lastEpoch,
    rows,
    rowsTruncated,
    totalLamports,
    totalSol,
    totalFiatThen,
    totalFiatNow: totalSol * priceNow,
    priceNow,
    rolesUsed: [...new Set(rolesUsed)],
  };
}

/**
 * Format a rewards report for Telegram.
 * Epoch rows use short stacked blocks so narrow phones do not need a wide
 * monospace table. Send with `parse_mode: "HTML"` (text is escaped).
 */
export function formatRewardsReport(report: RewardsReport): string {
  const walletLabel =
    report.wallets.length === 1
      ? shortAddress(report.wallets[0]!)
      : `${report.wallets.length} wallets`;
  const pair = `SOL/${report.currency.toUpperCase()}`;
  const roleLabel = report.rolesUsed.length > 0 ? report.rolesUsed.join("+") : "withdrawer";

  const headerLines = [
    `Rewards · ${walletLabel}`,
    `Lifetime · role ${roleLabel} · stake accounts ever: ${report.stakeAccountCount}`,
    report.epochsWithRewards > 0
      ? `Epochs with rewards: ${report.firstEpoch}–${report.lastEpoch} (${report.epochsWithRewards} epochs)`
      : "Epochs with rewards: none yet",
    `Lifetime total: ${formatRewardSol(report.totalSol)} SOL · ${formatFiatAmount(report.totalFiatNow, report.currency)} now`,
  ];

  if (report.stakeAccountCount === 0 || report.epochsWithRewards === 0) {
    return [
      ...headerLines,
      "",
      "No inflation rewards found in Vortex history for these wallets.",
      "Includes inactive and closed stake accounts when indexed.",
      "Data by CoinGecko API · rewards via Vortex",
    ]
      .map(escapeHtml)
      .join("\n");
  }

  const shownNote = report.rowsTruncated
    ? `Recent ${report.rows.length} of ${report.epochsWithRewards} reward epochs (fiat then/now on rows below):`
    : `Reward epochs (fiat then/now):`;

  const shownThen =
    report.totalFiatThen !== null
      ? `Shown epochs: ${formatFiatAmount(report.totalFiatThen, report.currency)} then / ${formatFiatAmount(
          report.rows.reduce((sum, row) => sum + row.fiatNow, 0),
          report.currency,
        )} now`
      : null;

  const epochBlocks = formatCompactEpochBlocks(report);
  return [
    ...headerLines.map(escapeHtml),
    "",
    escapeHtml(shownNote),
    ...(shownThen ? [escapeHtml(shownThen), ""] : [""]),
    escapeHtml(epochBlocks),
    "",
    escapeHtml(`${pair} now: ${formatFiatAmount(report.priceNow, report.currency)}`),
    escapeHtml("Data by CoinGecko API · rewards via Vortex"),
  ].join("\n");
}
