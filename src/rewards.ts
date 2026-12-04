import { Connection, PublicKey, type InflationReward } from "@solana/web3.js";
import {
  getSolUsdPrice,
  getSolUsdPricesOnDates,
  toIsoDateUtc,
} from "./coingecko.js";
import { config } from "./config.js";
import {
  discoverStakeAccounts,
  formatSolAmount,
  StakeRpcError,
} from "./stakes.js";
import { isValidSolanaAddress } from "./wallets.js";

const LAMPORTS_PER_SOL = 1_000_000_000;
/** How many completed epochs to scan (current epoch has no final rewards yet). */
export const DEFAULT_REWARD_EPOCHS = 15;
/** Public RPCs often cap address lists on getInflationReward. */
const REWARD_ADDRESS_CHUNK = 64;
/** ~2-day Solana epochs — used only if getBlockTime returns null. */
const APPROX_EPOCH_MS = 2 * 24 * 60 * 60 * 1000;

export type EpochRewardRow = {
  epoch: number;
  dateIso: string;
  lamports: number;
  sol: number;
  usdThen: number | null;
  usdNow: number;
  priceThenUsd: number | null;
  priceNowUsd: number;
};

export type RewardsReport = {
  wallets: string[];
  stakeAccountCount: number;
  epochsScanned: number;
  firstEpoch: number;
  lastEpoch: number;
  rows: EpochRewardRow[];
  totalLamports: number;
  totalSol: number;
  totalUsdThen: number | null;
  totalUsdNow: number;
  priceNowUsd: number;
};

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

