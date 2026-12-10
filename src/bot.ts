import { createReadStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Telegraf } from "telegraf";
import { formatCoinGeckoAttributionHtml } from "./attribution.js";
import {
  formatSolFiatLine,
  getSolFiatPrice,
  getSupportedVsCurrencies,
  isSupportedVsCurrency,
} from "./coingecko.js";
import {
  clearUserCurrency,
  DEFAULT_FIAT,
  getUserCurrency,
  setUserCurrency,
} from "./currency.js";
import {
  clearNotifyState,
  fetchLiveEpochTiming,
  formatEpochStatus,
  formatNotifyStatus,
  getNotifyState,
  setNotifyAlertEnabled,
  setNotifyEnabled,
  setNotifyQuietHours,
  type NotifyAlertKind,
} from "./notifications.js";
import {
  buildRewardsCsv,
  buildRewardsReport,
  buildRewardsReportPage,
  formatRewardsReport,
  rewardsExpandEpochKeyboard,
  rewardsFiltersMenuKeyboard,
  rewardsInlineKeyboard,
  shortRewardsAddress,
  VortexRewardsError,
  type RewardsReport,
} from "./rewards.js";
import {
  buildExpandedEpochView,
  buildFilteredRewardsView,
  buildRewardsFacets,
  describeRewardsFilters,
  emptyRewardsFilters,
  formatExpandedEpochMessage,
  rewardsFiltersActive,
} from "./rewards-query.js";
import {
  createRewardsSession,
  dateCacheFromSession,
  dateCacheToRecord,
  deleteRewardsSession,
  deleteRewardsSessionsForUser,
  getRewardsSession,
  reserveRewardsSessionSlot,
  updateRewardsSession,
  walletsFingerprint,
  type RewardsFilters,
  type RewardsSession,
} from "./rewards-session.js";
import {
  aggregateValidators,
  applyStakesReportOptions,
  buildStakesCsv,
  formatSolAmount,
  formatStakesReportWithOptions,
  formatStakesReport,
  formatValidatorsReport,
  stakesInlineKeyboard,
  type StakesReportOptions,
  type StakesSortMode,
  type StakeActivationState,
  StakeRpcError,
  summarizeWalletStakes,
  type WalletStakeSummary,
} from "./stakes.js";
import {
  createStakesSession,
  deleteStakesSessionsForUser,
  fromStakesSessionOptions,
  getStakesSession,
  namesRecordToMap,
  readStakesSessionCache,
  toStakesSessionOptions,
  updateStakesSession,
  writeStakesSessionCache,
  type StakesSession,
} from "./stakes-session.js";
import {
  formatGettingStartedHtml,
  formatHelpMenuHtml,
  formatHelpTopicHtml,
  gettingStartedKeyboard,
  HELP,
  helpMenuKeyboard,
  helpTopicKeyboard,
  parseHelpTopicId,
} from "./help-guide.js";
import { isPrivateTelegramChat, PRIVATE_CHAT_REQUIRED } from "./privacy.js";
import { lookupValidatorNames, resolveValidatorQuery } from "./validators.js";
import {
  addWallet,
  clearWallets,
  isValidSolanaAddress,
  listWallets,
  removeWallet,
} from "./wallets.js";

export { HELP };

/**
 * Telegram `/` menu entries (Bot API BotCommand). Descriptions are shown while
 * the user types a command; keep each under 256 characters.
 */
export const BOT_COMMANDS: ReadonlyArray<{ command: string; description: string }> = [
  { command: "start", description: "Getting started + live SOL price" },
  { command: "guide", description: "New-user getting-started walkthrough" },
  { command: "help", description: "Topic guide + full command list" },
  { command: "price", description: "Current SOL price in your preferred fiat" },
  { command: "currency", description: "Show/set fiat; /currency list for codes" },
  { command: "addwallet", description: "Track a Solana wallet (private DM)" },
  { command: "removewallet", description: "Stop tracking a Solana wallet" },
  { command: "wallets", description: "List wallets you are tracking" },
  { command: "summary", description: "Wallets, total stake, notify + fiat snapshot" },
  { command: "validators", description: "Validators you stake to (name + SOL)" },
  { command: "epoch", description: "Current Solana epoch + ETA to next" },
  {
    command: "stakes",
    description: "Stake accounts; filters/CSV buttons — /stakes help",
  },
  { command: "rewards", description: "Lifetime inflation rewards + filters/CSV" },
  { command: "notify", description: "Alerts: on/off, quiet hours, alert types" },
  { command: "forget", description: "Wipe your wallets, prefs, and notify data" },
  { command: "cancel", description: "Cancel an in-progress rewards filter prompt" },
];

function commandArg(text: string | undefined): string {
  if (!text) {
    return "";
  }
  const parts = text.trim().split(/\s+/);
  return parts.slice(1).join(" ").trim();
}

type StakesCommandParseResult =
  | {
      ok: true;
      walletArg: string | null;
      options: StakesReportOptions | null;
    }
  | {
      ok: false;
      error: string;
    };

/** Full `/stakes` option guide (also returned by `/stakes help`). */
export const STAKE_OPTION_USAGE = [
  "Usage:",
  "/stakes [solana_address]",
  "/stakes [solana_address] [state:...] [validator:...] [sort:...]",
  "",
  "Options (space-separated; : or = both work):",
  "  state:active|activating|deactivating|inactive",
  "    Comma-separate several states, e.g. state:inactive,deactivating",
  "    Alias: status:",
  "  validator:<text>  (alias val:)",
  "    Match Vortex display name (substring or light typo tolerance) or vote address.",
  "    If Vortex is unreachable, falls back to vote-address match only.",
  "  sort:highest|lowest|validator|validator_desc",
  "    highest/lowest by SOL; validator = display name A→Z; validator_desc = Z→A",
  "",
  "Inline buttons on /stakes toggle state/sort filters and Export CSV.",
  "",
  "Examples:",
  "/stakes",
  "/stakes Fh3...AbC",
  "/stakes state:active sort:highest",
  "/stakes state:inactive,deactivating sort:lowest",
  "/stakes validator:Jito sort:validator",
  "/stakes validator:5oW3 sort:validator",
  "/stakes help",
].join("\n");

function isStakesHelpArg(arg: string): boolean {
  const normalized = arg.trim().toLowerCase();
  return normalized === "help" || normalized === "options" || normalized === "?";
}

const STAKE_SORT_MODES = new Set<StakesSortMode>([
  "stake_desc",
  "stake_asc",
  "validator_asc",
  "validator_desc",
]);

const STAKE_STATES = new Set<StakeActivationState>([
  "active",
  "activating",
  "deactivating",
  "inactive",
]);

const NOTIFY_ALERT_KINDS = new Set<NotifyAlertKind>([
  "reward",
  "activated",
  "deactivated",
  "withdrawable",
  "withdrawn",
]);

async function enrichStakesOptions(
  options: StakesReportOptions | null,
): Promise<StakesReportOptions | null> {
  if (!options?.validatorQuery) {
    return options;
  }
  const match = await resolveValidatorQuery(options.validatorQuery);
  return {
    ...options,
    validatorMatchedVotes: match.votes,
    validatorMatchUsedVortex: match.directoryOk,
  };
}

async function loadWalletStakeSummaries(wallets: string[]): Promise<WalletStakeSummary[]> {
  const summaries: WalletStakeSummary[] = [];
  for (const wallet of wallets) {
    summaries.push(await summarizeWalletStakes(wallet));
  }
  return summaries;
}

async function lookupNamesForSummaries(
  summaries: readonly WalletStakeSummary[],
): Promise<Map<string, string | null>> {
  const voteKeys = summaries.flatMap((summary) =>
    summary.accounts
      .map((account) => account.voter)
      .filter((voter): voter is string => Boolean(voter)),
  );
  return lookupValidatorNames(voteKeys);
}

/**
 * Prefer durable session cache for filter/sort/CSV; fall back to Solana RPC and
 * populate the cache when missing (legacy sessions / purged files).
 */
