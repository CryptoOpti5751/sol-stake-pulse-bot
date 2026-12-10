import assert from "node:assert/strict";
import {
  defaultNotifyAlertPrefs,
  isQuietHoursActive,
  shouldDeliverNotifyEvent,
  type UserNotifyState,
} from "../src/notifications.js";
import {
  applyStakesReportOptions,
  formatStakeValidatorLabel,
  type StakeAccountSummary,
  type WalletStakeSummary,
} from "../src/stakes.js";
import {
  fuzzyTextMatch,
  levenshteinDistance,
  matchVotesInDirectory,
} from "../src/validators.js";

assert.equal(levenshteinDistance("jito", "jito"), 0);
assert.equal(levenshteinDistance("jito", "jto"), 1);
assert.ok(fuzzyTextMatch("Jito", "jito"));
assert.ok(fuzzyTextMatch("Jito", "jto")); // 1-edit typo
assert.ok(!fuzzyTextMatch("Jito", "zz"));

const JITO = "JitoVote111111111111111111111111111111111111";
const OTHER = "OtherVote2222222222222222222222222222222222";
const directory = new Map<string, string | null>([
  [JITO, "Jito"],
  [OTHER, "Example Validator"],
]);
assert.ok(matchVotesInDirectory(directory, "jto").has(JITO));

function account(pubkey: string, voter: string, lamports: number): StakeAccountSummary {
  return {
    pubkey,
    lamports,
    sol: lamports / 1_000_000_000,
    state: "active",
    voter,
    staker: null,
    withdrawer: null,
    activationEpoch: 1,
    deactivationEpoch: null,
  };
}

const summary: WalletStakeSummary = {
  wallet: "Wallet111111111111111111111111111111111111111",
  accounts: [
    account("StakeA1111111111111111111111111111111111111", JITO, 3_000_000_000),
    account("StakeB1111111111111111111111111111111111111", OTHER, 1_000_000_000),
  ],
  totalLamports: 4_000_000_000,
  totalSol: 4,
  counts: { active: 2, activating: 0, deactivating: 0, inactive: 0 },
  balancesSol: { active: 4, activating: 0, deactivating: 0, inactive: 0 },
};

const names = new Map<string, string | null>([
  [JITO, "Jito"],
  [OTHER, "Example Validator"],
]);

const sorted = applyStakesReportOptions(summary, { sort: "validator_asc" }, names);
assert.equal(sorted.accounts[0]?.voter, OTHER); // Example before Jito
assert.equal(sorted.accounts[1]?.voter, JITO);
assert.match(formatStakeValidatorLabel(JITO, names), /^Jito \(/);

const baseState: UserNotifyState = {
  enabled: true,
  primed: true,
  lastPollAt: null,
  lastError: null,
  lastRewardEpoch: null,
  stakes: {},
  quietStartHour: 22,
  quietEndHour: 7,
  alerts: defaultNotifyAlertPrefs(),
};

const quietNow = new Date(Date.UTC(2026, 0, 1, 23, 0, 0));
const dayNow = new Date(Date.UTC(2026, 0, 1, 12, 0, 0));
assert.equal(isQuietHoursActive(baseState, quietNow), true);
assert.equal(isQuietHoursActive(baseState, dayNow), false);
assert.equal(shouldDeliverNotifyEvent(baseState, "reward", quietNow), false);
assert.equal(shouldDeliverNotifyEvent(baseState, "reward", dayNow), true);

const rewardsOff: UserNotifyState = {
  ...baseState,
  quietStartHour: null,
  quietEndHour: null,
  alerts: { ...defaultNotifyAlertPrefs(), reward: false },
};
assert.equal(shouldDeliverNotifyEvent(rewardsOff, "reward", dayNow), false);
assert.equal(shouldDeliverNotifyEvent(rewardsOff, "activated", dayNow), true);

console.log("open-features checks passed");
