import { createReadStream } from "node:fs";
import readline from "node:readline";
import { formatFiatAmount } from "./coingecko.js";
import {
  DEFAULT_REWARD_EPOCHS,
  formatFriendlyDateForRewards,
  formatRewardSolForDisplay,
  resolveRewardsEpochDateIso,
  shortRewardsAddress,
  VortexRewardsError,
} from "./rewards.js";
import type { RewardsFilters, RewardsSessionEpoch } from "./rewards-session.js";

const LAMPORTS_PER_SOL = 1_000_000_000;

export type RewardsDetailRow = {
  authority: string;
  role: string;
  epoch: number;
  stakeAccount: string;
  voteKey: string | null;
  name: string | null;
  inflationReward: number;
};

export type RewardsFacets = {
  wallets: string[];
  /** Display label + stable key (name if present, else voteKey). */
  validators: Array<{ key: string; label: string }>;
};

export type FilteredRewardsView = {
  epochLamports: RewardsSessionEpoch[];
  totalLamports: number;
  totalSol: number;
  stakeAccountCount: number;
  firstEpoch: number;
  lastEpoch: number;
};

function lamportsToSol(lamports: number): number {
  return lamports / LAMPORTS_PER_SOL;
}

function validatorKey(row: Pick<RewardsDetailRow, "name" | "voteKey">): string | null {
  if (row.name && row.name.trim()) {
    return `n:${row.name.trim().toLowerCase()}`;
  }
  if (row.voteKey && row.voteKey.trim()) {
    return `v:${row.voteKey.trim()}`;
  }
  return null;
}

function validatorLabel(row: Pick<RewardsDetailRow, "name" | "voteKey">): string {
  if (row.name && row.name.trim()) {
    return row.name.trim();
  }
  if (row.voteKey && row.voteKey.trim()) {
    return shortRewardsAddress(row.voteKey.trim());
  }
  return "Unknown validator";
}

function parseDetailRow(line: string): RewardsDetailRow | null {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  const epoch = parsed.epoch;
  const stakeAccount = parsed.stakeAccount;
  const authority = parsed.authority;
  if (typeof epoch !== "number" || !Number.isFinite(epoch)) {
    return null;
  }
  if (typeof stakeAccount !== "string" || !stakeAccount) {
    return null;
  }
  if (typeof authority !== "string" || !authority) {
    return null;
  }
  const reward = parsed.inflationReward;
  const inflationReward =
    typeof reward === "number" && Number.isFinite(reward) ? Math.max(0, reward) : 0;
  return {
    authority,
    role: typeof parsed.role === "string" ? parsed.role : "",
    epoch,
    stakeAccount,
    voteKey: typeof parsed.voteKey === "string" ? parsed.voteKey : null,
    name: typeof parsed.name === "string" ? parsed.name : null,
    inflationReward,
  };
}

async function* iterateDetailRows(detailPath: string): AsyncGenerator<RewardsDetailRow> {
  let input;
  try {
    input = createReadStream(detailPath, { encoding: "utf8" });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new VortexRewardsError(
      `Rewards detail cache is missing. Run /rewards again. (${detail})`,
      { status: null, code: "upstream", cause: err },
    );
  }
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    for await (const raw of rl) {
      const line = raw.trim();
      if (!line) {
        continue;
      }
      const row = parseDetailRow(line);
      if (row) {
        yield row;
      }
    }
  } finally {
    rl.close();
    input.destroy();
  }
}

function rowMatchesWalletValidator(
  row: RewardsDetailRow,
  filters: RewardsFilters,
): boolean {
  if (filters.wallet && row.authority !== filters.wallet) {
    return false;
  }
  if (filters.validatorKey) {
    const key = validatorKey(row);
    if (key !== filters.validatorKey) {
      return false;
    }
  }
  return true;
}

/** Empty / unset filters. */
export function emptyRewardsFilters(): RewardsFilters {
  return {};
}

export function rewardsFiltersActive(filters: RewardsFilters | undefined): boolean {
  if (!filters) {
    return false;
  }
  return Boolean(
    filters.dateFrom ||
      filters.dateTo ||
      filters.epochFrom !== undefined ||
      filters.epochTo !== undefined ||
      filters.solFrom !== undefined ||
      filters.solTo !== undefined ||
      filters.wallet ||
      filters.validatorKey,
  );
}

