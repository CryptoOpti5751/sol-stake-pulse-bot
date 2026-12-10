/**
 * Vortex validator directory helpers (display names by vote account).
 * Free public API. Rewards surfaces that use Vortex credit it as
 * "Rewards data by Vortex" (see `attribution.ts`).
 *
 * `/stakes validator:` name matching reuses this directory
 * (see `docs/validator-name-filter-plan.md`).
 */

const VORTEX_BASE = "https://api.vx.tools";
const VORTEX_TIMEOUT_MS = 20_000;
/** Match Vortex directory refresh cadence (~60s) with a bit of slack. */
const CACHE_TTL_MS = 5 * 60 * 1000;

type ValidatorDirectoryCache = {
  fetchedAt: number;
  /** voteAddress → curated/published name (null when unnamed). */
  byVote: Map<string, string | null>;
};

let directoryCache: ValidatorDirectoryCache | null = null;
let directoryInFlight: Promise<Map<string, string | null>> | null = null;

function shortAddress(address: string): string {
  if (address.length <= 12) {
    return address;
  }
  return `${address.slice(0, 4)}…${address.slice(-4)}`;
}

async function fetchValidatorDirectory(): Promise<Map<string, string | null>> {
  const url = `${VORTEX_BASE}/validators`;
  let res: Response;
  try {
    res = await fetch(url, {
      method: "GET",
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(VORTEX_TIMEOUT_MS),
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Could not reach Vortex validators API: ${detail}`);
  }

  if (!res.ok) {
    throw new Error(`Vortex validators API failed (HTTP ${res.status})`);
  }

  const parsed = (await res.json()) as {
    validators?: Array<{ voteAddress?: unknown; name?: unknown }>;
  };
  const byVote = new Map<string, string | null>();
  for (const row of parsed.validators ?? []) {
    if (typeof row.voteAddress !== "string" || !row.voteAddress) {
      continue;
    }
    const name =
      typeof row.name === "string" && row.name.trim() !== "" ? row.name.trim() : null;
    byVote.set(row.voteAddress, name);
  }
  return byVote;
}

async function getValidatorDirectory(): Promise<Map<string, string | null>> {
  if (directoryCache && Date.now() - directoryCache.fetchedAt < CACHE_TTL_MS) {
    return directoryCache.byVote;
  }
  if (directoryInFlight) {
    return directoryInFlight;
  }

  directoryInFlight = fetchValidatorDirectory()
    .then((byVote) => {
      directoryCache = { fetchedAt: Date.now(), byVote };
      return byVote;
    })
    .finally(() => {
      directoryInFlight = null;
    });

  return directoryInFlight;
}

/**
 * Resolve display names for vote accounts via Vortex `/validators`.
 * Missing / unnamed votes map to `null`. Failures return an empty map (callers
 * fall back to short vote addresses).
 */
export async function lookupValidatorNames(
  voteKeys: readonly string[],
): Promise<Map<string, string | null>> {
  const unique = [...new Set(voteKeys.map((key) => key.trim()).filter(Boolean))];
  const out = new Map<string, string | null>();
  if (unique.length === 0) {
    return out;
  }

  try {
    const directory = await getValidatorDirectory();
    for (const vote of unique) {
      out.set(vote, directory.has(vote) ? (directory.get(vote) ?? null) : null);
    }
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.warn(`Validator name lookup failed; using vote addresses only: ${detail}`);
  }
  return out;
}

export type ValidatorQueryMatch = {
  /** Vote addresses whose pubkey or Vortex name contains the query. */
  votes: Set<string>;
  /** True when the Vortex directory loaded successfully for this lookup. */
  directoryOk: boolean;
};

/**
 * Pure matcher for tests and shared filter logic: case-insensitive substring on
 * vote pubkey and/or curated Vortex display name.
 */
export function matchVotesInDirectory(
  directory: ReadonlyMap<string, string | null>,
  query: string,
): Set<string> {
  const normalized = query.trim().toLowerCase();
  const out = new Set<string>();
  if (!normalized) {
    return out;
  }

  for (const [vote, name] of directory) {
    if (vote.toLowerCase().includes(normalized)) {
      out.add(vote);
      continue;
    }
    if (name && name.toLowerCase().includes(normalized)) {
      out.add(vote);
    }
  }
  return out;
}

/**
 * Resolve `/stakes validator:<text>` against the cached Vortex directory.
 * On failure returns an empty vote set with `directoryOk: false` so callers can
 * fall back to vote-address substring matching on stake accounts alone.
 */
export async function resolveValidatorQuery(query: string): Promise<ValidatorQueryMatch> {
  const trimmed = query.trim();
  if (!trimmed) {
    return { votes: new Set(), directoryOk: false };
  }

  try {
    const directory = await getValidatorDirectory();
    return {
      votes: matchVotesInDirectory(directory, trimmed),
      directoryOk: true,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.warn(
      `Validator query resolve failed; falling back to vote-address filter only: ${detail}`,
    );
    return { votes: new Set(), directoryOk: false };
  }
}

/** Format a Telegram validator line from vote pubkey + optional Vortex name. */
export function formatValidatorLine(
  voter: string | null,
  validatorName: string | null,
): string {
  if (!voter) {
    return "Validator: unknown";
  }
  const short = shortAddress(voter);
  if (validatorName) {
    return `Validator: ${validatorName} (${short})`;
  }
  return `Validator: ${short}`;
}
