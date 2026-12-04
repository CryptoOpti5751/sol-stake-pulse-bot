import "dotenv/config";

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required env var: ${name}. Copy env.example to .env and fill it in.`);
  }
  return value;
}

const DEFAULT_NOTIFY_POLL_MS = 5 * 60 * 1000;

function optionalPositiveInt(name: string, fallback: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) {
    return fallback;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive number of milliseconds`);
  }
  return Math.floor(parsed);
}

export const config = {
  telegramBotToken: required("TELEGRAM_BOT_TOKEN"),
  coingeckoApiKey: required("COINGECKO_API_KEY"),
  solanaRpcUrl: process.env.SOLANA_RPC_URL?.trim() || "https://api.mainnet-beta.solana.com",
  /** Background stake/reward notification poll interval (ms). */
  notifyPollIntervalMs: optionalPositiveInt(
    "NOTIFY_POLL_INTERVAL_MS",
    DEFAULT_NOTIFY_POLL_MS,
  ),
};
