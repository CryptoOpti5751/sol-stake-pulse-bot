import { createReadStream } from "node:fs";
import { Telegraf } from "telegraf";
import { formatCoinGeckoAttributionHtml } from "./attribution.js";
import {
  formatSolFiatLine,
  getSolFiatPrice,
  getSupportedVsCurrencies,
  isSupportedVsCurrency,
} from "./coingecko.js";
import { DEFAULT_FIAT, getUserCurrency, setUserCurrency } from "./currency.js";
import {
  formatNotifyStatus,
  getNotifyState,
  setNotifyEnabled,
} from "./notifications.js";
import {
  buildRewardsCsv,
  buildRewardsReport,
  buildRewardsReportPage,
  formatRewardsReport,
  rewardsInlineKeyboard,
  VortexRewardsError,
} from "./rewards.js";
import {
  createRewardsSession,
  deleteRewardsSession,
  getRewardsSession,
  reserveRewardsSessionSlot,
  walletsFingerprint,
} from "./rewards-session.js";
import {
  formatStakesReportWithOptions,
  formatStakesReport,
  type StakesReportOptions,
  type StakesSortMode,
  type StakeActivationState,
  StakeRpcError,
  summarizeWalletStakes,
  type WalletStakeSummary,
} from "./stakes.js";
import { isPrivateTelegramChat, PRIVATE_CHAT_REQUIRED } from "./privacy.js";
import { addWallet, isValidSolanaAddress, listWallets, removeWallet } from "./wallets.js";

const HELP = [
  "Commands:",
  "/start — welcome + current SOL price (your fiat)",
  "/price — current SOL price from CoinGecko Pro (your fiat)",
  "/currency — show preferred fiat",
  "/currency list — CoinGecko-supported vs currencies",
  "/currency <code> — set preferred fiat (default usd)",
  "/addwallet <solana_address> — track a wallet for your Telegram user",
  "/removewallet <solana_address> — stop tracking a wallet",
  "/wallets — list wallets you are tracking",
  "/stakes [solana_address] [options] — stake accounts for your wallets (or one address); options: state, validator, sort",
  "/rewards [solana_address] — lifetime inflation rewards (incl. inactive/closed) with fiat then/now; Show older / Export CSV buttons",
  "/notify [on|off|status] — enable, disable, or check staking notifications",
  "",
  "Privacy: use a private DM for wallet/staking commands. Tracked wallets are stored per Telegram user and are not shown to other users.",
].join("\n");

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

const STAKE_OPTION_USAGE = [
  "Usage:",
  "/stakes [solana_address]",
  "/stakes [solana_address] [state:active|inactive|activating|deactivating] [validator:<text>] [sort:highest|lowest|validator|validator_desc]",
  "",
  "Examples:",
  "/stakes",
  "/stakes Fh3...AbC",
  "/stakes state:active sort:highest",
  "/stakes validator:Jito sort:validator",
].join("\n");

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
        "Welcome to SolStakePulseBot.",
        "Track Solana native staking rewards for your wallets.",
        "",
        privacyLine,
        "Each Telegram user has their own wallet list, fiat preference, and notification settings.",
        "",
        HELP,
        "",
        priceBlock,
      ].join("\n"),
      { parse_mode: "HTML" },
    );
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
      const summaries: WalletStakeSummary[] = [];
      for (const wallet of wallets) {
        summaries.push(await summarizeWalletStakes(wallet));
      }
      const report = parsed.options
        ? formatStakesReportWithOptions(summaries, parsed.options)
        : formatStakesReport(summaries);
      await ctx.reply(report);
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
        ? `Fetching lifetime staking rewards in ${currency.toUpperCase()} (Vortex; large wallets can take tens of seconds)…`
        : `Fetching lifetime staking rewards for ${wallets.length} wallets in ${currency.toUpperCase()} (Vortex; can take a while)…`,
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

      await ctx.reply(formatRewardsReport(report), {
        parse_mode: "HTML",
        reply_markup: rewardsInlineKeyboard(
          session.id,
          report.pageOffset,
          report.hasOlder,
          report.hasNewer,
        ),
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

  // Short opaque callback tokens: rp:{id}:{page} (paginate) / rc:{id} (CSV).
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
      const report = await buildRewardsReportPage(
        {
          wallets: session.wallets,
          rolesUsed: session.rolesUsed,
          stakeAccountCount: session.stakeAccountCount,
          epochLamports: session.epochLamports,
          totalLamports: session.totalLamports,
        },
        session.currency,
        pageOffset,
        undefined,
        session.priceNow,
      );

      try {
        await ctx.editMessageText(formatRewardsReport(report), {
          parse_mode: "HTML",
          reply_markup: rewardsInlineKeyboard(
            session.id,
            report.pageOffset,
            report.hasOlder,
            report.hasNewer,
          ),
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
      const csv = await buildRewardsCsv(
        session.detailPath,
        walletsFingerprint(session.wallets),
      );
      await ctx.replyWithDocument(
        {
          source: createReadStream(csv.filePath),
          filename: csv.filename,
        },
        {
          caption: `Lifetime rewards CSV · ${csv.rowCount.toLocaleString("en-US")} rows · ${session.detailRowCount.toLocaleString("en-US")} Vortex rows cached · Rewards data by Vortex`,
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

  bot.command("notify", async (ctx) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      await ctx.reply("Could not identify your Telegram user.");
      return;
    }
    if (!(await requirePrivateChat(ctx))) {
      return;
    }

    const arg = commandArg(ctx.message.text).toLowerCase();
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

    await ctx.reply("Usage: /notify [on|off|status]");
  });

  bot.help(async (ctx) => {
    await ctx.reply(HELP);
  });

  return bot;
}
