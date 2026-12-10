/**
 * OHTTP key sources for Payjoin receiving (spec section 4). Apps: a relay CONNECT
 * bootstrap (live key), then the repo's raw GitHub copy of the key file, then the
 * bundled file; the website: repo copy, then bundled. The directory is never contacted
 * directly. Every source ends in the same check: the keys must decode in the engine and
 * the first poll must be answered by the directory's gateway (the caller's job).
 */
import bundledJson from "../ohttp-keys.json";
import { customRelay, pickRelay, RELAYS } from "../relays";

/** The built-in directories: the payjoin.org/mailroom hosts (the local stack's in test builds). */
export const DIRECTORIES: readonly string[] = process.env.NEXT_PUBLIC_PAYJOIN_TEST === "1" ? ["http://localhost:3501"] : RELAYS;

/** The repo copy of `ohttp-keys.json` on main: picks up rotated keys faster than app updates. */
export const KEYS_URL = "https://raw.githubusercontent.com/Copexit/am-i-exposed/main/src/lib/payjoin/ohttp-keys.json";

/** localStorage key of the cached repo file: `{ at, text }`. */
export const KEYS_CACHE_KEY = "ami-payjoin-ohttp-keys";
/** The repo file is fetched at most once per 24 h. */
export const KEYS_MAX_AGE_MS = 86_400_000;

const MAX_FILE_CHARS = 16_384;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

export interface KeyFile { version: 1; fetchedAt: string; directories: { url: string; keys: string }[] }

export type KeySourceName = "relay" | "repo" | "bundled";

export interface KeyDeps {
  /** GET a URL as text (plain fetch on the web, `http_fetch` with the proxy or Tor in the apps); null on failure. */
  fetchText(url: string): Promise<string | null>;
  /** The relay bootstrap (`payjoin_ohttp_keys`): base64 key config, or null. */
  viaRelay(relay: string, directory: string): Promise<string | null>;
  /** Relays to try for a directory, in order (`relaysFor` below). */
  relaysFor(directory: string): string[];
  now(): number;
  storage: Pick<Storage, "getItem" | "setItem">;
}

/**
 * A key file, or null. Only version 1 under 16 KiB with a valid date; entries for
 * anything but a built-in directory are dropped, so the file can never add a server.
 */
export function parseKeyFile(text: string): KeyFile | null {
  if (text.length > MAX_FILE_CHARS) return null;
  let v: unknown;
  try { v = JSON.parse(text); } catch { return null; }
  if (typeof v !== "object" || v === null) return null;
  const f = v as { version?: unknown; fetchedAt?: unknown; directories?: unknown };
  if (f.version !== 1 || typeof f.fetchedAt !== "string" || Number.isNaN(Date.parse(f.fetchedAt)) || !Array.isArray(f.directories)) return null;
  const directories = (f.directories as unknown[]).flatMap((d) => {
    const { url, keys } = (d ?? {}) as { url?: unknown; keys?: unknown };
    return typeof url === "string" && typeof keys === "string" && DIRECTORIES.includes(url) && keys.length % 4 === 0 && BASE64.test(keys) ? [{ url, keys }] : [];
  });
  return { version: 1, fetchedAt: f.fetchedAt, directories };
}

export const keyOrder = (native: boolean): KeySourceName[] => (native ? ["relay", "repo", "bundled"] : ["repo", "bundled"]);

/** The relays for a directory's bootstrap: two not run by its operator (only the custom one when set). */
export function relaysFor(directory: string): string[] {
  const first = pickRelay(directory, customRelay());
  const second = pickRelay(directory, customRelay(), [first]);
  return second === first ? [first] : [first, second];
}

const bundled = parseKeyFile(JSON.stringify(bundledJson));
const keyIn = (file: KeyFile | null, directory: string) => file?.directories.find((d) => d.url === directory)?.keys ?? null;

/** The repo file's text: from the cache when younger than 24 h, else fetched (and cached). */
async function repoText(deps: KeyDeps): Promise<string | null> {
  try {
    const c = JSON.parse(deps.storage.getItem(KEYS_CACHE_KEY) ?? "null") as { at?: unknown; text?: unknown } | null;
    if (typeof c?.at === "number" && typeof c.text === "string" && deps.now() - c.at < KEYS_MAX_AGE_MS) return c.text;
  } catch { /* a bad cache entry is refetched */ }
  const text = await deps.fetchText(KEYS_URL).catch(() => null);
  // Only a valid file is cached: a bad one is refetched next time
  if (text !== null && parseKeyFile(text) !== null) {
    try { deps.storage.setItem(KEYS_CACHE_KEY, JSON.stringify({ at: deps.now(), text })); } catch { /* storage full: fetched again next time */ }
  }
  return text;
}

/** One source's keys for a directory (base64 key config), or null so the next source is used. */
export async function keysFor(directory: string, source: KeySourceName, deps: KeyDeps): Promise<string | null> {
  if (!DIRECTORIES.includes(directory)) return null;
  if (source === "bundled") return keyIn(bundled, directory);
  if (source === "relay") {
    // A failure on one relay retries once on the other
    for (const relay of deps.relaysFor(directory)) {
      const keys = await deps.viaRelay(relay, directory).catch(() => null);
      if (keys) return keys;
    }
    return null;
  }
  const text = await repoText(deps);
  const file = text === null ? null : parseKeyFile(text);
  // Never a downgrade: a repo file older than the bundled one (main behind a release) is ignored
  if (!file || (bundled && Date.parse(file.fetchedAt) < Date.parse(bundled.fetchedAt))) return null;
  return keyIn(file, directory);
}
