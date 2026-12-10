import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatCoinGeckoAttributionHtml, COINGECKO_ATTRIBUTION_TEXT } from "../src/attribution.js";
import { clearUserCurrency, getUserCurrency, setUserCurrency } from "../src/currency.js";
import { clearNotifyState, getNotifyState, setNotifyEnabled } from "../src/notifications.js";
import { isPrivateTelegramChat } from "../src/privacy.js";
import { addWallet, clearWallets, listWallets } from "../src/wallets.js";

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "sol-stake-forget-"));
process.env.WALLET_DATA_DIR = tmpRoot;

const USER = 424242;
const ADDR = "11111111111111111111111111111111";

assert.equal(COINGECKO_ATTRIBUTION_TEXT, "Data by CoinGecko API");
assert.match(formatCoinGeckoAttributionHtml(), /Data by CoinGecko API/);
assert.equal(isPrivateTelegramChat("private"), true);
assert.equal(isPrivateTelegramChat("group"), false);

const added = await addWallet(USER, ADDR);
assert.equal(added, "added");
assert.equal((await listWallets(USER)).length, 1);
assert.equal(await clearWallets(USER), 1);
assert.deepEqual(await listWallets(USER), []);
assert.equal(await clearWallets(USER), 0);

await setUserCurrency(USER, "eur");
assert.equal(await getUserCurrency(USER), "eur");
assert.equal(await clearUserCurrency(USER), true);
assert.equal(await getUserCurrency(USER), "usd");
assert.equal(await clearUserCurrency(USER), false);

await setNotifyEnabled(USER, true);
assert.equal((await getNotifyState(USER)).enabled, true);
assert.equal(await clearNotifyState(USER), true);
assert.equal((await getNotifyState(USER)).enabled, false);
assert.equal(await clearNotifyState(USER), false);

await fs.rm(tmpRoot, { recursive: true, force: true });
console.log("forget + attribution checks passed");
