/**
 * User-facing data-source attribution for Telegram (HTML) and docs.
 * CoinGecko: https://brand.coingecko.com/resources/attribution-guide
 */

export const COINGECKO_ATTRIBUTION_URL = "https://www.coingecko.com/";
export const COINGECKO_ATTRIBUTION_TEXT = "Price data by CoinGecko";
export const VORTEX_ATTRIBUTION_TEXT = "Rewards data by Vortex";

/** Telegram HTML hyperlink for CoinGecko price attribution. */
export function formatCoinGeckoAttributionHtml(): string {
  return `<a href="${COINGECKO_ATTRIBUTION_URL}">${COINGECKO_ATTRIBUTION_TEXT}</a>`;
}

/** Plain Vortex rewards attribution (no official brand URL required). */
export function formatVortexAttribution(): string {
  return VORTEX_ATTRIBUTION_TEXT;
}

/**
 * Footer used wherever both CoinGecko prices and Vortex rewards appear.
 * Send with Telegram `parse_mode: "HTML"`.
 */
export function formatPriceAndRewardsAttributionHtml(): string {
  return `${formatCoinGeckoAttributionHtml()} · ${formatVortexAttribution()}`;
}
