import { config } from "./config.js";
import { createBot } from "./bot.js";
import {
  startNotificationPoller,
  stopNotificationPoller,
} from "./notifications.js";

const bot = createBot(config.telegramBotToken);

bot.launch().then(() => {
  console.log("SolStakePulseBot is running (long polling).");
  console.log(`Solana RPC: ${config.solanaRpcUrl}`);
  startNotificationPoller(bot);
});

function shutdown(signal: string): void {
  stopNotificationPoller();
  bot.stop(signal);
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
