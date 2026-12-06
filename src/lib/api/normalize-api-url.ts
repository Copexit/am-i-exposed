// Inlined per module, not imported: Turbopack folds the env check here, so web builds drop native branches
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

/**
 * Validate and normalize a user-entered custom mempool API URL.
 *
 * Trims whitespace and trailing slashes (requests are built as
 * `${url}/blocks/tip/height`), then requires an absolute http(s) URL with a
 * host. Returns the normalized string, or null when the input is not usable.
 * Relative paths, bare hostnames and other schemes (data:, javascript:) are
 * rejected so they can never be fetched against the page origin.
 */
export function normalizeApiUrl(input: string): string | null {
  const trimmed = input.trim().replace(/\/+$/, "");
  // Require an explicit scheme: new URL("http:host") would otherwise parse
  if (!/^https?:\/\/[^/]/i.test(trimmed)) return null;
  try {
    const { hostname } = new URL(trimmed);
    return hostname ? trimmed : null;
  } catch {
    return null;
  }
}

/** A stored backend URL: mempool API, or in the native apps also an Electrum server (ssl:// / tcp://). */
export function normalizeBackendUrl(input: string): string | null {
  return normalizeApiUrl(input) ?? (IS_NATIVE ? normalizeElectrumUrl(input) : null);
}

export function isElectrumUrl(url: string): boolean {
  return /^(ssl|tcp):\/\//i.test(url);
}

/** Electrum server: `ssl://host:port` / `tcp://host:port` (port required), lowercased, or null. */
export function normalizeElectrumUrl(input: string): string | null {
  const m = /^(ssl|tcp):\/\/([a-z0-9.-]+|\[[0-9a-f:]+\]):(\d{1,5})\/?$/i.exec(input.trim());
  const [, scheme, host, port] = m ?? [];
  if (!scheme || !host || !port || +port < 1 || +port > 65535) return null;
  return `${scheme.toLowerCase()}://${host.toLowerCase()}:${+port}`;
}
