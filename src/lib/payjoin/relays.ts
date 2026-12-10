/**
 * OHTTP relays for Payjoin (spec section 2): random per session from the built-in list,
 * never the directory itself (the relay must not see who the directory is talking to),
 * or the user's own relay from the "Payjoin relay" setting.
 */

/**
 * Built-in OHTTP relays: exactly the mailrooms listed on payjoin.org/mailroom. Keep this
 * list equal to that page: a wallet that ships a different subset can be told apart.
 */
export const RELAYS = ["https://pj.bobspacebkk.com", "https://pj.pow.plan-b.foundation", "https://payjoin.lab.vinteum.org"] as const;

/** Test builds (NEXT_PUBLIC_PAYJOIN_TEST=1, e2e against the local stack) use only the local relay. */
const builtInRelays = (): readonly string[] => (process.env.NEXT_PUBLIC_PAYJOIN_TEST === "1" ? ["http://localhost:3502"] : RELAYS);

/** localStorage key of the "Payjoin relay" setting (a URL, or absent). */
export const RELAY_SETTING_KEY = "ami-payjoin-relay";

const originOf = (url: string) => { try { return new URL(url).origin; } catch { return url; } };

/**
 * Who runs a server, approximately: the last two DNS labels (pj.example.org and
 * ohttp.example.org count as one operator). An IP address or localhost stands for
 * itself with its port, so the local test stack's relay and directory stay apart.
 * ponytail: two labels, not the public suffix list; a.co.uk and b.co.uk count as one operator (safe side).
 */
export function operatorOf(url: string): string {
  let u: URL;
  try { u = new URL(url.trim()); } catch { return url; }
  const h = u.hostname;
  if (h === "localhost" || /^[\d.]+$/.test(h) || h.startsWith("[")) return u.host;
  return h.split(".").slice(-2).join(".");
}

/** https only; http://localhost (and 127.0.0.1) only in test builds. */
export function isRelayUrl(s: string): boolean {
  let u: URL;
  try { u = new URL(s.trim()); } catch { return false; }
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && process.env.NEXT_PUBLIC_PAYJOIN_TEST === "1" && (u.hostname === "localhost" || u.hostname === "127.0.0.1");
}

/** The custom relay from settings, when set and valid. */
export function customRelay(): string | null {
  try {
    const v = localStorage.getItem(RELAY_SETTING_KEY)?.trim();
    return v && isRelayUrl(v) ? v : null;
  } catch {
    return null;
  }
}

/** Origin of the `pj` endpoint of a BIP21 URI (keys case-insensitive); "" when there is none. */
export function directoryOrigin(uri: string): string {
  const q = uri.indexOf("?");
  if (q < 0) return "";
  for (const [k, v] of new URLSearchParams(uri.slice(q + 1))) {
    if (k.toLowerCase() === "pj") { try { return new URL(v).origin; } catch { return ""; } }
  }
  return "";
}

/**
 * The relay for a session: never one run by the directory's operator (`operatorOf`), so
 * the relay cannot see who the directory is talking to. `exclude`: relays that failed;
 * when every built-in one did, any but the directory's operator is tried again.
 */
export function pickRelay(directory: string, custom: string | null, exclude: readonly string[] = [], random: () => number = Math.random): string {
  const dir = operatorOf(directory);
  if (custom && isRelayUrl(custom) && operatorOf(custom) !== dir) return custom.trim();
  const allowed = builtInRelays().filter((r) => operatorOf(r) !== dir);
  const fresh = allowed.filter((r) => !exclude.some((e) => originOf(e) === r));
  const from = fresh.length > 0 ? fresh : allowed;
  return from[Math.min(from.length - 1, Math.floor(random() * from.length))]!;
}

/** The runner's next relay after `current` failed: the custom one, or another built-in one. */
export const nextRelayFor = (current: string, uri: string): string => pickRelay(directoryOrigin(uri), customRelay(), [current]);
