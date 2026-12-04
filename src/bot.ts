import { Telegraf } from "telegraf";
import { formatSolUsdLine, getSolUsdPrice } from "./coingecko.js";
import {
  formatNotifyStatus,
  getNotifyState,
  setNotifyEnabled,
} from "./notifications.js";
import {
  buildRewardsReport,
  formatRewardsReport,
} from "./rewards.js";
import {
  formatStakesReport,
  StakeRpcError,
  summarizeWalletStakes,
  type WalletStakeSummary,
} from "./stakes.js";
import { addWallet, isValidSolanaAddress, listWallets, removeWallet } from "./wallets.js";

const HELP = [
  "Commands:",
  "/start — welcome + current SOL/USD",
  "/price — current SOL/USD from CoinGecko Pro",
  "/addwallet <solana_address> — track a wallet for your Telegram user",
  "/removewallet <solana_address> — stop tracking a wallet",
  "/wallets — list wallets you are tracking",
  "/stakes [solana_address] — stake accounts for your wallets (or one address)",
  "/rewards [solana_address] — inflation rewards with USD then/now (CoinGecko Pro)",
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

async function solPriceBlock(): Promise<string> {
  try {
    const price = await getSolUsdPrice();
    return formatSolUsdLine(price);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("CoinGecko Pro SOL/USD fetch failed:", message);
    return "Could not fetch SOL/USD from CoinGecko Pro right now. Try /price again in a moment.";
  }
}

export function createBot(token: string): Telegraf {
  const bot = new Telegraf(token);

  bot.start(async (ctx) => {
    const priceBlock = await solPriceBlock();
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
    await ctx.reply(await solPriceBlock());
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

    await ctx.reply(
      wallets.length === 1
        ? "Building rewards report (this can take a minute)…"
        : `Building rewards report for ${wallets.length} wallets (this can take a minute)…`,
    );

    try {
      const report = await buildRewardsReport(wallets);
      await ctx.reply(formatRewardsReport(report));
    } catch (err) {
      const message =
        err instanceof StakeRpcError
          ? err.message
          : err instanceof Error
            ? err.message
            : String(err);
      console.error("Rewards report failed:", message);
      await ctx.reply(
        err instanceof StakeRpcError
          ? message
          : `Could not build rewards report right now: ${message}`,
      );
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

    if (!arg || arg === "status") {
      const state = await getNotifyState(userId);
      await ctx.reply(formatNotifyStatus(state, wallets.length));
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
          "You will be alerted on new epoch inflation rewards (with CoinGecko USD) and stake activate/deactivate.",
          "The next background poll baselines your current stake state silently (no backlog spam).",
          "",
          formatNotifyStatus(state, wallets.length),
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
