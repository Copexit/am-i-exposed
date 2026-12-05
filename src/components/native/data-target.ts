import { detectInputType } from "@/lib/analysis/detect-input";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";

export interface DataTarget {
  kind: "txid" | "address";
  value: string;
}

/** Longest candidate worth testing: a 62-char bech32m address or a 64-char txid, plus whitespace. */
const MAX = 100;

/**
 * The txid or address a right-click landed on: the element's text, or its
 * `title` / `data-copy` (truncated ids usually carry the full value there),
 * walking up a few ancestors. null when the click was on anything else.
 */
export function dataTargetAt(el: Element | null, network: BitcoinNetwork): DataTarget | null {
  for (let node = el, depth = 0; node && depth < 4; node = node.parentElement, depth++) {
    const candidates = [node.getAttribute("data-copy"), node.getAttribute("title"), node.textContent];
    for (const raw of candidates) {
      const text = raw?.trim();
      if (!text || text.length > MAX || /\s/.test(text)) continue;
      const type = detectInputType(text, network);
      if (type === "txid" || type === "address") return { kind: type, value: text };
    }
  }
  return null;
}

/** External URLs that carry a txid or address: opening them tells that site what is being looked at. */
export function urlRevealsData(url: string): boolean {
  try {
    const u = new URL(url);
    const raw = u.pathname + u.search + u.hash;
    let s = raw;
    try {
      s = decodeURIComponent(raw);
    } catch {
      // malformed escapes: test the raw text rather than skipping the prompt
    }
    return /\b[0-9a-f]{64}\b/i.test(s) || /\b(bc1|tb1|bcrt1)[02-9ac-hj-np-z]{8,87}\b/i.test(s) || /\b[13mn2][a-km-zA-HJ-NP-Z1-9]{25,34}\b/.test(s);
  } catch {
    return false;
  }
}