export function describeRewardsFilters(filters: RewardsFilters): string[] {
  const parts: string[] = [];
  if (filters.dateFrom || filters.dateTo) {
    parts.push(`date ${filters.dateFrom ?? "…"} → ${filters.dateTo ?? "…"}`);
  }
  if (filters.epochFrom !== undefined || filters.epochTo !== undefined) {
    parts.push(`epoch ${filters.epochFrom ?? "…"} → ${filters.epochTo ?? "…"}`);
  }
  if (filters.solFrom !== undefined || filters.solTo !== undefined) {
    const from =
      filters.solFrom !== undefined ? formatRewardSolForDisplay(filters.solFrom) : "…";
    const to = filters.solTo !== undefined ? formatRewardSolForDisplay(filters.solTo) : "…";
    parts.push(`SOL ${from} → ${to}`);
  }
  if (filters.wallet) {
    parts.push(`wallet ${shortRewardsAddress(filters.wallet)}`);
  }
  if (filters.validatorLabel) {
    parts.push(`validator ${filters.validatorLabel}`);
  }
  return parts;
}

/** Scan detail JSONL once for wallet/validator facet lists. */
export async function buildRewardsFacets(detailPath: string): Promise<RewardsFacets> {
  const wallets = new Set<string>();
  const validators = new Map<string, string>();
  for await (const row of iterateDetailRows(detailPath)) {
    wallets.add(row.authority);
    const key = validatorKey(row);
    if (key) {
      validators.set(key, validatorLabel(row));
    }
  }
  return {
    wallets: [...wallets].sort((a, b) => a.localeCompare(b)),
    validators: [...validators.entries()]
      .map(([key, label]) => ({ key, label }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  };
}

/**
 * Apply session filters to the detail stream and return newest-first epoch aggregates.
 * Date filters resolve Vortex epoch dates with an optional mutable cache.
 */
export async function buildFilteredRewardsView(
  detailPath: string,
  filters: RewardsFilters,
  dateCache: Map<number, string>,
  newestEpochHint: number,
): Promise<FilteredRewardsView> {
  const lamportsByEpoch = new Map<number, number>();
  const stakeAccounts = new Set<string>();

  for await (const row of iterateDetailRows(detailPath)) {
    if (row.inflationReward <= 0) {
      continue;
    }
    if (!rowMatchesWalletValidator(row, filters)) {
      continue;
    }
    if (filters.epochFrom !== undefined && row.epoch < filters.epochFrom) {
      continue;
    }
    if (filters.epochTo !== undefined && row.epoch > filters.epochTo) {
      continue;
    }
    lamportsByEpoch.set(
      row.epoch,
      (lamportsByEpoch.get(row.epoch) ?? 0) + row.inflationReward,
    );
    stakeAccounts.add(row.stakeAccount);
  }

  let epochs = [...lamportsByEpoch.entries()].map(([epoch, lamports]) => ({ epoch, lamports }));

  if (filters.solFrom !== undefined || filters.solTo !== undefined) {
    epochs = epochs.filter(({ lamports }) => {
      const sol = lamportsToSol(lamports);
      if (filters.solFrom !== undefined && sol < filters.solFrom) {
        return false;
      }
      if (filters.solTo !== undefined && sol > filters.solTo) {
        return false;
      }
      return true;
    });
  }

  if (filters.dateFrom || filters.dateTo) {
    const kept: typeof epochs = [];
    const newest = epochs.reduce((max, row) => Math.max(max, row.epoch), newestEpochHint);
    for (const row of epochs) {
      let dateIso = dateCache.get(row.epoch);
      if (!dateIso) {
        dateIso = await resolveRewardsEpochDateIso(row.epoch, newest);
        dateCache.set(row.epoch, dateIso);
      }
      if (filters.dateFrom && dateIso < filters.dateFrom) {
        continue;
      }
      if (filters.dateTo && dateIso > filters.dateTo) {
        continue;
      }
      kept.push(row);
    }
    epochs = kept;
  }

  epochs.sort((a, b) => b.epoch - a.epoch);
  const totalLamports = epochs.reduce((sum, row) => sum + row.lamports, 0);
  return {
    epochLamports: epochs,
    totalLamports,
    totalSol: lamportsToSol(totalLamports),
    stakeAccountCount: stakeAccounts.size,
    firstEpoch: epochs.length > 0 ? epochs[epochs.length - 1]!.epoch : 0,
    lastEpoch: epochs.length > 0 ? epochs[0]!.epoch : 0,
  };
}

export type ExpandedEpochStake = {
  authority: string;
  stakeAccount: string;
  validatorLabel: string;
  lamports: number;
  sol: number;
};

export type ExpandedEpochView = {
  epoch: number;
  dateIso: string;
  totalLamports: number;
  totalSol: number;
  stakes: ExpandedEpochStake[];
  truncated: boolean;
  omitted: number;
};

const MAX_EXPAND_STAKES = 40;

/** Stake-level breakdown for one epoch (respects wallet/validator filters). */
export async function buildExpandedEpochView(
  detailPath: string,
  epoch: number,
  filters: RewardsFilters,
  dateCache: Map<number, string>,
  newestEpochHint: number,
): Promise<ExpandedEpochView | null> {
  const byStake = new Map<string, ExpandedEpochStake>();

  for await (const row of iterateDetailRows(detailPath)) {
    if (row.epoch !== epoch || row.inflationReward <= 0) {
      continue;
    }
    if (!rowMatchesWalletValidator(row, filters)) {
      continue;
    }
    const key = `${row.authority}|${row.stakeAccount}`;
    const existing = byStake.get(key);
    if (existing) {
      existing.lamports += row.inflationReward;
      existing.sol = lamportsToSol(existing.lamports);
    } else {
      byStake.set(key, {
        authority: row.authority,
        stakeAccount: row.stakeAccount,
        validatorLabel: validatorLabel(row),
        lamports: row.inflationReward,
        sol: lamportsToSol(row.inflationReward),
      });
    }
  }

  if (byStake.size === 0) {
    return null;
  }

  const stakes = [...byStake.values()].sort((a, b) => b.lamports - a.lamports);
  const totalLamports = stakes.reduce((sum, row) => sum + row.lamports, 0);
  let dateIso = dateCache.get(epoch);
  if (!dateIso) {
    dateIso = await resolveRewardsEpochDateIso(epoch, Math.max(newestEpochHint, epoch));
    dateCache.set(epoch, dateIso);
  }

  const truncated = stakes.length > MAX_EXPAND_STAKES;
  const shown = truncated ? stakes.slice(0, MAX_EXPAND_STAKES) : stakes;
  return {
    epoch,
    dateIso,
    totalLamports,
    totalSol: lamportsToSol(totalLamports),
    stakes: shown,
    truncated,
    omitted: truncated ? stakes.length - MAX_EXPAND_STAKES : 0,
  };
}

export function formatExpandedEpochMessage(
  view: ExpandedEpochView,
  currency: string,
  priceNow: number,
): string {
  const escapeHtml = (text: string): string =>
    text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  const fiatNow = view.totalSol * priceNow;
  const lines = [
    `<b>${escapeHtml(`Epoch ${view.epoch}`)}</b>`,
    escapeHtml(formatFriendlyDateForRewards(view.dateIso)),
    "",
    `<b>${escapeHtml(`+${formatRewardSolForDisplay(view.totalSol)} SOL`)}</b>`,
    escapeHtml(`${formatFiatAmount(fiatNow, currency)} now`),
    "",
  ];

  for (const stake of view.stakes) {
    lines.push(
      escapeHtml(stake.validatorLabel),
      escapeHtml(
        `wallet ${shortRewardsAddress(stake.authority)} · stake ${shortRewardsAddress(stake.stakeAccount)}`,
      ),
      escapeHtml(`+${formatRewardSolForDisplay(stake.sol)} SOL`),
      "",
    );
  }

  if (view.truncated) {
    lines.push(escapeHtml(`…and ${view.omitted} more stake accounts`));
    lines.push("");
  }

  lines.push(
    escapeHtml(`SOL/${currency.toUpperCase()} ${formatFiatAmount(priceNow, currency)}`),
  );
  return lines.join("\n");
}

export function pageEpochsForExpand(
  epochLamports: RewardsSessionEpoch[],
  pageOffset: number,
  pageSize: number = DEFAULT_REWARD_EPOCHS,
): number[] {
  const size = Math.max(1, pageSize);
  const start = Math.max(0, pageOffset) * size;
  return epochLamports.slice(start, start + size).map((row) => row.epoch);
}
