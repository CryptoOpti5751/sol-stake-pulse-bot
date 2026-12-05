import { config } from "./config.js";
import { createBot } from "./bot.js";
import {
  startNotificationPoller,
  stopNotificationPoller,
} from "./notifications.js";

const bot = createBot(config.telegramBotToken);

// Telegraf's launch() promise only settles when polling stops. Use the onLaunch
// callback so the notification poller starts when the bot is actually ready.
bot
  .launch(() => {
    console.log("SolStakePulseBot is running (long polling).");
    console.log(`Solana RPC: ${config.solanaRpcUrl}`);
    startNotificationPoller(bot);
  })
  .catch((err) => {
    const detail = err instanceof Error ? err.message : String(err);
    console.error("Bot failed to launch:", detail);
    process.exitCode = 1;
  });

function shutdown(signal: string): void {
  stopNotificationPoller();
  bot.stop(signal);
}

process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
