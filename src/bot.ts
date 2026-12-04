import { Telegraf } from "telegraf";
import { formatSolUsdLine, getSolUsdPrice } from "./coingecko.js";

const HELP = [
  "Commands:",
  "/start — welcome + current SOL/USD",
  "/price — current SOL/USD from CoinGecko Pro",
  "",
  "Coming soon: add wallets, stake account summary, epoch rewards, notifications.",
].join("\n");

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
        "Track Solana native staking rewards for your wallets (scaffold — staking features next).",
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

  bot.help(async (ctx) => {
    await ctx.reply(HELP);
  });

  return bot;
}
