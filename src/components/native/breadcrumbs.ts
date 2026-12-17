import { truncateId } from "@/lib/constants";

export interface Crumb {
  /** i18n key and its English default */
  key: string;
  label: string;
  /** Extra text after the label (a shortened id), not translated */
  detail?: string;
  /** Where clicking it goes; absent on the last crumb */
  href?: string;
}

const SECTION: Record<string, [string, string, string]> = {
  "": ["native.nav.scan", "Scan", "/"],
  wallets: ["connect.menu.label", "Wallets", "/wallets/"],
  graph: ["common.graphExplorer", "Graph", "/graph/"],
  observatory: ["common.observatory", "Observatory", "/observatory/"],
  guide: ["native.nav.learn", "Learn", "/guide/"],
  faq: ["native.nav.learn", "Learn", "/guide/"],
  glossary: ["native.nav.learn", "Learn", "/guide/"],
  "setup-guide": ["native.nav.learn", "Learn", "/guide/"],
};

const PAGE: Record<string, [string, string]> = {
  faq: ["native.menu.faq", "FAQ"],
  glossary: ["native.menu.glossary", "Glossary"],
  "setup-guide": ["native.crumb.setup", "Connect a node"],
  labeling: ["native.crumb.labeling", "Labeling"],
  spending: ["native.crumb.spending", "Spending"],
  whirlpool: ["native.crumb.whirlpool", "Whirlpool"],
  wabisabi: ["native.crumb.wabisabi", "WabiSabi"],
  payjoin: ["native.crumb.payjoin", "Payjoin"],
  p2p: ["native.crumb.p2p", "P2P markets"],
};

/**
 * Where the user is, as a path of places (not a history): section, sub-page,
 * then what is open in it. Back/Forward stay on the keyboard and the Go menu.
 */
export function crumbsFor(pathname: string, hash: string): Crumb[] {
  const segs = pathname.split("/").filter(Boolean);
  const [sKey, sLabel, sHref] = SECTION[segs[0] ?? ""] ?? SECTION[""]!;
  const out: Crumb[] = [{ key: sKey, label: sLabel, href: sHref }];
  // A /faq/ or /glossary/ page sits under Learn even though its URL is top level
  const sub = segs[0] === "guide" || segs[0] === "observatory" ? segs[1] : segs[0] !== "graph" ? segs[0] : undefined;
  if (sub && PAGE[sub]) out.push({ key: PAGE[sub][0], label: PAGE[sub][1], href: `/${segs.join("/")}/` });

  const p = new URLSearchParams(hash.replace(/^#/, ""));
  const tx = p.get("tx") ?? p.get("txid");
  const addr = p.get("addr") ?? p.get("check");
  if (tx) out.push({ key: "native.crumb.tx", label: "Transaction", detail: truncateId(tx) });
  else if (addr) out.push({ key: "native.crumb.address", label: "Address", detail: truncateId(addr) });
  else if (p.get("xpub")) out.push({ key: "native.crumb.wallet", label: "Wallet" }); // never the key itself
  else if (p.get("psbt")) out.push({ key: "native.crumb.psbt", label: "PSBT" });

  const last = out[out.length - 1]!;
  delete last.href;
  return out;
}
