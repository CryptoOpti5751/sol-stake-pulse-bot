import Coingecko from "@coingecko/coingecko-typescript";
import { config } from "./config.js";

const client = new Coingecko({
  proAPIKey: config.coingeckoApiKey,
  environment: "pro",
});

export type SolUsdPrice = {
  usd: number;
  change24hPct: number | null;
  lastUpdatedAt: number | null;
};

/** Current SOL/USD via CoinGecko Pro `/simple/price` (coin id: solana). */
export async function getSolUsdPrice(): Promise<SolUsdPrice> {
  const response = await client.simple.price.get({
    ids: "solana",
    vs_currencies: "usd",
    include_24hr_change: true,
    include_last_updated_at: true,
  });

  const sol = response.solana;
  const usd = sol?.usd;
  if (typeof usd !== "number") {
    throw new Error("CoinGecko Pro response did not include solana.usd");
  }

  return {
    usd,
    change24hPct: typeof sol.usd_24h_change === "number" ? sol.usd_24h_change : null,
    lastUpdatedAt: typeof sol.last_updated_at === "number" ? sol.last_updated_at : null,
  };
}

export function formatSolUsdLine(price: SolUsdPrice): string {
  const usd = price.usd.toLocaleString("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2,
  });

  let line = `SOL/USD: ${usd}`;
  if (price.change24hPct !== null) {
    const sign = price.change24hPct >= 0 ? "+" : "";
    line += ` (${sign}${price.change24hPct.toFixed(2)}% 24h)`;
  }
  line += "\nData by CoinGecko API";
  return line;
}
