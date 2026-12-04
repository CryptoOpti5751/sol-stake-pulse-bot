import {
  Connection,
  PublicKey,
  StakeProgram,
  type AccountInfo,
  type ParsedAccountData,
} from "@solana/web3.js";
import { config } from "./config.js";
import { isValidSolanaAddress } from "./wallets.js";

/** Stake account data size (StakeState). */
const STAKE_ACCOUNT_DATA_SIZE = 200;
/** Offset of authorized.staker inside a stake account. */
const STAKER_OFFSET = 12;
/** Offset of authorized.withdrawer inside a stake account. */
const WITHDRAWER_OFFSET = 44;

const LAMPORTS_PER_SOL = 1_000_000_000;

export type StakeActivationState = "active" | "activating" | "deactivating" | "inactive";

export type StakeAccountSummary = {
  pubkey: string;
  lamports: number;
  sol: number;
  state: StakeActivationState;
  voter: string | null;
  staker: string | null;
  withdrawer: string | null;
};

export type WalletStakeSummary = {
  wallet: string;
  accounts: StakeAccountSummary[];
  totalLamports: number;
  totalSol: number;
  counts: Record<StakeActivationState, number>;
  balancesSol: Record<StakeActivationState, number>;
};

export class StakeRpcError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StakeRpcError";
  }
}

function connection(): Connection {
  return new Connection(config.solanaRpcUrl, {
    commitment: "confirmed",
  });
}

function lamportsToSol(lamports: number): number {
  return lamports / LAMPORTS_PER_SOL;
}

function emptyCounts(): Record<StakeActivationState, number> {
  return { active: 0, activating: 0, deactivating: 0, inactive: 0 };
}

function emptyBalances(): Record<StakeActivationState, number> {
  return { active: 0, activating: 0, deactivating: 0, inactive: 0 };
}

/**
 * Classify a delegated stake relative to the current epoch.
 * Matches Solana stake activation rules used by explorers.
 */
export function classifyStakeState(
  type: string,
  activationEpoch: bigint | null,
  deactivationEpoch: bigint | null,
  currentEpoch: bigint,
): StakeActivationState {
  if (type !== "delegated" || activationEpoch === null || deactivationEpoch === null) {
    return "inactive";
  }

  if (deactivationEpoch < currentEpoch) {
    return "inactive";
  }
  if (activationEpoch === currentEpoch) {
    return "activating";
  }
  if (deactivationEpoch === currentEpoch) {
    return "deactivating";
  }
  if (activationEpoch < currentEpoch) {
    return "active";
  }
  return "inactive";
}

function parseEpoch(value: unknown): bigint | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    return BigInt(value);
  }
  if (typeof value === "string" && value.trim() !== "") {
    try {
      return BigInt(value);
    } catch {
      return null;
    }
  }
  return null;
}

function parseStakeAccount(
  pubkey: PublicKey,
  account: AccountInfo<ParsedAccountData>,
  currentEpoch: bigint,
): StakeAccountSummary | null {
  const parsed = account.data.parsed;
  if (!parsed || typeof parsed !== "object") {
    return null;
  }

  const type = typeof parsed.type === "string" ? parsed.type : "";
  const info = parsed.info as
    | {
        meta?: {
          authorized?: { staker?: string; withdrawer?: string };
        };
        stake?: {
          delegation?: {
            voter?: string;
            activationEpoch?: string | number;
            deactivationEpoch?: string | number;
          };
        };
      }
    | undefined;

  const activationEpoch = parseEpoch(info?.stake?.delegation?.activationEpoch);
  const deactivationEpoch = parseEpoch(info?.stake?.delegation?.deactivationEpoch);
  const state = classifyStakeState(type, activationEpoch, deactivationEpoch, currentEpoch);

  return {
    pubkey: pubkey.toBase58(),
    lamports: account.lamports,
    sol: lamportsToSol(account.lamports),
    state,
    voter: info?.stake?.delegation?.voter ?? null,
    staker: info?.meta?.authorized?.staker ?? null,
    withdrawer: info?.meta?.authorized?.withdrawer ?? null,
  };
}

function isParsedAccountInfo(
  account: AccountInfo<Buffer | ParsedAccountData>,
): account is AccountInfo<ParsedAccountData> {
  return !Buffer.isBuffer(account.data) && typeof account.data === "object" && account.data !== null;
}

