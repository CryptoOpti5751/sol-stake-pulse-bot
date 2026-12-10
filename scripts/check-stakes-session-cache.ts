/**
 * Ensures /stakes sessions persist discovery results and filter taps read cache.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { WalletStakeSummary } from "../src/stakes.js";

const summary: WalletStakeSummary = {
  wallet: "11111111111111111111111111111111",
  accounts: [
    {
      pubkey: "Stake1111111111111111111111111111111111111",
      lamports: 2_000_000_000,
      sol: 2,
      state: "active",
      voter: "Vote111111111111111111111111111111111111111",
      staker: null,
      withdrawer: null,
      activationEpoch: 1,
      deactivationEpoch: null,
    },
  ],
  totalLamports: 2_000_000_000,
  totalSol: 2,
  counts: { active: 1, activating: 0, deactivating: 0, inactive: 0 },
  balancesSol: { active: 2, activating: 0, deactivating: 0, inactive: 0 },
};

const names = new Map<string, string | null>([
  ["Vote111111111111111111111111111111111111111", "Example"],
]);

async function run(): Promise<void> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "stakes-session-cache-"));
  process.env.WALLET_DATA_DIR = dir;

  try {
    // Import after env so DATA_DIR / CACHE_DIR bind to the temp directory.
    const sessionMod = await import("../src/stakes-session.js");
    const session = await sessionMod.createStakesSession({
      userId: 42,
      wallets: [summary.wallet],
      options: { states: ["active"] },
      summaries: [summary],
      names,
    });

    assert.ok(session.summariesPath, "session should record summariesPath");
    const cached = await sessionMod.readStakesSessionCache(session);
    assert.ok(cached, "cache file should be readable");
    assert.equal(cached.summaries.length, 1);
    assert.equal(cached.summaries[0]?.totalSol, 2);
    assert.equal(cached.names["Vote111111111111111111111111111111111111111"], "Example");

    const reloaded = await sessionMod.getStakesSession(session.id);
    assert.ok(reloaded);
    assert.equal(reloaded.summariesPath, session.summariesPath);
    const again = await sessionMod.readStakesSessionCache(reloaded);
    assert.ok(again);
    assert.equal(
      sessionMod.namesRecordToMap(again.names).get(
        "Vote111111111111111111111111111111111111111",
      ),
      "Example",
    );

    // Legacy session without cache: writeStakesSessionCache backfills.
    const legacy = await sessionMod.createStakesSession({
      userId: 42,
      wallets: [summary.wallet],
      options: null,
    });
    assert.equal(legacy.summariesPath, undefined);
    assert.equal(await sessionMod.readStakesSessionCache(legacy), null);
    const pathWritten = await sessionMod.writeStakesSessionCache(legacy.id, [summary], names);
    assert.ok(pathWritten.includes(legacy.id));
    const after = await sessionMod.getStakesSession(legacy.id);
    assert.ok(after?.summariesPath);
    assert.ok(await sessionMod.readStakesSessionCache(after!));

    console.log("stakes-session-cache checks passed");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
