# Plan: `/stakes` validator name matching

Status: **implemented**. `validator:<text>` / `val:<text>` matches Vortex display names and vote pubkeys (case-insensitive substring), with vote-address-only fallback when Vortex is unreachable.

## Goal

Let users filter with friendly names the way they expect, e.g. `validator:Jito`, while keeping vote-address fragments working.

## Approach (landed)

1. **Reuse Vortex directory** in `src/validators.ts` (cached ~5 minutes via `/validators`).
2. `matchVotesInDirectory` / `resolveValidatorQuery` return matching vote addresses when:
   - the vote pubkey contains `query` (case-insensitive), **or**
   - a curated Vortex `name` contains `query` (case-insensitive).
3. `/stakes` filtering keeps an account when its `voter` is in that set **or** the raw vote-address substring matches.
4. **Failure mode:** if Vortex is unreachable, log a warning and fall back to vote-address-only match.
5. **Attribution:** filtered stakes reports that used Vortex append `Rewards data by Vortex`.
6. **Docs / help:** `STAKE_OPTION_USAGE`, README, and `/stakes help` use `validator:Jito` again.
7. **Display names on rows:** `/stakes` account rows show `Name (shortVote)` when Vortex knows the validator (default and filtered reports).

## Follow-ups landed later

- Fuzzy / typo-tolerant display-name search (`fuzzyTextMatch`)
- `sort:validator` / `validator_desc` sort by Vortex display name when known
- Ranking beyond “any match” remains out of scope

## Verification

- Unit-style checks with a fixture vote→name map (`Jito` → known vote; address fragment still matches).
- Manual: `/stakes validator:Jito` on a wallet delegated to that operator; `/stakes validator:<vote-prefix>` still works offline/fallback.