async function loadStakesSessionSummaries(
  session: StakesSession,
): Promise<{ summaries: WalletStakeSummary[]; names: Map<string, string | null> }> {
  const cached = await readStakesSessionCache(session);
  if (cached) {
    return {
      summaries: cached.summaries,
      names: namesRecordToMap(cached.names),
    };
  }

  const summaries = await loadWalletStakeSummaries(session.wallets);
  const names = await lookupNamesForSummaries(summaries);
  try {
    await writeStakesSessionCache(session.id, summaries, names);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.warn(`Could not persist stakes session cache: ${detail}`);
  }
  return { summaries, names };
}

function buildStakesReportText(
  summaries: WalletStakeSummary[],
  options: StakesReportOptions | null,
  names: Map<string, string | null>,
): string {
  return options
    ? formatStakesReportWithOptions(summaries, options, names)
    : formatStakesReport(summaries, names);
}

function parseStakeStates(raw: string): StakeActivationState[] | null {
  const map = new Map<string, StakeActivationState>([
    ["active", "active"],
    ["activating", "activating"],
    ["deactivating", "deactivating"],
    ["inactive", "inactive"],
  ]);
  const states = raw
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean)
    .map((part) => map.get(part) ?? null);
  if (states.length === 0 || states.some((state) => state === null)) {
    return null;
  }
  return [...new Set(states)] as StakeActivationState[];
}

function parseStakeSort(raw: string): StakesSortMode | null {
  const normalized = raw.trim().toLowerCase();
  if (["highest", "desc", "stake_desc", "stake", "amount"].includes(normalized)) {
    return "stake_desc";
  }
  if (["lowest", "asc", "stake_asc"].includes(normalized)) {
    return "stake_asc";
  }
  if (["validator", "validator_asc", "name"].includes(normalized)) {
    return "validator_asc";
  }
  if (["validator_desc", "validator_z", "validator_za"].includes(normalized)) {
    return "validator_desc";
  }
  return null;
}

function parseStakesCommand(arg: string): StakesCommandParseResult {
  const trimmed = arg.trim();
  if (!trimmed) {
    return { ok: true, walletArg: null, options: null };
  }

  const tokens = trimmed.split(/\s+/);
  let walletArg: string | null = null;
  const options: StakesReportOptions = {};
  let sawOption = false;

  for (const token of tokens) {
    const [rawKey, ...valueParts] = token.split(/[:=]/);
    const key = rawKey?.trim().toLowerCase() ?? "";
    const value = valueParts.join(":").trim();

    if ((key === "state" || key === "status") && value) {
      const states = parseStakeStates(value);
      if (!states) {
        return {
          ok: false,
          error: 'Invalid state filter. Use e.g. "state:active" or "state:active,inactive".',
        };
      }
      options.states = states;
      sawOption = true;
      continue;
    }

    if ((key === "validator" || key === "val") && value) {
      options.validatorQuery = value;
      sawOption = true;
      continue;
    }

    if (key === "sort" && value) {
      const sort = parseStakeSort(value);
      if (!sort) {
        return {
          ok: false,
          error:
            'Invalid sort option. Use "sort:highest", "sort:lowest", "sort:validator", or "sort:validator_desc".',
        };
      }
      options.sort = sort;
      sawOption = true;
      continue;
    }

    if (!walletArg && isValidSolanaAddress(token)) {
      walletArg = token.trim();
      continue;
    }

    if (!sawOption && tokens.length === 1) {
      return { ok: false, error: "That does not look like a valid Solana base58 pubkey." };
    }

    return { ok: false, error: `Unrecognized /stakes argument "${token}".\n\n${STAKE_OPTION_USAGE}` };
  }

  return {
    ok: true,
    walletArg,
    options: sawOption ? options : null,
  };
}

function requireUserId(ctx: { from?: { id: number } }): number | null {
  return ctx.from?.id ?? null;
}

type ChatTypedCtx = {
  chat?: { type?: string };
  reply: (text: string) => Promise<unknown>;
};

/** Reject group/channel use for commands that can expose tracked wallets. */
async function requirePrivateChat(ctx: ChatTypedCtx): Promise<boolean> {
  if (isPrivateTelegramChat(ctx.chat?.type)) {
    return true;
  }
  await ctx.reply(PRIVATE_CHAT_REQUIRED);
  return false;
}

/**
 * Telegram returns 400 "message is not modified" when editMessageText is called
 * with the same text + reply_markup already on the message. That is benign for
 * rewards paging (duplicate callback, or a second click while the first edit
 * already landed) — the page the user wanted is already showing.
 */
function isTelegramMessageNotModified(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return message.toLowerCase().includes("message is not modified");
}

/** One in-flight page turn per rewards session (avoids duplicate slow builds). */
const rewardsPageInflight = new Set<string>();

type PendingRewardsFilterPrompt = {
  sessionId: string;
  kind: "date" | "epoch" | "sol";
  step: "from" | "to";
  fromRaw?: string;
};

/** In-memory prompts while setting from/to filter ranges via chat. */
const pendingRewardsFilterPrompt = new Map<number, PendingRewardsFilterPrompt>();

const EXPAND_EPOCHS_PER_PICKER_PAGE = 12;

async function ensureRewardsFacets(session: RewardsSession): Promise<RewardsSession> {
  if (session.facets) {
    return session;
  }
  const facets = await buildRewardsFacets(session.detailPath);
  return (
    (await updateRewardsSession(session.id, { facets })) ?? {
      ...session,
      facets,
    }
  );
}

async function buildReportForSession(
  session: RewardsSession,
  pageOffset: number,
): Promise<{ report: RewardsReport; session: RewardsSession }> {
  const filters = session.filters ?? emptyRewardsFilters();
  const dateCache = dateCacheFromSession(session);
  let epochLamports = session.epochLamports;
  let totalLamports = session.totalLamports;
  let stakeAccountCount = session.stakeAccountCount;
  let filterSummary: string[] | undefined;
  let lifetimeTotalSol: number | undefined;

  if (rewardsFiltersActive(filters)) {
    const view = await buildFilteredRewardsView(
      session.detailPath,
      filters,
      dateCache,
      session.epochLamports[0]?.epoch ?? 0,
    );
    epochLamports = view.epochLamports;
    totalLamports = view.totalLamports;
    stakeAccountCount = view.stakeAccountCount;
    filterSummary = describeRewardsFilters(filters);
    lifetimeTotalSol = session.totalSol;
  }

  const nextSession =
    (await updateRewardsSession(session.id, {
      pageOffset,
      dateByEpoch: dateCacheToRecord(dateCache),
    })) ?? { ...session, pageOffset, dateByEpoch: dateCacheToRecord(dateCache) };

  const report = await buildRewardsReportPage(
    {
      wallets: session.wallets,
      rolesUsed: session.rolesUsed,
      stakeAccountCount,
      epochLamports,
      totalLamports,
    },
    session.currency,
    pageOffset,
    undefined,
    session.priceNow,
  );
  report.filterSummary = filterSummary;
  report.lifetimeTotalSol = lifetimeTotalSol;
  return { report, session: nextSession };
}

function rewardsKeyboardForReport(sessionId: string, report: RewardsReport, filters: RewardsFilters) {
  return rewardsInlineKeyboard(
    sessionId,
    report.pageOffset,
    report.hasOlder,
    report.hasNewer,
    { filtersActive: rewardsFiltersActive(filters) },
  );
}

function parseIsoDateInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return null;
  }
  const t = Date.parse(`${trimmed}T00:00:00Z`);
  if (!Number.isFinite(t)) {
    return null;
  }
  return trimmed;
}

function parseEpochInput(raw: string): number | null {
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 0) {
    return null;
  }
  return n;
}

function parseSolInput(raw: string): number | null {
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n < 0) {
    return null;
  }
  return n;
}

function shortWalletButton(wallet: string): string {
  return shortRewardsAddress(wallet);
}

async function solPriceBlock(vsCurrency: string): Promise<string> {
  try {
    const price = await getSolFiatPrice(vsCurrency);
    return formatSolFiatLine(price);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`CoinGecko Pro SOL/${vsCurrency.toUpperCase()} fetch failed:`, message);
    return `Could not fetch SOL/${vsCurrency.toUpperCase()} from CoinGecko Pro right now. Try /price again in a moment.`;
  }
}

