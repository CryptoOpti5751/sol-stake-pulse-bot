import { createReadStream } from "node:fs";
import { Telegraf } from "telegraf";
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
  formatStakesReport,
  StakeRpcError,
  summarizeWalletStakes,
  type WalletStakeSummary,
} from "./stakes.js";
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
  "/stakes [solana_address] — stake accounts for your wallets (or one address)",
  "/rewards [solana_address] — lifetime inflation rewards (incl. inactive/closed) with fiat then/now; Show older / Export CSV buttons",
  "/notify [on|off|status] — enable, disable, or check staking notifications",
].join("\n");

function commandArg(text: string | undefined): string {
  if (!text) {
    return "";
  }
  const parts = text.trim().split(/\s+/);
  return parts.slice(1).join(" ").trim();
}

function requireUserId(ctx: { from?: { id: number } }): number | null {
  return ctx.from?.id ?? null;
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
    "Set one with /currency <code> (e.g. /currency eur).",
    "Data by CoinGecko API",
  ].join("\n");
}

export function createBot(token: string): Telegraf {
  const bot = new Telegraf(token);

  bot.start(async (ctx) => {
    const userId = requireUserId(ctx);
    const currency = userId === null ? DEFAULT_FIAT : await getUserCurrency(userId);
    const priceBlock = await solPriceBlock(currency);
    await ctx.reply(
      [
        "Welcome to SolStakePulseBot.",
        "Track Solana native staking rewards for your wallets.",
        "",
        HELP,
        "",
        priceBlock,
      ].join("\n"),
    );
  });

  bot.command("price", async (ctx) => {
    const userId = requireUserId(ctx);
    const currency = userId === null ? DEFAULT_FIAT : await getUserCurrency(userId);
    await ctx.reply(await solPriceBlock(currency));
  });

  bot.command("currency", async (ctx) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      await ctx.reply("Could not identify your Telegram user.");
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
        await ctx.reply(formatCurrencyList(codes));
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
          "No wallets yet. Add one with /addwallet <solana_address>, or pass an address: /stakes <solana_address>",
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
      await ctx.reply(formatStakesReport(summaries));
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
    }
  });

  bot.action(/^rc:([A-Za-z0-9_-]+)$/, async (ctx) => {
    const userId = requireUserId(ctx);
    if (userId === null) {
      await ctx.answerCbQuery("Could not identify your Telegram user.");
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
          caption: `Lifetime rewards CSV · ${csv.rowCount.toLocaleString("en-US")} rows · ${session.detailRowCount.toLocaleString("en-US")} Vortex rows cached`,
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
          "The next background poll baselines your current stake state silently (no backlog spam).",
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
