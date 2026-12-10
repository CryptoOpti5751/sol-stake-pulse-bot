# Plan: `/stakes` validator name matching

Status: **planned** (not implemented yet). Today `validator:<text>` / `val:<text>` only substring-matches the stake account’s **vote pubkey**.

## Goal

Let users filter with friendly names the way they expect, e.g. `validator:Jito`, while keeping vote-address fragments working.

## Approach

1. **Reuse Vortex directory** in `src/validators.ts` (already cached ~5 minutes via `/validators`).
2. Add something like `resolveValidatorQuery(query)` that returns matching vote addresses when:
   - the vote pubkey contains `query` (case-insensitive), **or**
   - a curated Vortex `name` contains `query` (case-insensitive).
3. In `/stakes` filtering (`applyStakesReportOptions` / bot path), keep an account when its `voter` is in that set **or** still matches the raw vote-address substring (so behavior stays useful if the directory is empty).
4. **Failure mode:** if Vortex is unreachable, log a warning and fall back to today’s vote-address-only match (same pattern as `lookupValidatorNames`).
5. **Attribution:** when name resolution is used on the stakes report, credit Vortex consistently with rewards/notify surfaces.
6. **Docs / help:** update `STAKE_OPTION_USAGE`, README examples, and Telegram command description once names work; restore `validator:Jito` as a first-class example.
7. **Optional follow-on:** show Vortex display names on `/stakes` account rows (not required for filter correctness).

## Non-goals (first pass)

- Fuzzy / typo-tolerant search
- Ranking multiple name hits beyond “any substring match”
- Changing `sort:validator` to sort by display name (can follow once names appear in the report)

## Verification

- Unit-style checks with a fixture vote→name map (`Jito` → known vote; address fragment still matches).
- Manual: `/stakes validator:Jito` on a wallet delegated to that operator; `/stakes validator:<vote-prefix>` still works offline/fallback.
