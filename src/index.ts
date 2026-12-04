import { config } from "./config.js";
import { createBot } from "./bot.js";

const bot = createBot(config.telegramBotToken);

bot.launch().then(() => {
  console.log("SolStakePulseBot is running (long polling).");
  console.log(`Solana RPC (reserved for later PRs): ${config.solanaRpcUrl}`);
});

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
