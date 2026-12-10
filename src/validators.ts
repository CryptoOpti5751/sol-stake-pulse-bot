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

/** Lowercase alphanumeric-only form for fuzzy / typo-tolerant compares. */
export function normalizeSearchText(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** Classic Levenshtein edit distance (insert / delete / substitute). */
export function levenshteinDistance(a: string, b: string): number {
  if (a === b) {
    return 0;
  }
  if (a.length === 0) {
    return b.length;
  }
  if (b.length === 0) {
    return a.length;
  }
  const rows = a.length + 1;
  const cols = b.length + 1;
  const prev = new Array<number>(cols);
  const curr = new Array<number>(cols);
  for (let j = 0; j < cols; j += 1) {
    prev[j] = j;
  }
  for (let i = 1; i < rows; i += 1) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j < cols; j += 1) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(curr[j - 1]! + 1, prev[j]! + 1, prev[j - 1]! + cost);
    }
    for (let j = 0; j < cols; j += 1) {
      prev[j] = curr[j]!;
    }
  }
  return prev[b.length]!;
}

function fuzzyMaxEdits(needleLen: number): number {
  if (needleLen <= 2) {
    return 0;
  }
  if (needleLen <= 5) {
    return 1;
  }
  return 2;
}

/**
 * Typo-tolerant match: normalized substring, or small edit distance against the
 * full haystack / same-length windows (for longer validator names).
 */
export function fuzzyTextMatch(haystack: string, needle: string): boolean {
  const h = normalizeSearchText(haystack);
  const n = normalizeSearchText(needle);
  if (!n) {
    return false;
  }
  if (h.includes(n)) {
    return true;
  }
  const maxEdits = fuzzyMaxEdits(n.length);
  if (maxEdits === 0) {
    return false;
  }
  if (levenshteinDistance(h, n) <= maxEdits) {
    return true;
  }
  if (h.length <= n.length) {
    return false;
  }
  for (let len = Math.max(1, n.length - maxEdits); len <= n.length + maxEdits; len += 1) {
    if (len > h.length) {
      continue;
    }
    for (let i = 0; i + len <= h.length; i += 1) {
      if (levenshteinDistance(h.slice(i, i + len), n) <= maxEdits) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Pure matcher for tests and shared filter logic: case-insensitive substring on
 * vote pubkey, plus substring / fuzzy match on curated Vortex display names.
 */
export function matchVotesInDirectory(
  directory: ReadonlyMap<string, string | null>,
  query: string,
): Set<string> {
  const trimmed = query.trim();
  const normalized = trimmed.toLowerCase();
  const out = new Set<string>();
  if (!normalized) {
    return out;
  }

  for (const [vote, name] of directory) {
    if (vote.toLowerCase().includes(normalized)) {
      out.add(vote);
      continue;
    }
    if (name && fuzzyTextMatch(name, trimmed)) {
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