async function fetchStakeAccountsForAuthority(
  conn: Connection,
  wallet: PublicKey,
  offset: number,
): Promise<readonly { pubkey: PublicKey; account: AccountInfo<ParsedAccountData> }[]> {
  try {
    const accounts = await conn.getParsedProgramAccounts(StakeProgram.programId, {
      filters: [
        { dataSize: STAKE_ACCOUNT_DATA_SIZE },
        { memcmp: { offset, bytes: wallet.toBase58() } },
      ],
    });
    return accounts.flatMap((entry) =>
      isParsedAccountInfo(entry.account) ? [{ pubkey: entry.pubkey, account: entry.account }] : [],
    );
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new StakeRpcError(
      `Solana RPC failed while discovering stake accounts (${config.solanaRpcUrl}): ${detail}`,
      { cause: err },
    );
  }
}

/** Discover all stake accounts where `walletAddress` is staker or withdrawer. */
export async function discoverStakeAccounts(walletAddress: string): Promise<StakeAccountSummary[]> {
  if (!isValidSolanaAddress(walletAddress)) {
    throw new Error("Invalid Solana address");
  }

  const conn = connection();
  const wallet = new PublicKey(walletAddress.trim());

  let currentEpoch: bigint;
  try {
    const epochInfo = await conn.getEpochInfo();
    currentEpoch = BigInt(epochInfo.epoch);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new StakeRpcError(
      `Solana RPC failed while reading epoch info (${config.solanaRpcUrl}): ${detail}`,
      { cause: err },
    );
  }

  const [asStaker, asWithdrawer] = await Promise.all([
    fetchStakeAccountsForAuthority(conn, wallet, STAKER_OFFSET),
    fetchStakeAccountsForAuthority(conn, wallet, WITHDRAWER_OFFSET),
  ]);

  const byPubkey = new Map<string, StakeAccountSummary>();
  for (const entry of [...asStaker, ...asWithdrawer]) {
    const summary = parseStakeAccount(entry.pubkey, entry.account, currentEpoch);
    if (summary) {
      byPubkey.set(summary.pubkey, summary);
    }
  }

  return [...byPubkey.values()].sort((a, b) => b.lamports - a.lamports);
}

export async function summarizeWalletStakes(walletAddress: string): Promise<WalletStakeSummary> {
  const accounts = await discoverStakeAccounts(walletAddress);
  const counts = emptyCounts();
  const balancesSol = emptyBalances();
  let totalLamports = 0;

  for (const account of accounts) {
    counts[account.state] += 1;
    balancesSol[account.state] += account.sol;
    totalLamports += account.lamports;
  }

  return {
    wallet: walletAddress.trim(),
    accounts,
    totalLamports,
    totalSol: lamportsToSol(totalLamports),
    counts,
    balancesSol,
  };
}

export function formatSolAmount(sol: number): string {
  return sol.toLocaleString("en-US", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 4,
  });
}

function shortAddress(address: string): string {
  if (address.length <= 12) {
    return address;
  }
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

const STATE_ORDER: StakeActivationState[] = [
  "active",
  "activating",
  "deactivating",
  "inactive",
];

export function formatWalletStakeSummary(summary: WalletStakeSummary): string {
  const lines = [
    `Wallet ${shortAddress(summary.wallet)}`,
    `Accounts: ${summary.accounts.length} · Total: ${formatSolAmount(summary.totalSol)} SOL`,
  ];

  if (summary.accounts.length === 0) {
    lines.push("No stake accounts found for this wallet.");
    return lines.join("\n");
  }

  for (const state of STATE_ORDER) {
    const count = summary.counts[state];
    if (count === 0) {
      continue;
    }
    lines.push(
      `  ${state}: ${count} · ${formatSolAmount(summary.balancesSol[state])} SOL`,
    );
  }

  return lines.join("\n");
}

export function formatStakesReport(summaries: WalletStakeSummary[]): string {
  if (summaries.length === 0) {
    return "No wallets to summarize.";
  }

  const blocks = summaries.map(formatWalletStakeSummary);
  if (summaries.length === 1) {
    return blocks[0]!;
  }

  const totalAccounts = summaries.reduce((n, s) => n + s.accounts.length, 0);
  const totalSol = summaries.reduce((n, s) => n + s.totalSol, 0);
  const header = [
    `Stake summary (${summaries.length} wallets)`,
    `All accounts: ${totalAccounts} · All SOL: ${formatSolAmount(totalSol)}`,
    "",
  ].join("\n");

  return header + blocks.join("\n\n");
}
