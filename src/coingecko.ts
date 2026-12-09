import Coingecko from "@coingecko/coingecko-typescript";
import { formatCoinGeckoAttributionHtml } from "./attribution.js";
import { config } from "./config.js";
import { DEFAULT_FIAT } from "./currency.js";

const client = new Coingecko({
  proAPIKey: config.coingeckoApiKey,
  environment: "pro",
});

const SUPPORTED_CACHE_TTL_MS = 60 * 60 * 1000;

let supportedCache: { codes: string[]; fetchedAt: number } | null = null;

export type SolFiatPrice = {
  currency: string;
  price: number;
  change24hPct: number | null;
  lastUpdatedAt: number | null;
};

/** @deprecated Prefer SolFiatPrice; kept as an alias for USD call sites. */
export type SolUsdPrice = SolFiatPrice & { usd: number };

function normalizeVsCurrency(code: string): string {
  return code.trim().toLowerCase();
}

function changeKey(vs: string): string {
  return `${vs}_24h_change`;
}

/**
 * CoinGecko Pro `/simple/supported_vs_currencies` — cached for an hour.
 * Includes fiat (and a few crypto) quote currencies CoinGecko accepts as `vs_currencies`.
 */
export async function getSupportedVsCurrencies(forceRefresh = false): Promise<string[]> {
  const now = Date.now();
  if (
    !forceRefresh &&
    supportedCache &&
    now - supportedCache.fetchedAt < SUPPORTED_CACHE_TTL_MS
  ) {
    return [...supportedCache.codes];
  }

  const response = await client.simple.supportedVsCurrencies.get();
  if (!Array.isArray(response) || !response.every((item) => typeof item === "string")) {
    throw new Error("CoinGecko Pro supported_vs_currencies response was not a string array");
  }

  const codes = [...new Set(response.map((c) => normalizeVsCurrency(c)).filter(Boolean))].sort();
  supportedCache = { codes, fetchedAt: now };
  return [...codes];
}

export async function isSupportedVsCurrency(code: string): Promise<boolean> {
  const normalized = normalizeVsCurrency(code);
  if (!normalized) {
    return false;
  }
  const codes = await getSupportedVsCurrencies();
  return codes.includes(normalized);
}

/** Current SOL price in `vsCurrency` via CoinGecko Pro `/simple/price`. */
export async function getSolFiatPrice(
  vsCurrency: string = DEFAULT_FIAT,
): Promise<SolFiatPrice> {
  const vs = normalizeVsCurrency(vsCurrency) || DEFAULT_FIAT;
  const response = await client.simple.price.get({
    ids: "solana",
    vs_currencies: vs,
    include_24hr_change: true,
    include_last_updated_at: true,
  });

  const sol = response.solana as Record<string, unknown> | undefined;
  const price = sol?.[vs];
  if (typeof price !== "number") {
    throw new Error(`CoinGecko Pro response did not include solana.${vs}`);
  }

  const changeRaw = sol?.[changeKey(vs)];
  return {
    currency: vs,
    price,
    change24hPct: typeof changeRaw === "number" ? changeRaw : null,
    lastUpdatedAt: typeof sol?.last_updated_at === "number" ? sol.last_updated_at : null,
  };
}

/** Current SOL/USD (convenience wrapper). */
export async function getSolUsdPrice(): Promise<SolUsdPrice> {
  const quote = await getSolFiatPrice(DEFAULT_FIAT);
  return { ...quote, usd: quote.price };
}

/**
 * Format a fiat amount. Uses Intl currency style for ISO-4217 codes;
 * falls back to `amount CODE` for non-ISO vs currencies (e.g. btc).
 */
export function formatFiatAmount(amount: number, currency: string): string {
  const code = normalizeVsCurrency(currency) || DEFAULT_FIAT;
  const abs = Math.abs(amount);
  let fractionDigits = 2;
  if (abs > 0 && abs < 0.0001) {
    fractionDigits = 6;
  } else if (abs > 0 && abs < 0.01) {
    fractionDigits = 4;
  }

  const upper = code.toUpperCase();
  try {
    return amount.toLocaleString("en-US", {
      style: "currency",
      currency: upper,
      minimumFractionDigits: Math.min(2, fractionDigits),
      maximumFractionDigits: fractionDigits,
    });
  } catch {
    const num = amount.toLocaleString("en-US", {
      minimumFractionDigits: Math.min(2, fractionDigits),
      maximumFractionDigits: fractionDigits,
    });
    return `${num} ${upper}`;
  }
}

/**
 * Format a current SOL quote for Telegram. Includes CoinGecko attribution
 * with a hyperlink — send with `parse_mode: "HTML"`.
 */
export function formatSolFiatLine(price: SolFiatPrice): string {
  const formatted = escapeHtml(formatFiatAmount(price.price, price.currency));
  const pair = escapeHtml(`SOL/${price.currency.toUpperCase()}`);

  let line = `${pair}: ${formatted}`;
  if (price.change24hPct !== null) {
    const sign = price.change24hPct >= 0 ? "+" : "";
    line += escapeHtml(` (${sign}${price.change24hPct.toFixed(2)}% 24h)`);
  }
  line += `\n${formatCoinGeckoAttributionHtml()}`;
  return line;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function formatSolUsdLine(price: SolFiatPrice): string {
  return formatSolFiatLine({ ...price, currency: DEFAULT_FIAT });
}

/** Format a Calendar date as `YYYY-MM-DD` (UTC). */
export function toIsoDateUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Historical SOL price on a calendar day via CoinGecko Pro `/coins/solana/history`.
 * `dateIso` must be `YYYY-MM-DD` (UTC).
 */
export async function getSolFiatPriceOnDate(
  dateIso: string,
  vsCurrency: string = DEFAULT_FIAT,
): Promise<number> {
  const vs = normalizeVsCurrency(vsCurrency) || DEFAULT_FIAT;
  const response = await client.coins.history.get("solana", {
    date: dateIso,
    localization: false,
  });
  const price = response.market_data?.current_price?.[vs];
  if (typeof price !== "number") {
    throw new Error(
      `CoinGecko Pro history for ${dateIso} did not include solana ${vs.toUpperCase()}`,
    );
  }
  return price;
}

/** Historical SOL/USD on a calendar day (convenience wrapper). */
export async function getSolUsdPriceOnDate(dateIso: string): Promise<number> {
  return getSolFiatPriceOnDate(dateIso, DEFAULT_FIAT);
}

/**
 * Map each `YYYY-MM-DD` to a SOL close in `vsCurrency` using CoinGecko Pro
 * `/coins/solana/market_chart/range` (daily), falling back to `/history` per miss.
 */
export async function getSolFiatPricesOnDates(
  dateIsos: string[],
  vsCurrency: string = DEFAULT_FIAT,
): Promise<Map<string, number>> {
  const vs = normalizeVsCurrency(vsCurrency) || DEFAULT_FIAT;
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
      vs_currency: vs,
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
    result.set(date, await getSolFiatPriceOnDate(date, vs));
  }

  return result;
}

/** Historical SOL/USD closes (convenience wrapper). */
export async function getSolUsdPricesOnDates(dateIsos: string[]): Promise<Map<string, number>> {
  return getSolFiatPricesOnDates(dateIsos, DEFAULT_FIAT);
}
