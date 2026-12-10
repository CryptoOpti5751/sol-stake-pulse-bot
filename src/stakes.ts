import {
  Connection,
  PublicKey,
  StakeProgram,
  type AccountInfo,
  type ParsedAccountData,
} from "@solana/web3.js";
import { formatVortexAttribution } from "./attribution.js";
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
  /** Delegation activation epoch, when present. */
  activationEpoch: number | null;
  /** Delegation deactivation epoch, when present (u64 max means not deactivating). */
  deactivationEpoch: number | null;
};

export type WalletStakeSummary = {
  wallet: string;
  accounts: StakeAccountSummary[];
  totalLamports: number;
  totalSol: number;
  counts: Record<StakeActivationState, number>;
  balancesSol: Record<StakeActivationState, number>;
};

export type StakesSortMode =
  | "stake_desc"
  | "stake_asc"
  | "validator_asc"
  | "validator_desc";

export type StakesReportOptions = {
  validatorQuery?: string;
  /**
   * Vote pubkeys matched via Vortex name/address search for `validatorQuery`.
   * Combined with a direct substring match on each account's vote pubkey.
   */
  validatorMatchedVotes?: ReadonlySet<string>;
  /** True when Vortex directory resolution succeeded for this filter. */
  validatorMatchUsedVortex?: boolean;
  states?: StakeActivationState[];
  sort?: StakesSortMode;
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
 * Matches Solana stake program semantics (see Delegation::stake_and_activating):
 * same-epoch activate+deactivate is inactive (never effective), not activating.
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

  // Activated and deactivated in the same epoch ⇒ never effective.
  if (activationEpoch === deactivationEpoch) {
    return "inactive";
  }

  if (deactivationEpoch < currentEpoch) {
    return "inactive";
  }
  // Check deactivation before activation so current-epoch undelegation wins.
  if (deactivationEpoch === currentEpoch) {
    return "deactivating";
  }
  if (activationEpoch === currentEpoch) {
    return "activating";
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

/** Convert an epoch bigint to a safe JS number; drop u64::MAX-style sentinels. */
function epochToSafeNumber(value: bigint | null): number | null {
  if (value === null) {
    return null;
  }
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) {
    return null;
  }
  return Number(value);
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
    activationEpoch: epochToSafeNumber(activationEpoch),
    deactivationEpoch: epochToSafeNumber(deactivationEpoch),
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

/** Vote pubkey → Vortex display name (null when unnamed / unknown). */
export type ValidatorNameMap = ReadonlyMap<string, string | null>;

const STAKE_ACCOUNT_ROW_LIMIT = 12;

const STATE_ORDER: StakeActivationState[] = [
  "active",
  "activating",
  "deactivating",
  "inactive",
];

/** Inline validator cell: `Name (AbCd…wXyZ)` when named, else short vote address. */
export function formatStakeValidatorLabel(
  voter: string | null,
  names?: ValidatorNameMap,
): string {
  if (!voter) {
    return "none";
  }
  const short = shortAddress(voter);
  const name = names?.get(voter)?.trim();
  if (name) {
    return `${name} (${short})`;
  }
  return short;
}

function reportShowsVortexNames(
  summaries: readonly WalletStakeSummary[],
  names: ValidatorNameMap | undefined,
): boolean {
  if (!names || names.size === 0) {
    return false;
  }
  for (const summary of summaries) {
    for (const account of summary.accounts.slice(0, STAKE_ACCOUNT_ROW_LIMIT)) {
      const name = account.voter ? names.get(account.voter)?.trim() : "";
      if (name) {
        return true;
      }
    }
  }
  return false;
}

export function formatWalletStakeSummary(
  summary: WalletStakeSummary,
  names?: ValidatorNameMap,
): string {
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

  lines.push(...formatWalletStakeAccounts(summary, names));

  return lines.join("\n");
}

export function formatStakesReport(
  summaries: WalletStakeSummary[],
  names?: ValidatorNameMap,
): string {
  if (summaries.length === 0) {
    return "No wallets to summarize.";
  }

  const blocks = summaries.map((summary) => formatWalletStakeSummary(summary, names));
  let body: string;
  if (summaries.length === 1) {
    body = blocks[0]!;
  } else {
    const totalAccounts = summaries.reduce((n, s) => n + s.accounts.length, 0);
    const totalSol = summaries.reduce((n, s) => n + s.totalSol, 0);
    const header = [
      `Stake summary (${summaries.length} wallets)`,
      `All accounts: ${totalAccounts} · All SOL: ${formatSolAmount(totalSol)}`,
      "",
    ].join("\n");
    body = header + blocks.join("\n\n");
  }

  if (reportShowsVortexNames(summaries, names)) {
    return `${body}\n\n${formatVortexAttribution()}`;
  }
  return body;
}

function accountMatchesValidatorFilter(
  account: StakeAccountSummary,
  normalizedValidator: string,
  matchedVotes: ReadonlySet<string> | undefined,
): boolean {
  if (!normalizedValidator) {
    return true;
  }
  const voter = account.voter;
  if (!voter) {
    return false;
  }
  if (voter.toLowerCase().includes(normalizedValidator)) {
    return true;
  }
  return matchedVotes?.has(voter) ?? false;
}

function applyStakesReportOptions(
  summary: WalletStakeSummary,
  options: StakesReportOptions,
): WalletStakeSummary {
  const normalizedValidator = options.validatorQuery?.trim().toLowerCase() ?? "";
  const stateFilter = new Set(options.states ?? []);
  const shouldFilterState = stateFilter.size > 0;
  const matchedVotes = options.validatorMatchedVotes;

  const filtered = summary.accounts.filter((account) => {
    if (shouldFilterState && !stateFilter.has(account.state)) {
      return false;
    }
    return accountMatchesValidatorFilter(account, normalizedValidator, matchedVotes);
  });

  const sorted = [...filtered];
  switch (options.sort) {
    case "stake_asc":
      sorted.sort((a, b) => a.lamports - b.lamports);
      break;
    case "validator_asc":
      sorted.sort((a, b) => (a.voter ?? "").localeCompare(b.voter ?? "") || b.lamports - a.lamports);
      break;
    case "validator_desc":
      sorted.sort((a, b) => (b.voter ?? "").localeCompare(a.voter ?? "") || b.lamports - a.lamports);
      break;
    case "stake_desc":
    default:
      sorted.sort((a, b) => b.lamports - a.lamports);
      break;
  }

  const counts = emptyCounts();
  const balancesSol = emptyBalances();
  let totalLamports = 0;
  for (const account of sorted) {
    counts[account.state] += 1;
    balancesSol[account.state] += account.sol;
    totalLamports += account.lamports;
  }

  return {
    wallet: summary.wallet,
    accounts: sorted,
    totalLamports,
    totalSol: lamportsToSol(totalLamports),
    counts,
    balancesSol,
  };
}

function describeReportOptions(options: StakesReportOptions): string {
  const pieces: string[] = [];
  if (options.validatorQuery) {
    pieces.push(
      options.validatorMatchUsedVortex
        ? `validator name/address contains "${options.validatorQuery}"`
        : `validator vote address contains "${options.validatorQuery}"`,
    );
  }
  if (options.states && options.states.length > 0) {
    pieces.push(`states: ${options.states.join(", ")}`);
  }
  if (options.sort) {
    const label =
      options.sort === "stake_desc"
        ? "highest stake first"
        : options.sort === "stake_asc"
          ? "lowest stake first"
          : options.sort === "validator_asc"
            ? "validator A→Z"
            : "validator Z→A";
    pieces.push(`sorted: ${label}`);
  }
  if (pieces.length === 0) {
    return "";
  }
  return `Filters: ${pieces.join(" · ")}`;
}

function formatWalletStakeAccounts(
  summary: WalletStakeSummary,
  names?: ValidatorNameMap,
): string[] {
  const lines: string[] = [];
  const rows = summary.accounts.slice(0, STAKE_ACCOUNT_ROW_LIMIT);
  for (const account of rows) {
    const validator = formatStakeValidatorLabel(account.voter, names);
    lines.push(
      `  - ${formatSolAmount(account.sol)} SOL · ${account.state} · validator ${validator} · ${shortAddress(account.pubkey)}`,
    );
  }
  if (summary.accounts.length > STAKE_ACCOUNT_ROW_LIMIT) {
    lines.push(`  … ${summary.accounts.length - STAKE_ACCOUNT_ROW_LIMIT} more account(s).`);
  }
  return lines;
}

export function formatStakesReportWithOptions(
  summaries: WalletStakeSummary[],
  options: StakesReportOptions,
  names?: ValidatorNameMap,
): string {
  const filteredSummaries = summaries.map((summary) => applyStakesReportOptions(summary, options));
  const walletBlocks: string[] = [];

  for (const summary of filteredSummaries) {
    const block: string[] = [
      `Wallet ${shortAddress(summary.wallet)}`,
      `Matches: ${summary.accounts.length} · Total: ${formatSolAmount(summary.totalSol)} SOL`,
    ];
    if (summary.accounts.length === 0) {
      block.push("No stake accounts match this filter.");
    } else {
      block.push(...formatWalletStakeAccounts(summary, names));
    }
    walletBlocks.push(block.join("\n"));
  }

  const totalAccounts = filteredSummaries.reduce((n, s) => n + s.accounts.length, 0);
  const totalSol = filteredSummaries.reduce((n, s) => n + s.totalSol, 0);
  const headerLines = [
    `Stake results (${filteredSummaries.length} wallets)`,
    `Matching accounts: ${totalAccounts} · Matching SOL: ${formatSolAmount(totalSol)}`,
  ];
  const filterLine = describeReportOptions(options);
  if (filterLine) {
    headerLines.push(filterLine);
  }

  const body = `${headerLines.join("\n")}\n\n${walletBlocks.join("\n\n")}`;
  const creditVortex =
    (Boolean(options.validatorQuery) && Boolean(options.validatorMatchUsedVortex)) ||
    reportShowsVortexNames(filteredSummaries, names);
  if (creditVortex) {
    return `${body}\n\n${formatVortexAttribution()}`;
  }
  return body;
}