/** Currency list with CoinGecko attribution. Send with `parse_mode: "HTML"`. */
function formatCurrencyList(codes: string[]): string {
  const upper = codes.map((c) => c.toUpperCase());
  const chunkSize = 12;
  const rows: string[] = [];
  for (let i = 0; i < upper.length; i += chunkSize) {
    rows.push(upper.slice(i, i + chunkSize).join(", "));
  }
  return [
    `Supported vs currencies (${codes.length}) from CoinGecko Pro:`,
    ...rows,
    "",
    "Set one with /currency &lt;code&gt; (e.g. /currency eur).",
    formatCoinGeckoAttributionHtml(),
  ].join("\n");
}

export function createBot(token: string): Telegraf {
  const bot = new Telegraf(token);

  bot.start(async (ctx) => {
    const userId = requireUserId(ctx);
    const currency = userId === null ? DEFAULT_FIAT : await getUserCurrency(userId);
    const priceBlock = await solPriceBlock(currency);
    const privacyLine = isPrivateTelegramChat(ctx.chat?.type)
      ? "You are in a private chat — wallet tracking stays between you and this bot."
      : "Open a private DM with this bot before /addwallet or other wallet commands so group members cannot see your addresses.";
    await ctx.reply(
      [
        formatGettingStartedHtml(privacyLine),
        "",
        "Each Telegram user has their own wallet list, fiat preference, and notification settings.",
        "",
        priceBlock,
      ].join("\n"),
      {
        parse_mode: "HTML",
        reply_markup: gettingStartedKeyboard(),
      },
    );
  });

  bot.command("guide", async (ctx) => {
    const privacyLine = isPrivateTelegramChat(ctx.chat?.type)
      ? "You are in a private chat — wallet tracking stays between you and this bot."
      : "Open a private DM with this bot before /addwallet or other wallet commands so group members cannot see your addresses.";
    await ctx.reply(formatGettingStartedHtml(privacyLine), {
      parse_mode: "HTML",
      reply_markup: gettingStartedKeyboard(),
    });
  });

  bot.command("price", async (ctx) => {
    const userId = requireUserId(ctx);
    const currency = userId === null ? DEFAULT_FIAT : await getUserCurrency(userId);
    await ctx.reply(await solPriceBlock(currency), { parse_mode: "HTML" });
  });

  bot.command("currency", async (ctx) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      await ctx.reply("Could not identify your Telegram user.");
      return;
    }
    if (!(await requirePrivateChat(ctx))) {
      return;
    }

    const arg = commandArg(ctx.message.text).toLowerCase();

    if (!arg) {
      const current = await getUserCurrency(userId);
      await ctx.reply(
        [
          `Preferred fiat: ${current.toUpperCase()}`,
          "Default is USD when unset.",
          "",
          "Usage:",
          "/currency list — show CoinGecko-supported codes",
          "/currency <code> — set preference (e.g. /currency eur)",
        ].join("\n"),
      );
      return;
    }

    if (arg === "list" || arg === "ls") {
      try {
        const codes = await getSupportedVsCurrencies();
        await ctx.reply(formatCurrencyList(codes), { parse_mode: "HTML" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("CoinGecko supported_vs_currencies failed:", message);
        await ctx.reply(
          "Could not fetch supported currencies from CoinGecko Pro right now. Try again in a moment.",
        );
      }
      return;
    }

    const code = arg.split(/\s+/)[0] ?? "";
    if (!code) {
      await ctx.reply("Usage: /currency <code> (e.g. /currency eur)");
      return;
    }

    try {
      const supported = await isSupportedVsCurrency(code);
      if (!supported) {
        await ctx.reply(
          [
            `"${code.toUpperCase()}" is not a CoinGecko vs currency.`,
            "See /currency list for supported codes. Default remains USD.",
          ].join("\n"),
        );
        return;
      }
      const saved = await setUserCurrency(userId, code);
      const priceBlock = await solPriceBlock(saved);
      await ctx.reply(
        [
          `Preferred fiat set to ${saved.toUpperCase()}.`,
          "Used for /price, /rewards, and reward notifications.",
          "",
          priceBlock,
        ].join("\n"),
        { parse_mode: "HTML" },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("Currency preference update failed:", message);
      await ctx.reply(`Could not update currency preference: ${message}`);
    }
  });

  bot.command("addwallet", async (ctx) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      await ctx.reply("Could not identify your Telegram user.");
      return;
    }
    if (!(await requirePrivateChat(ctx))) {
      return;
    }

    const address = commandArg(ctx.message.text);
    if (!address) {
      await ctx.reply("Usage: /addwallet <solana_address>");
      return;
    }

    const result = await addWallet(userId, address);
    if (result === "invalid") {
      await ctx.reply("That does not look like a valid Solana base58 pubkey.");
      return;
    }
    if (result === "exists") {
      await ctx.reply(`Already tracking:\n${address.trim()}`);
      return;
    }
    await ctx.reply(`Added wallet:\n${address.trim()}`);
  });

  bot.command("removewallet", async (ctx) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      await ctx.reply("Could not identify your Telegram user.");
      return;
    }
    if (!(await requirePrivateChat(ctx))) {
      return;
    }

    const address = commandArg(ctx.message.text);
    if (!address) {
      await ctx.reply("Usage: /removewallet <solana_address>");
      return;
    }

    const result = await removeWallet(userId, address);
    if (result === "invalid") {
      await ctx.reply("That does not look like a valid Solana base58 pubkey.");
      return;
    }
    if (result === "missing") {
      await ctx.reply(`You are not tracking:\n${address.trim()}`);
      return;
    }
    await ctx.reply(`Removed wallet:\n${address.trim()}`);
  });

  bot.command("wallets", async (ctx) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      await ctx.reply("Could not identify your Telegram user.");
      return;
    }
    if (!(await requirePrivateChat(ctx))) {
      return;
    }

    const wallets = await listWallets(userId);
    if (wallets.length === 0) {
      await ctx.reply("No wallets yet. Add one with /addwallet <solana_address>");
      return;
    }

    await ctx.reply(
      [`Your wallets (${wallets.length}):`, ...wallets.map((w, i) => `${i + 1}. ${w}`)].join("\n"),
    );
  });

  bot.command("summary", async (ctx) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      await ctx.reply("Could not identify your Telegram user.");
      return;
    }
    if (!(await requirePrivateChat(ctx))) {
      return;
    }

    const wallets = await listWallets(userId);
    const currency = await getUserCurrency(userId);
    const notify = await getNotifyState(userId);

    if (wallets.length === 0) {
      await ctx.reply(
        [
          "Summary",
          "Wallets: 0 — add one with /addwallet <solana_address>",
          `Fiat: ${currency.toUpperCase()}`,
          `Notifications: ${notify.enabled ? "on" : "off"}`,
          `Last reward epoch checked: ${notify.lastRewardEpoch ?? "n/a"}`,
        ].join("\n"),
      );
      return;
    }

    await ctx.reply("Building summary…");
    try {
      const summaries = await loadWalletStakeSummaries(wallets);
      const totalSol = summaries.reduce((n, s) => n + s.totalSol, 0);
      const totalAccounts = summaries.reduce((n, s) => n + s.accounts.length, 0);
      const priceBlock = await solPriceBlock(currency);
      await ctx.reply(
        [
          "Summary",
          `Wallets: ${wallets.length}`,
          ...wallets.slice(0, 5).map((w, i) => `  ${i + 1}. ${w}`),
          ...(wallets.length > 5 ? [`  … ${wallets.length - 5} more`] : []),
          `Stake accounts: ${totalAccounts} · Total: ${formatSolAmount(totalSol)} SOL`,
          `Fiat: ${currency.toUpperCase()}`,
          `Notifications: ${notify.enabled ? "on" : "off"}`,
          `Last reward epoch checked: ${notify.lastRewardEpoch ?? "n/a"}`,
          "",
          priceBlock,
        ].join("\n"),
        { parse_mode: "HTML" },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("Summary failed:", message);
      await ctx.reply(`Could not build summary right now: ${message}`);
    }
  });

  bot.command("validators", async (ctx) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      await ctx.reply("Could not identify your Telegram user.");
      return;
    }
    if (!(await requirePrivateChat(ctx))) {
      return;
    }

    const wallets = await listWallets(userId);
    if (wallets.length === 0) {
      await ctx.reply("No wallets yet. Add one with /addwallet <solana_address>.");
      return;
    }

    await ctx.reply("Looking up validators…");
    try {
      const summaries = await loadWalletStakeSummaries(wallets);
      const names = await lookupNamesForSummaries(summaries);
      const aggregates = aggregateValidators(summaries, names);
      await ctx.reply(formatValidatorsReport(aggregates));
    } catch (err) {
      const message =
        err instanceof StakeRpcError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      console.error("Validators report failed:", message);
      await ctx.reply(
        err instanceof StakeRpcError
          ? message
          : `Could not build validators report right now: ${message}`,
      );
    }
  });

  bot.command("epoch", async (ctx) => {
    try {
      const timing = await fetchLiveEpochTiming();
      await ctx.reply(formatEpochStatus(timing));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("Epoch status failed:", message);
      await ctx.reply(`Could not read epoch info right now: ${message}`);
    }
  });

  bot.command("stakes", async (ctx) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      await ctx.reply("Could not identify your Telegram user.");
      return;
    }
    if (!(await requirePrivateChat(ctx))) {
      return;
    }

    const arg = commandArg(ctx.message.text);
    if (isStakesHelpArg(arg)) {
      await ctx.reply(STAKE_OPTION_USAGE);
      return;
    }

    const parsed = parseStakesCommand(arg);
    if (!parsed.ok) {
      await ctx.reply(parsed.error);
      return;
    }
    let wallets: string[];

    if (parsed.walletArg) {
      wallets = [parsed.walletArg];
    } else {
      wallets = await listWallets(userId);
      if (wallets.length === 0) {
        await ctx.reply(
          "No wallets yet. Add one with /addwallet <solana_address>, or pass an address: /stakes <solana_address>\n\nUse /stakes options: state:<...> validator:<text> sort:<...>",
        );
        return;
      }
    }

    await ctx.reply(
      wallets.length === 1
        ? "Looking up stake accounts…"
        : `Looking up stake accounts for ${wallets.length} wallets…`,
    );

    try {
      const summaries = await loadWalletStakeSummaries(wallets);
      const reportOptions = await enrichStakesOptions(parsed.options);
      const validatorNames = await lookupNamesForSummaries(summaries);
      const report = buildStakesReportText(summaries, reportOptions, validatorNames);
      const session = await createStakesSession({
        userId,
        wallets,
        options: reportOptions,
        summaries,
        names: validatorNames,
      });
      await ctx.reply(report, {
        reply_markup: stakesInlineKeyboard(session.id, reportOptions),
      });
    } catch (err) {
      const message =
        err instanceof StakeRpcError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      console.error("Stake discovery failed:", message);
      await ctx.reply(
        err instanceof StakeRpcError
          ? message
          : `Could not discover stake accounts right now: ${message}`,
      );
    }
  });

  bot.action(/^sf:([a-f0-9]+):(.*)$/i, async (ctx) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      await ctx.answerCbQuery("Could not identify your Telegram user.");
      return;
    }
    if (!(await requirePrivateChat(ctx))) {
      await ctx.answerCbQuery();
      return;
    }

    const sessionId = ctx.match[1]!;
    const action = ctx.match[2]!;
    const session = await getStakesSession(sessionId);
    if (!session || session.userId !== userId) {
      await ctx.answerCbQuery("Session expired. Run /stakes again.");
      return;
    }

    if (action === "help") {
      await ctx.answerCbQuery();
      await ctx.reply(STAKE_OPTION_USAGE);
      return;
    }

    if (action === "csv") {
      await ctx.answerCbQuery("Building CSV…");
      try {
        const { summaries, names } = await loadStakesSessionSummaries(session);
        let options = fromStakesSessionOptions(session.options);
        options = await enrichStakesOptions(options);
        const filtered = options
          ? summaries.map((summary) => applyStakesReportOptions(summary, options!, names))
          : summaries;
        const csv = buildStakesCsv(filtered, names, sessionId);
        const tmpPath = path.join(os.tmpdir(), csv.filename);
        await writeFile(tmpPath, csv.content, "utf8");
        await ctx.replyWithDocument({
          source: createReadStream(tmpPath),
          filename: csv.filename,
        }, {
          caption: `Stakes CSV · ${csv.rowCount.toLocaleString("en-US")} rows`,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error("Stakes CSV failed:", message);
        await ctx.reply(`Could not export stakes CSV: ${message}`);
      }
      return;
    }

    let options = fromStakesSessionOptions(session.options) ?? {};

    if (action === "clear") {
      options = session.options?.validatorQuery
        ? { validatorQuery: session.options.validatorQuery }
        : {};
    } else if (action.startsWith("t:")) {
      const state = action.slice(2) as StakeActivationState;
      if (!STAKE_STATES.has(state)) {
        await ctx.answerCbQuery("Unknown state filter.");
        return;
      }
      const current = new Set(options.states ?? []);
      if (current.has(state)) {
        current.delete(state);
      } else {
        current.add(state);
      }
      if (current.size === 0) {
        delete options.states;
      } else {
        options.states = [...current];
      }
    } else if (action.startsWith("o:")) {
      const sort = action.slice(2) as StakesSortMode;
      if (!STAKE_SORT_MODES.has(sort)) {
        await ctx.answerCbQuery("Unknown sort.");
        return;
      }
      options.sort = options.sort === sort ? undefined : sort;
      if (!options.sort) {
        delete options.sort;
      }
    } else {
      await ctx.answerCbQuery("Unknown action.");
      return;
    }

    const normalized: StakesReportOptions | null =
      options.validatorQuery || options.states || options.sort ? options : null;

    try {
      const { summaries, names } = await loadStakesSessionSummaries(session);
      const reportOptions = await enrichStakesOptions(normalized);
      const report = buildStakesReportText(summaries, reportOptions, names);
      await updateStakesSession(sessionId, (current) => ({
        ...current,
        options: toStakesSessionOptions(reportOptions),
      }));
      await ctx.answerCbQuery("Updated");
      try {
        await ctx.editMessageText(report, {
          reply_markup: stakesInlineKeyboard(sessionId, reportOptions),
        });
      } catch (err) {
        if (!isTelegramMessageNotModified(err)) {
          throw err;
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("Stakes filter update failed:", message);
      await ctx.answerCbQuery("Update failed");
      await ctx.reply(`Could not update stakes view: ${message}`);
    }
  });

  bot.command("rewards", async (ctx) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      await ctx.reply("Could not identify your Telegram user.");
      return;
    }
    if (!(await requirePrivateChat(ctx))) {
      return;
    }

    const arg = commandArg(ctx.message.text);
    let wallets: string[];

    if (arg) {
      if (!isValidSolanaAddress(arg)) {
        await ctx.reply("That does not look like a valid Solana base58 pubkey.");
        return;
      }
      wallets = [arg.trim()];
    } else {
      wallets = await listWallets(userId);
      if (wallets.length === 0) {
        await ctx.reply(
          "No wallets yet. Add one with /addwallet <solana_address>, or pass an address: /rewards <solana_address>",
        );
        return;
      }
    }

    const currency = await getUserCurrency(userId);
    await ctx.reply(
      wallets.length === 1
        ? `Fetching lifetime staking rewards in ${currency.toUpperCase()} (Vortex; gathering your rewards…)…`
        : `Fetching lifetime staking rewards for ${wallets.length} wallets in ${currency.toUpperCase()} (Vortex; gathering your rewards…)…`,
    );

    let reservedSessionId: string | null = null;
    try {
      const slot = await reserveRewardsSessionSlot();
      reservedSessionId = slot.id;
      const { report, bundle } = await buildRewardsReport(
        wallets,
        undefined,
        currency,
        slot.detailPath,
      );
      const session = await createRewardsSession({
        id: slot.id,
        userId,
        wallets: bundle.wallets,
        currency: report.currency,
        rolesUsed: bundle.rolesUsed,
        stakeAccountCount: bundle.stakeAccountCount,
        epochLamports: bundle.epochLamports,
        totalLamports: bundle.totalLamports,
        totalSol: report.totalSol,
        totalFiatNow: report.totalFiatNow,
        priceNow: report.priceNow,
        detailPath: bundle.detailPath,
        detailRowCount: bundle.detailRowCount,
      });
      reservedSessionId = null;

      const sent = await ctx.reply(formatRewardsReport(report), {
        parse_mode: "HTML",
        reply_markup: rewardsKeyboardForReport(session.id, report, session.filters),
      });
      await updateRewardsSession(session.id, {
        viewChatId: sent.chat.id,
        viewMessageId: sent.message_id,
        pageOffset: 0,
      });
    } catch (err) {
      if (reservedSessionId) {
        await deleteRewardsSession(reservedSessionId).catch(() => undefined);
      }
      const message =
        err instanceof VortexRewardsError || err instanceof StakeRpcError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      console.error("Rewards report failed:", message);
      await ctx.reply(
        err instanceof VortexRewardsError || err instanceof StakeRpcError
          ? message
          : `Could not build rewards report right now: ${message}`,
      );
    }
  });

  // Short opaque callback tokens: rp / rc / rf / rx / re / rw / rv.
  bot.action(/^rp:([A-Za-z0-9_-]+):(\d+)$/, async (ctx) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      await ctx.answerCbQuery("Could not identify your Telegram user.");
      return;
    }
    if (!isPrivateTelegramChat(ctx.chat?.type)) {
      await ctx.answerCbQuery("Open a private DM with the bot for rewards paging.", {
        show_alert: true,
      });
      return;
    }

    const sessionId = ctx.match[1] ?? "";
    const pageOffset = Number(ctx.match[2] ?? "0");
    if (!sessionId || !Number.isInteger(pageOffset) || pageOffset < 0) {
      await ctx.answerCbQuery("Invalid rewards page.");
      return;
    }

    const session = await getRewardsSession(sessionId);
    if (!session || session.userId !== userId) {
      await ctx.answerCbQuery("Rewards session expired. Run /rewards again.");
      return;
    }

    // Answering the callback immediately stops Telegram’s loading spinner and
    // re-enables the button — while we still fetch epoch dates / fiat. Guard
    // against a second click (or duplicate delivery) building the same page.
    const inflightKey = `rp:${sessionId}`;
    if (rewardsPageInflight.has(inflightKey)) {
      await ctx.answerCbQuery("Still loading that page…");
      return;
    }
    rewardsPageInflight.add(inflightKey);

    try {
      await ctx.answerCbQuery(pageOffset === 0 ? "Showing newest…" : "Loading older epochs…");
      const { report, session: nextSession } = await buildReportForSession(session, pageOffset);

      try {
        await ctx.editMessageText(formatRewardsReport(report), {
          parse_mode: "HTML",
          reply_markup: rewardsKeyboardForReport(
            nextSession.id,
            report,
            nextSession.filters,
          ),
        });
        await updateRewardsSession(nextSession.id, {
          viewChatId: ctx.chat?.id,
          viewMessageId: ctx.callbackQuery.message && "message_id" in ctx.callbackQuery.message
            ? ctx.callbackQuery.message.message_id
            : nextSession.viewMessageId,
        });
      } catch (err) {
        // Page already shows the requested content (duplicate edit). Not a failure.
        if (isTelegramMessageNotModified(err)) {
          return;
        }
        throw err;
      }
    } catch (err) {
      if (isTelegramMessageNotModified(err)) {
        return;
      }
      const message =
        err instanceof VortexRewardsError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      console.error("Rewards page callback failed:", message);
      try {
        await ctx.answerCbQuery("Could not load that page.", { show_alert: true });
      } catch {
        // already answered
      }
      await ctx.reply(`Could not load rewards page: ${message}`);
    } finally {
      rewardsPageInflight.delete(inflightKey);
    }
  });

  bot.action(/^rc:([A-Za-z0-9_-]+)$/, async (ctx) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      await ctx.answerCbQuery("Could not identify your Telegram user.");
      return;
    }
    if (!isPrivateTelegramChat(ctx.chat?.type)) {
      await ctx.answerCbQuery("Open a private DM with the bot for CSV export.", {
        show_alert: true,
      });
      return;
    }

    const sessionId = ctx.match[1] ?? "";
    const session = await getRewardsSession(sessionId);
    if (!session || session.userId !== userId) {
      await ctx.answerCbQuery("Rewards session expired. Run /rewards again.", {
        show_alert: true,
      });
      return;
    }

    try {
      await ctx.answerCbQuery("Building CSV…");
      const dateCache = dateCacheFromSession(session);
      const csv = await buildRewardsCsv(
        session.detailPath,
        walletsFingerprint(session.wallets),
        {
          currency: session.currency,
          priceNow: session.priceNow,
          dateByEpoch: dateCache,
        },
      );
      await updateRewardsSession(session.id, {
        dateByEpoch: dateCacheToRecord(dateCache),
      });
      await ctx.replyWithDocument(
        {
          source: createReadStream(csv.filePath),
          filename: csv.filename,
        },
        {
          caption: `Lifetime rewards CSV · ${csv.rowCount.toLocaleString("en-US")} rows · reward values in ${session.currency.toUpperCase()} (CoinGecko) · Rewards data by Vortex`,
        },
      );
    } catch (err) {
      const message =
        err instanceof VortexRewardsError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      console.error("Rewards CSV export failed:", message);
      try {
        await ctx.answerCbQuery(message.slice(0, 180), { show_alert: true });
      } catch {
        await ctx.reply(`Could not export rewards CSV: ${message}`);
      }
    }
  });

  bot.action(/^rf:([A-Za-z0-9_-]+)$/, async (ctx) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      await ctx.answerCbQuery("Could not identify your Telegram user.");
      return;
    }
    if (!isPrivateTelegramChat(ctx.chat?.type)) {
      await ctx.answerCbQuery("Open a private DM with the bot for rewards filters.", {
        show_alert: true,
      });
      return;
    }
    const sessionId = ctx.match[1] ?? "";
    const session = await getRewardsSession(sessionId);
    if (!session || session.userId !== userId) {
      await ctx.answerCbQuery("Rewards session expired. Run /rewards again.");
      return;
    }
    await ctx.answerCbQuery();
    const active = describeRewardsFilters(session.filters);
    const escape = (value: string) =>
      value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const intro =
      active.length > 0
        ? `Active filters:\n${active.map(escape).join("\n")}`
        : "No filters active.";
    try {
      await ctx.editMessageText(
        [
          "<b>Rewards filters</b>",
          intro,
          "",
          escape("Date / epoch / SOL use from→to prompts in chat."),
          escape("Wallet and validator open a picker from this session’s history."),
        ].join("\n"),
        {
          parse_mode: "HTML",
          reply_markup: rewardsFiltersMenuKeyboard(session.id),
        },
      );
    } catch (err) {
      if (!isTelegramMessageNotModified(err)) {
        throw err;
      }
    }
  });

  bot.action(/^rf:([A-Za-z0-9_-]+):([dewscb]|w:\d+|v:\d+)$/, async (ctx) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      await ctx.answerCbQuery("Could not identify your Telegram user.");
      return;
    }
    if (!isPrivateTelegramChat(ctx.chat?.type)) {
      await ctx.answerCbQuery("Open a private DM with the bot for rewards filters.", {
        show_alert: true,
      });
      return;
    }

    const sessionId = ctx.match[1] ?? "";
    const action = ctx.match[2] ?? "";
    const session = await getRewardsSession(sessionId);
    if (!session || session.userId !== userId) {
      await ctx.answerCbQuery("Rewards session expired. Run /rewards again.");
      return;
    }

    if (action === "b") {
      await ctx.answerCbQuery("Back to rewards");
      const { report, session: next } = await buildReportForSession(session, session.pageOffset);
      try {
        await ctx.editMessageText(formatRewardsReport(report), {
          parse_mode: "HTML",
          reply_markup: rewardsKeyboardForReport(next.id, report, next.filters),
        });
      } catch (err) {
        if (!isTelegramMessageNotModified(err)) {
          throw err;
        }
      }
      return;
    }

    if (action === "c") {
      await ctx.answerCbQuery("Filters cleared");
      const cleared =
        (await updateRewardsSession(session.id, {
          filters: emptyRewardsFilters(),
          pageOffset: 0,
        })) ?? session;
      const { report, session: next } = await buildReportForSession(cleared, 0);
      await ctx.editMessageText(formatRewardsReport(report), {
        parse_mode: "HTML",
        reply_markup: rewardsKeyboardForReport(next.id, report, next.filters),
      });
      return;
    }

    if (action === "d" || action === "e" || action === "s") {
      const kind = action === "d" ? "date" : action === "e" ? "epoch" : "sol";
      pendingRewardsFilterPrompt.set(userId, { sessionId, kind, step: "from" });
      await ctx.answerCbQuery("Send the from value in chat");
      const examples =
        kind === "date"
          ? "YYYY-MM-DD (example 2025-01-01). Send - to leave blank."
          : kind === "epoch"
            ? "integer epoch (example 900). Send - to leave blank."
            : "SOL amount (example 0.01). Send - to leave blank.";
      await ctx.reply(
        `Filters · ${kind} range\nSend FROM value now.\n${examples}\nOr /cancel to abort.`,
      );
      return;
    }

    if (action.startsWith("w:") || action.startsWith("v:")) {
      const isWallet = action.startsWith("w:");
      const page = Number(action.slice(2));
      const withFacets = await ensureRewardsFacets(session);
      const items = isWallet
        ? (withFacets.facets?.wallets ?? []).map((wallet, index) => ({
            index,
            text: shortWalletButton(wallet),
            data: `rw:${sessionId}:${index}`,
          }))
        : (withFacets.facets?.validators ?? []).map((validator, index) => ({
            index,
            text: validator.label.slice(0, 28),
            data: `rv:${sessionId}:${index}`,
          }));
      if (items.length === 0) {
        await ctx.answerCbQuery(
          isWallet ? "No wallets in this session." : "No validators in this session.",
          { show_alert: true },
        );
        return;
      }
      const pageSize = 8;
      const start = Math.max(0, page) * pageSize;
      const slice = items.slice(start, start + pageSize);
      const hasMore = start + pageSize < items.length;
      const rows: Array<Array<{ text: string; callback_data: string }>> = slice.map((item) => [
        { text: item.text, callback_data: item.data },
      ]);
      const nav: Array<{ text: string; callback_data: string }> = [];
      const prefix = isWallet ? "w" : "v";
      if (page > 0) {
        nav.push({
          text: "Prev",
          callback_data: `rf:${sessionId}:${prefix}:${page - 1}`,
        });
      }
      if (hasMore) {
        nav.push({
          text: "Next",
          callback_data: `rf:${sessionId}:${prefix}:${page + 1}`,
        });
      }
      if (nav.length > 0) {
        rows.push(nav);
      }
      rows.push([{ text: "Back", callback_data: `rf:${sessionId}` }]);
      await ctx.answerCbQuery();
      await ctx.editMessageText(
        isWallet ? "<b>Filter by wallet</b>" : "<b>Filter by validator</b>",
        { parse_mode: "HTML", reply_markup: { inline_keyboard: rows } },
      );
      return;
    }

    await ctx.answerCbQuery("Unknown filter action.");
  });

  bot.action(/^rw:([A-Za-z0-9_-]+):(\d+)$/, async (ctx) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      await ctx.answerCbQuery("Could not identify your Telegram user.");
      return;
    }
    if (!isPrivateTelegramChat(ctx.chat?.type)) {
      await ctx.answerCbQuery("Open a private DM with the bot for rewards filters.", {
        show_alert: true,
      });
      return;
    }
    const sessionId = ctx.match[1] ?? "";
    const index = Number(ctx.match[2] ?? "-1");
    let session = await getRewardsSession(sessionId);
    if (!session || session.userId !== userId) {
      await ctx.answerCbQuery("Rewards session expired. Run /rewards again.");
      return;
    }
    session = await ensureRewardsFacets(session);
    const wallet = session.facets?.wallets[index];
    if (!wallet) {
      await ctx.answerCbQuery("Wallet not found.", { show_alert: true });
      return;
    }
    const filters = { ...session.filters, wallet };
    const updated =
      (await updateRewardsSession(session.id, { filters, pageOffset: 0 })) ?? session;
    await ctx.answerCbQuery(`Wallet ${shortWalletButton(wallet)}`);
    const { report, session: next } = await buildReportForSession(updated, 0);
    await ctx.editMessageText(formatRewardsReport(report), {
      parse_mode: "HTML",
      reply_markup: rewardsKeyboardForReport(next.id, report, next.filters),
    });
  });

  bot.action(/^rv:([A-Za-z0-9_-]+):(\d+)$/, async (ctx) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      await ctx.answerCbQuery("Could not identify your Telegram user.");
      return;
    }
    if (!isPrivateTelegramChat(ctx.chat?.type)) {
      await ctx.answerCbQuery("Open a private DM with the bot for rewards filters.", {
        show_alert: true,
      });
      return;
    }
    const sessionId = ctx.match[1] ?? "";
    const index = Number(ctx.match[2] ?? "-1");
    let session = await getRewardsSession(sessionId);
    if (!session || session.userId !== userId) {
      await ctx.answerCbQuery("Rewards session expired. Run /rewards again.");
      return;
    }
    session = await ensureRewardsFacets(session);
    const validator = session.facets?.validators[index];
    if (!validator) {
      await ctx.answerCbQuery("Validator not found.", { show_alert: true });
      return;
    }
    const filters = {
      ...session.filters,
      validatorKey: validator.key,
      validatorLabel: validator.label,
    };
    const updated =
      (await updateRewardsSession(session.id, { filters, pageOffset: 0 })) ?? session;
    await ctx.answerCbQuery(validator.label.slice(0, 40));
    const { report, session: next } = await buildReportForSession(updated, 0);
    await ctx.editMessageText(formatRewardsReport(report), {
      parse_mode: "HTML",
      reply_markup: rewardsKeyboardForReport(next.id, report, next.filters),
    });
  });

  bot.action(/^rx:([A-Za-z0-9_-]+):(\d+)$/, async (ctx) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      await ctx.answerCbQuery("Could not identify your Telegram user.");
      return;
    }
    if (!isPrivateTelegramChat(ctx.chat?.type)) {
      await ctx.answerCbQuery("Open a private DM with the bot to expand epochs.", {
        show_alert: true,
      });
      return;
    }
    const sessionId = ctx.match[1] ?? "";
    const pickerPage = Number(ctx.match[2] ?? "0");
    const session = await getRewardsSession(sessionId);
    if (!session || session.userId !== userId) {
      await ctx.answerCbQuery("Rewards session expired. Run /rewards again.");
      return;
    }

    const filters = session.filters ?? emptyRewardsFilters();
    const dateCache = dateCacheFromSession(session);
    let epochLamports = session.epochLamports;
    if (rewardsFiltersActive(filters)) {
      const view = await buildFilteredRewardsView(
        session.detailPath,
        filters,
        dateCache,
        session.epochLamports[0]?.epoch ?? 0,
      );
      epochLamports = view.epochLamports;
      await updateRewardsSession(session.id, { dateByEpoch: dateCacheToRecord(dateCache) });
    }

    const start = Math.max(0, pickerPage) * EXPAND_EPOCHS_PER_PICKER_PAGE;
    const epochs = epochLamports
      .slice(start, start + EXPAND_EPOCHS_PER_PICKER_PAGE)
      .map((row) => row.epoch);
    const hasMore = start + EXPAND_EPOCHS_PER_PICKER_PAGE < epochLamports.length;
    if (epochs.length === 0) {
      await ctx.answerCbQuery("No epochs to expand.", { show_alert: true });
      return;
    }
    await ctx.answerCbQuery();
    await ctx.editMessageText(
      [
        "<b>Expand epoch</b>",
        "Pick an epoch from the current filtered history (newest first).",
        "Shows validator, truncated wallet, and stake accounts for that epoch.",
      ].join("\n"),
      {
        parse_mode: "HTML",
        reply_markup: rewardsExpandEpochKeyboard(session.id, epochs, pickerPage, hasMore),
      },
    );
  });

  bot.action(/^re:([A-Za-z0-9_-]+):(\d+)$/, async (ctx) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      await ctx.answerCbQuery("Could not identify your Telegram user.");
      return;
    }
    if (!isPrivateTelegramChat(ctx.chat?.type)) {
      await ctx.answerCbQuery("Open a private DM with the bot to expand epochs.", {
        show_alert: true,
      });
      return;
    }
    const sessionId = ctx.match[1] ?? "";
    const epoch = Number(ctx.match[2] ?? "-1");
    const session = await getRewardsSession(sessionId);
    if (!session || session.userId !== userId || !Number.isInteger(epoch) || epoch < 0) {
      await ctx.answerCbQuery("Rewards session expired. Run /rewards again.");
      return;
    }

    await ctx.answerCbQuery(`Expanding epoch ${epoch}…`);
    const filters = session.filters ?? emptyRewardsFilters();
    const dateCache = dateCacheFromSession(session);
    const view = await buildExpandedEpochView(
      session.detailPath,
      epoch,
      filters,
      dateCache,
      session.epochLamports[0]?.epoch ?? epoch,
    );
    await updateRewardsSession(session.id, { dateByEpoch: dateCacheToRecord(dateCache) });
    if (!view) {
      await ctx.reply(`No stake rewards for epoch ${epoch} with the current filters.`);
      return;
    }
    await ctx.reply(formatExpandedEpochMessage(view, session.currency, session.priceNow), {
      parse_mode: "HTML",
      reply_markup: {
        inline_keyboard: [[{ text: "Dismiss", callback_data: `rd:${sessionId}` }]],
      },
    });
  });

  bot.action(/^rd:([A-Za-z0-9_-]+)$/, async (ctx) => {
    await ctx.answerCbQuery("Done");
    try {
      await ctx.deleteMessage();
    } catch {
      // ignore if Telegram won't delete
    }
  });

  bot.command("cancel", async (ctx) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      return;
    }
    if (pendingRewardsFilterPrompt.has(userId)) {
      pendingRewardsFilterPrompt.delete(userId);
      await ctx.reply("Cancelled the filter prompt.");
      return;
    }
    await ctx.reply("Nothing to cancel.");
  });

  bot.on("text", async (ctx, nextMiddleware) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      return nextMiddleware();
    }
    const pending = pendingRewardsFilterPrompt.get(userId);
    if (!pending) {
      return nextMiddleware();
    }
    if (!isPrivateTelegramChat(ctx.chat?.type)) {
      pendingRewardsFilterPrompt.delete(userId);
      return nextMiddleware();
    }

    const text = ctx.message.text.trim();
    if (text.startsWith("/")) {
      return nextMiddleware();
    }

    const session = await getRewardsSession(pending.sessionId);
    if (!session || session.userId !== userId) {
      pendingRewardsFilterPrompt.delete(userId);
      await ctx.reply("Rewards session expired. Run /rewards again.");
      return;
    }

    const clearToken = text === "-" || text.toLowerCase() === "clear" || text.toLowerCase() === "none";

    if (pending.step === "from") {
      if (!clearToken) {
        if (pending.kind === "date" && !parseIsoDateInput(text)) {
          await ctx.reply("Send FROM as YYYY-MM-DD, or - to leave blank.");
          return;
        }
        if (pending.kind === "epoch" && parseEpochInput(text) === null) {
          await ctx.reply("Send FROM as a non-negative epoch integer, or - to leave blank.");
          return;
        }
        if (pending.kind === "sol" && parseSolInput(text) === null) {
          await ctx.reply("Send FROM as a non-negative SOL number, or - to leave blank.");
          return;
        }
      }
      pendingRewardsFilterPrompt.set(userId, {
        ...pending,
        step: "to",
        fromRaw: clearToken ? undefined : text,
      });
      await ctx.reply(
        `Got FROM. Now send TO value for ${pending.kind} (or - to leave blank). /cancel to abort.`,
      );
      return;
    }

    // step === "to"
    if (!clearToken) {
      if (pending.kind === "date" && !parseIsoDateInput(text)) {
        await ctx.reply("Send TO as YYYY-MM-DD, or - to leave blank.");
        return;
      }
      if (pending.kind === "epoch" && parseEpochInput(text) === null) {
        await ctx.reply("Send TO as a non-negative epoch integer, or - to leave blank.");
        return;
      }
      if (pending.kind === "sol" && parseSolInput(text) === null) {
        await ctx.reply("Send TO as a non-negative SOL number, or - to leave blank.");
        return;
      }
    }

    const filters: RewardsFilters = { ...session.filters };
    if (pending.kind === "date") {
      filters.dateFrom = pending.fromRaw ? parseIsoDateInput(pending.fromRaw) ?? undefined : undefined;
      filters.dateTo = clearToken ? undefined : parseIsoDateInput(text) ?? undefined;
    } else if (pending.kind === "epoch") {
      filters.epochFrom =
        pending.fromRaw !== undefined ? parseEpochInput(pending.fromRaw) ?? undefined : undefined;
      filters.epochTo = clearToken ? undefined : parseEpochInput(text) ?? undefined;
    } else {
      filters.solFrom =
        pending.fromRaw !== undefined ? parseSolInput(pending.fromRaw) ?? undefined : undefined;
      filters.solTo = clearToken ? undefined : parseSolInput(text) ?? undefined;
    }

    if (
      filters.dateFrom &&
      filters.dateTo &&
      filters.dateFrom > filters.dateTo
    ) {
      await ctx.reply("FROM date must be on or before TO date.");
      return;
    }
    if (
      filters.epochFrom !== undefined &&
      filters.epochTo !== undefined &&
      filters.epochFrom > filters.epochTo
    ) {
      await ctx.reply("FROM epoch must be ≤ TO epoch.");
      return;
    }
    if (
      filters.solFrom !== undefined &&
      filters.solTo !== undefined &&
      filters.solFrom > filters.solTo
    ) {
      await ctx.reply("FROM SOL must be ≤ TO SOL.");
      return;
    }

    pendingRewardsFilterPrompt.delete(userId);
    const updated =
      (await updateRewardsSession(session.id, { filters, pageOffset: 0 })) ?? session;
    const { report, session: nextSession } = await buildReportForSession(updated, 0);
    await ctx.reply(`Applied ${pending.kind} filter.`);

    if (nextSession.viewChatId && nextSession.viewMessageId) {
      try {
        await ctx.telegram.editMessageText(
          nextSession.viewChatId,
          nextSession.viewMessageId,
          undefined,
          formatRewardsReport(report),
          {
            parse_mode: "HTML",
            reply_markup: rewardsKeyboardForReport(
              nextSession.id,
              report,
              nextSession.filters,
            ),
          },
        );
      } catch (err) {
        if (!isTelegramMessageNotModified(err)) {
          await ctx.reply(formatRewardsReport(report), {
            parse_mode: "HTML",
            reply_markup: rewardsKeyboardForReport(
              nextSession.id,
              report,
              nextSession.filters,
            ),
          });
        }
      }
    } else {
      await ctx.reply(formatRewardsReport(report), {
        parse_mode: "HTML",
        reply_markup: rewardsKeyboardForReport(
          nextSession.id,
          report,
          nextSession.filters,
        ),
      });
    }
  });

  bot.command("forget", async (ctx) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      await ctx.reply("Could not identify your Telegram user.");
      return;
    }
    if (!(await requirePrivateChat(ctx))) {
      return;
    }

    const arg = commandArg(ctx.message.text).toLowerCase();
    if (arg !== "confirm") {
      await ctx.reply(
        [
          "This deletes <b>your</b> bot data on this server:",
          "• tracked wallets",
          "• fiat preference",
          "• notification prefs / last-seen stake state",
          "• short-lived /stakes and /rewards sessions",
          "",
          "It does not affect the Solana chain or other users.",
          "",
          "To proceed, send:",
          "<code>/forget confirm</code>",
        ].join("\n"),
        { parse_mode: "HTML" },
      );
      return;
    }

    try {
      pendingRewardsFilterPrompt.delete(userId);
      const walletCount = await clearWallets(userId);
      const hadCurrency = await clearUserCurrency(userId);
      const hadNotify = await clearNotifyState(userId);
      const rewardsSessions = await deleteRewardsSessionsForUser(userId);
      const stakesSessions = await deleteStakesSessionsForUser(userId);
      await ctx.reply(
        [
          "Your SolStakePulseBot data was wiped.",
          `Wallets removed: ${walletCount}`,
          `Fiat preference cleared: ${hadCurrency ? "yes" : "already default"}`,
          `Notify state cleared: ${hadNotify ? "yes" : "none stored"}`,
          `Rewards sessions cleared: ${rewardsSessions}`,
          `Stakes sessions cleared: ${stakesSessions}`,
          "",
          "Add a wallet again with /addwallet when you are ready.",
        ].join("\n"),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error("Forget/wipe failed:", message);
      await ctx.reply(`Could not wipe your data right now: ${message}`);
    }
  });

  bot.command("notify", async (ctx) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      await ctx.reply("Could not identify your Telegram user.");
      return;
    }
    if (!(await requirePrivateChat(ctx))) {
      return;
    }

    const rawArg = commandArg(ctx.message.text);
    const arg = rawArg.toLowerCase();
    const parts = rawArg.trim().split(/\s+/).filter(Boolean);
    const wallets = await listWallets(userId);
    const currency = await getUserCurrency(userId);

    if (!arg || arg === "status") {
      const state = await getNotifyState(userId);
      await ctx.reply(
        [
          formatNotifyStatus(state, wallets.length),
          `Reward fiat: ${currency.toUpperCase()} (change with /currency)`,
        ].join("\n"),
      );
      return;
    }

    if (parts[0]?.toLowerCase() === "quiet") {
      if (parts.length === 1 || parts[1]?.toLowerCase() === "off") {
        const state = await setNotifyQuietHours(userId, null, null);
        await ctx.reply(
          ["Quiet hours disabled.", "", formatNotifyStatus(state, wallets.length)].join("\n"),
        );
        return;
      }
      if (parts.length >= 3) {
        const start = Number(parts[1]);
        const end = Number(parts[2]);
        if (
          !Number.isInteger(start) ||
          !Number.isInteger(end) ||
          start < 0 ||
          start > 23 ||
          end < 0 ||
          end > 23
        ) {
          await ctx.reply(
            "Quiet hours need integer UTC hours 0–23.\nExample: /notify quiet 22 7\nDisable: /notify quiet off",
          );
          return;
        }
        const state = await setNotifyQuietHours(userId, start, end);
        await ctx.reply(
          [
            `Quiet hours set to ${String(start).padStart(2, "0")}:00→${String(end).padStart(2, "0")}:00 UTC.`,
            "Alerts are suppressed during this window (state still updates).",
            "",
            formatNotifyStatus(state, wallets.length),
          ].join("\n"),
        );
        return;
      }
      await ctx.reply("Usage: /notify quiet <startHour> <endHour> · /notify quiet off");
      return;
    }

    if (parts[0]?.toLowerCase() === "alerts") {
      if (parts.length === 1) {
        const state = await getNotifyState(userId);
        await ctx.reply(formatNotifyStatus(state, wallets.length));
        return;
      }
      if (parts.length >= 3) {
        const kindRaw = parts[1]!.toLowerCase();
        const aliases: Record<string, NotifyAlertKind> = {
          reward: "reward",
          rewards: "reward",
          activated: "activated",
          activate: "activated",
          activation: "activated",
          deactivated: "deactivated",
          deactivate: "deactivated",
          deactivation: "deactivated",
          withdrawable: "withdrawable",
          ready: "withdrawable",
          withdrawn: "withdrawn",
          closed: "withdrawn",
        };
        const kind = aliases[kindRaw];
        const enabledRaw = parts[2]!.toLowerCase();
        if (!kind || !NOTIFY_ALERT_KINDS.has(kind)) {
          await ctx.reply(
            "Unknown alert type. Use reward, activated, deactivated, withdrawable, or withdrawn.",
          );
          return;
        }
        if (!["on", "off", "enable", "disable", "true", "false", "1", "0"].includes(enabledRaw)) {
          await ctx.reply("Use on or off. Example: /notify alerts reward off");
          return;
        }
        const enabled = ["on", "enable", "true", "1"].includes(enabledRaw);
        const state = await setNotifyAlertEnabled(userId, kind, enabled);
        await ctx.reply(
          [
            `Alert type ${kind} turned ${enabled ? "on" : "off"}.`,
            "",
            formatNotifyStatus(state, wallets.length),
          ].join("\n"),
        );
        return;
      }
      await ctx.reply(
        "Usage: /notify alerts · /notify alerts <reward|activated|deactivated|withdrawable|withdrawn> <on|off>",
      );
      return;
    }

    if (arg === "on" || arg === "enable" || arg === "start") {
      if (wallets.length === 0) {
        await ctx.reply(
          "Add at least one wallet with /addwallet <solana_address> before enabling notifications.",
        );
        return;
      }
      const state = await setNotifyEnabled(userId, true);
      await ctx.reply(
        [
          "Staking notifications enabled.",
          `You will be alerted on new epoch inflation rewards (with CoinGecko ${currency.toUpperCase()}) and stake activate/deactivate.`,
          "Activate alerts include validator name and epochs/ETA until active (hours + minutes).",
          "Deactivate alerts include validator name and wallet-style remaining cooldown (hours/minutes until this epoch ends).",
          "When cooldown finishes you get a separate “Ready to withdraw” alert (timed near the epoch boundary, not only on the next poll).",
          "After you close the stake account you get a “Stake withdrawn” confirmation.",
          "Alerts use a compact card layout (amount + validator first).",
          "The next background poll baselines steady active stakes silently; in-flight activating/deactivating stakes still get a one-shot catch-up alert.",
          "",
          formatNotifyStatus(state, wallets.length),
          `Reward fiat: ${currency.toUpperCase()} (change with /currency)`,
        ].join("\n"),
      );
      return;
    }

    if (arg === "off" || arg === "disable" || arg === "stop") {
      const state = await setNotifyEnabled(userId, false);
      await ctx.reply(
        ["Staking notifications disabled.", "", formatNotifyStatus(state, wallets.length)].join(
          "\n",
        ),
      );
      return;
    }

    await ctx.reply(
      [
        "Usage:",
        "/notify [on|off|status]",
        "/notify quiet <startHour> <endHour> · /notify quiet off",
        "/notify alerts · /notify alerts <type> <on|off>",
      ].join("\n"),
    );
  });

  bot.help(async (ctx) => {
    await ctx.reply(formatHelpMenuHtml(), {
      parse_mode: "HTML",
      reply_markup: helpMenuKeyboard(),
    });
  });

  bot.action(/^hg:(.+)$/i, async (ctx) => {
    const topicRaw = ctx.match[1] ?? "";
    const parsed = parseHelpTopicId(topicRaw);
    if (!parsed) {
      await ctx.answerCbQuery("Unknown help topic.");
      return;
    }

    try {
      if (parsed === "menu") {
        await ctx.answerCbQuery();
        await ctx.editMessageText(formatHelpMenuHtml(), {
          parse_mode: "HTML",
          reply_markup: helpMenuKeyboard(),
        });
        return;
      }

      await ctx.answerCbQuery();
      await ctx.editMessageText(formatHelpTopicHtml(parsed), {
        parse_mode: "HTML",
        reply_markup: helpTopicKeyboard(parsed),
      });
    } catch (err) {
      if (isTelegramMessageNotModified(err)) {
        await ctx.answerCbQuery();
        return;
      }
      // Callback may be on a photo/document message; fall back to a new reply.
      console.warn(
        `Help guide edit failed; replying instead: ${err instanceof Error ? err.message : String(err)}`,
      );
      await ctx.answerCbQuery();
      if (parsed === "menu") {
        await ctx.reply(formatHelpMenuHtml(), {
          parse_mode: "HTML",
          reply_markup: helpMenuKeyboard(),
        });
      } else {
        await ctx.reply(formatHelpTopicHtml(parsed), {
          parse_mode: "HTML",
          reply_markup: helpTopicKeyboard(parsed),
        });
      }
    }
  });

  return bot;
}
