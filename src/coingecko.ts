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

/** Format a Calendar date as `YYYY-MM-DD` (UTC). */
export function toIsoDateUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Historical SOL/USD on a calendar day via CoinGecko Pro `/coins/solana/history`.
 * `dateIso` must be `YYYY-MM-DD` (UTC).
 */
export async function getSolUsdPriceOnDate(dateIso: string): Promise<number> {
  const response = await client.coins.history.get("solana", {
    date: dateIso,
    localization: false,
  });
  const usd = response.market_data?.current_price?.usd;
  if (typeof usd !== "number") {
    throw new Error(`CoinGecko Pro history for ${dateIso} did not include solana USD`);
  }
  return usd;
}

/**
 * Map each `YYYY-MM-DD` to a SOL/USD close using CoinGecko Pro
 * `/coins/solana/market_chart/range` (daily), falling back to `/history` per miss.
 */
export async function getSolUsdPricesOnDates(dateIsos: string[]): Promise<Map<string, number>> {
  const unique = [...new Set(dateIsos.filter(Boolean))].sort();
  const result = new Map<string, number>();
  if (unique.length === 0) {
    return result;
  }

  const from = unique[0]!;
  const to = unique[unique.length - 1]!;
  // Range end is exclusive in some CoinGecko versions — pad one day.
  const toExclusive = toIsoDateUtc(Date.parse(`${to}T00:00:00.000Z`) + 24 * 60 * 60 * 1000);

  try {
    const chart = await client.coins.marketChart.getRange("solana", {
      vs_currency: "usd",
      from,
      to: toExclusive,
      interval: "daily",
    });
    for (const point of chart.prices ?? []) {
      const [ts, price] = point;
      if (typeof ts !== "number" || typeof price !== "number") {
        continue;
      }
      result.set(toIsoDateUtc(ts), price);
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.warn("CoinGecko market_chart/range failed; falling back to history:", detail);
  }

  for (const date of unique) {
    if (result.has(date)) {
      continue;
    }
    result.set(date, await getSolUsdPriceOnDate(date));
  }

  return result;
}