function formatUsd(amount: number): string {
  const abs = Math.abs(amount);
  let fractionDigits = 2;
  if (abs > 0 && abs < 0.0001) {
    fractionDigits = 6;
  } else if (abs > 0 && abs < 0.01) {
    fractionDigits = 4;
  }
  return amount.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: Math.min(2, fractionDigits),
    maximumFractionDigits: fractionDigits,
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

async function resolveEpochDateIso(
  conn: Connection,
  epoch: number,
  currentEpoch: number,
  effectiveSlot: number | null,
): Promise<string> {
  const slotsToTry: number[] = [];
  if (effectiveSlot !== null && effectiveSlot > 0) {
    slotsToTry.push(effectiveSlot);
  }

  const schedule = await withRpc("reading epoch schedule", () => conn.getEpochSchedule());
  // Rewards for epoch N are credited at the start of epoch N+1.
  try {
    slotsToTry.push(schedule.getFirstSlotInEpoch(epoch + 1));
  } catch {
    // ignore — fall through to approximation
  }

  for (const slot of slotsToTry) {
    const blockTime = await withRpc(`reading block time for slot ${slot}`, () =>
      conn.getBlockTime(slot),
    );
    if (typeof blockTime === "number" && blockTime > 0) {
      return toIsoDateUtc(blockTime * 1000);
    }
  }

  const approxMs = Date.now() - (currentEpoch - epoch) * APPROX_EPOCH_MS;
  return toIsoDateUtc(approxMs);
}

/**
 * Build an inflation-rewards report for one or more wallets across recent epochs.
 * Uses `@solana/web3.js` `getInflationReward` and CoinGecko Pro for every USD figure.
 */
export async function buildRewardsReport(
  walletAddresses: string[],
  epochsToScan: number = DEFAULT_REWARD_EPOCHS,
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

  const conn = connection();
  const epochInfo = await withRpc("reading epoch info", () => conn.getEpochInfo());
  const currentEpoch = epochInfo.epoch;
  const lastEpoch = Math.max(0, currentEpoch - 1);
  const firstEpoch = Math.max(0, lastEpoch - Math.max(1, epochsToScan) + 1);

  const stakePubkeys = new Set<string>();
  for (const wallet of wallets) {
    const accounts = await discoverStakeAccounts(wallet);
    for (const account of accounts) {
      stakePubkeys.add(account.pubkey);
    }
  }

  const pubkeys = [...stakePubkeys].map((key) => new PublicKey(key));
  const lamportsByEpoch = new Map<number, number>();
  const effectiveSlotByEpoch = new Map<number, number>();

  if (pubkeys.length > 0) {
    for (let epoch = lastEpoch; epoch >= firstEpoch; epoch -= 1) {
      const rewards = await fetchInflationRewardsForEpoch(conn, pubkeys, epoch);
      let epochLamports = 0;
      let effectiveSlot: number | null = null;
      for (const reward of rewards) {
        if (!reward || typeof reward.amount !== "number" || reward.amount <= 0) {
          continue;
        }
        epochLamports += reward.amount;
        if (effectiveSlot === null && typeof reward.effectiveSlot === "number") {
          effectiveSlot = reward.effectiveSlot;
        }
      }
      if (epochLamports > 0) {
        lamportsByEpoch.set(epoch, epochLamports);
        if (effectiveSlot !== null) {
          effectiveSlotByEpoch.set(epoch, effectiveSlot);
        }
      }
    }
  }

  const epochsWithRewards = [...lamportsByEpoch.keys()].sort((a, b) => b - a);
  const dateByEpoch = new Map<number, string>();
  for (const epoch of epochsWithRewards) {
    dateByEpoch.set(
      epoch,
      await resolveEpochDateIso(
        conn,
        epoch,
        currentEpoch,
        effectiveSlotByEpoch.get(epoch) ?? null,
      ),
    );
  }

  const priceNow = await getSolUsdPrice();
  const priceNowUsd = priceNow.usd;
  const historical = await getSolUsdPricesOnDates([...dateByEpoch.values()]);

  const rows: EpochRewardRow[] = epochsWithRewards.map((epoch) => {
    const lamports = lamportsByEpoch.get(epoch) ?? 0;
    const sol = lamportsToSol(lamports);
    const dateIso = dateByEpoch.get(epoch)!;
    const priceThenUsd = historical.get(dateIso) ?? null;
    return {
      epoch,
      dateIso,
      lamports,
      sol,
      usdThen: priceThenUsd === null ? null : sol * priceThenUsd,
      usdNow: sol * priceNowUsd,
      priceThenUsd,
      priceNowUsd,
    };
  });

  const totalLamports = rows.reduce((sum, row) => sum + row.lamports, 0);
  const totalSol = lamportsToSol(totalLamports);
  const allThenPriced = rows.every((row) => row.usdThen !== null);
  const totalUsdThen = allThenPriced
    ? rows.reduce((sum, row) => sum + (row.usdThen ?? 0), 0)
    : null;

  return {
    wallets,
    stakeAccountCount: pubkeys.length,
    epochsScanned: lastEpoch - firstEpoch + 1,
    firstEpoch,
    lastEpoch,
    rows,
    totalLamports,
    totalSol,
    totalUsdThen,
    totalUsdNow: totalSol * priceNowUsd,
    priceNowUsd,
  };
}

export function formatRewardsReport(report: RewardsReport): string {
  const walletLabel =
    report.wallets.length === 1
      ? shortAddress(report.wallets[0]!)
      : `${report.wallets.length} wallets`;

  const lines = [
    `Rewards · ${walletLabel}`,
    `Stake accounts: ${report.stakeAccountCount} · Epochs ${report.firstEpoch}–${report.lastEpoch}`,
    `Total earned: ${formatRewardSol(report.totalSol)} SOL` +
      (report.totalUsdThen !== null
        ? ` · ${formatUsd(report.totalUsdThen)} then / ${formatUsd(report.totalUsdNow)} now`
        : ` · ${formatUsd(report.totalUsdNow)} now`),
    "",
  ];

  if (report.stakeAccountCount === 0) {
    lines.push("No stake accounts found for these wallets.");
    lines.push("Data by CoinGecko API");
    return lines.join("\n");
  }

  if (report.rows.length === 0) {
    lines.push("No inflation rewards in the scanned epochs.");
    lines.push(`Current SOL/USD: ${formatUsd(report.priceNowUsd)}`);
    lines.push("Data by CoinGecko API");
    return lines.join("\n");
  }

  lines.push("Epoch · Date · SOL · USD then · USD now");
  for (const row of report.rows) {
    const then =
      row.usdThen === null ? "n/a" : formatUsd(row.usdThen);
    lines.push(
      `${row.epoch} · ${row.dateIso} · ${formatRewardSol(row.sol)} · ${then} · ${formatUsd(row.usdNow)}`,
    );
  }

  lines.push("");
  lines.push(`SOL/USD now: ${formatUsd(report.priceNowUsd)}`);
  lines.push("Data by CoinGecko API");
  return lines.join("\n");
}
