import assert from "node:assert/strict";
import { formatVortexAttribution } from "../src/attribution.js";
import {
  formatStakeValidatorLabel,
  formatStakesReport,
  formatStakesReportWithOptions,
  type StakeAccountSummary,
  type WalletStakeSummary,
} from "../src/stakes.js";
import { matchVotesInDirectory } from "../src/validators.js";

const JITO_VOTE = "JitoVotePubkey111111111111111111111111111111";
const OTHER_VOTE = "OtherVotePubkey222222222222222222222222222222";

const directory = new Map<string, string | null>([
  [JITO_VOTE, "Jito"],
  [OTHER_VOTE, "Example Validator"],
  ["UnnamedVote33333333333333333333333333333333", null],
]);

// Name substring
const byName = matchVotesInDirectory(directory, "jito");
assert.equal(byName.size, 1);
assert.ok(byName.has(JITO_VOTE));

// Vote-address substring inside directory
const byAddress = matchVotesInDirectory(directory, "othervote");
assert.ok(byAddress.has(OTHER_VOTE));

// Empty / whitespace query
assert.equal(matchVotesInDirectory(directory, "   ").size, 0);

function account(
  pubkey: string,
  voter: string,
  lamports: number,
): StakeAccountSummary {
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
    account("StakeJito11111111111111111111111111111111111", JITO_VOTE, 2_000_000_000),
    account("StakeOther111111111111111111111111111111111", OTHER_VOTE, 1_000_000_000),
  ],
  totalLamports: 3_000_000_000,
  totalSol: 3,
  counts: { active: 2, activating: 0, deactivating: 0, inactive: 0 },
  balancesSol: { active: 3, activating: 0, deactivating: 0, inactive: 0 },
};

const names = new Map<string, string | null>([
  [JITO_VOTE, "Jito"],
  [OTHER_VOTE, "Example Validator"],
]);

assert.equal(
  formatStakeValidatorLabel(JITO_VOTE, names),
  `Jito (${JITO_VOTE.slice(0, 4)}…${JITO_VOTE.slice(-4)})`,
);
assert.equal(
  formatStakeValidatorLabel(OTHER_VOTE, undefined),
  `${OTHER_VOTE.slice(0, 4)}…${OTHER_VOTE.slice(-4)}`,
);

// Name match via Vortex vote set (account vote does not contain "jito")
const named = formatStakesReportWithOptions(
  [summary],
  {
    validatorQuery: "Jito",
    validatorMatchedVotes: new Set([JITO_VOTE]),
    validatorMatchUsedVortex: true,
  },
  names,
);
assert.match(named, /Matching accounts: 1/);
assert.match(named, /validator name\/address contains "Jito"/);
assert.match(named, /validator Jito \(/);
assert.ok(named.includes(formatVortexAttribution()));
assert.doesNotMatch(named, /StakeOther/);

// Fallback: vote-address substring on the stake account without Vortex hits
const fallback = formatStakesReportWithOptions([summary], {
  validatorQuery: "othervote",
  validatorMatchedVotes: new Set(),
  validatorMatchUsedVortex: false,
});
assert.match(fallback, /Matching accounts: 1/);
assert.match(fallback, /validator vote address contains "othervote"/);
assert.ok(!fallback.includes(formatVortexAttribution()));
assert.doesNotMatch(fallback, /StakeJito/);

// Default /stakes report lists account rows with Vortex names
const defaultReport = formatStakesReport([summary], names);
assert.match(defaultReport, /validator Jito \(/);
assert.match(defaultReport, /validator Example Validator \(/);
assert.ok(defaultReport.includes(formatVortexAttribution()));

console.log("validator query + stakes display-name checks passed");
