import { backendClass, endpointHost, isPublicOnion } from "@/lib/api/backend-class";
import type { Setup } from "@/lib/native-backend";

export type ConnectionRow = "hosted-public" | "tor-public" | "hosted-own" | "self-hosted" | "app-public" | "app-tor" | "app-own";

export type ConnectionCtx =
  | { app: true; setup: Setup }
  | { app: false; isUmbrel: boolean; customApiUrl: string | null; onionPage: boolean; tor: "checking" | boolean };

export type ConnectionGrade =
  | { row: "checking"; severity: null }
  | { row: ConnectionRow; severity: "high" | "medium" | "good"; electrum: boolean };

const SEVERITY: Record<ConnectionRow, "high" | "medium" | "good"> = {
  "hosted-public": "high", "app-public": "high",
  "tor-public": "medium", "app-tor": "medium",
  "hosted-own": "good", "self-hosted": "good", "app-own": "good",
};

/** The host as the URL parser reads it: no userinfo, lowercased, no trailing dot. */
function urlHost(url: string): string {
  try { return new URL(url).hostname.toLowerCase().replace(/\.$/, ""); } catch { return ""; }
}

function isMempoolSpace(url: string): boolean {
  const h = urlHost(url);
  return h === "mempool.space" || h.endsWith(".mempool.space");
}

export function connectionGrade(ctx: ConnectionCtx): ConnectionGrade {
  let row: ConnectionRow;
  if (ctx.app) {
    const { server, route } = ctx.setup;
    // readSetup gives any custom URL server "mempool", so mempool.space itself (or its onion) is still public.
    // Any other host stays own: it could be the user's VPS, and the UI names the host.
    const publicHost = server === "public" || (server === "mempool" && (isMempoolSpace(ctx.setup.url) || isPublicOnion(ctx.setup.url)));
    row = !publicHost ? "app-own" : route === "direct" ? "app-public" : "app-tor";
    return { row, severity: SEVERITY[row], electrum: server === "electrum" };
  }
  // Same priority as resolveNetworkConfig: a custom URL beats Umbrel.
  // Any .onion other than mempool.space's counts as own (cannot be enumerated).
  if (ctx.customApiUrl ? backendClass({ isUmbrel: false, customApiUrl: ctx.customApiUrl }) === "self-hosted" : ctx.isUmbrel)
    row = ctx.customApiUrl ? "hosted-own" : "self-hosted";
  else if (ctx.onionPage || ctx.tor === true || (ctx.customApiUrl && isPublicOnion(ctx.customApiUrl))) row = "tor-public";
  else if (ctx.tor === "checking") return { row: "checking", severity: null };
  else row = "hosted-public";
  return { row, severity: SEVERITY[row], electrum: false };
}

/** The server the web build names: an own server's host, mempool.space for the public service (or its onion), null for the node serving this page (Umbrel). */
export function webHost(isUmbrel: boolean, customApiUrl: string | null): string | null {
  if (customApiUrl && !isPublicOnion(customApiUrl)) return endpointHost(customApiUrl);
  return customApiUrl || !isUmbrel ? "mempool.space" : null;
}

/** The app's grade and the server it names: mempool.space for the public service (or its onion), else the saved server's host. */
export function appConnection(setup: Setup): { grade: ConnectionGrade; host: string | null } {
  const grade = connectionGrade({ app: true, setup });
  const publicHost = setup.server === "public" || (grade.row !== "app-own" && isPublicOnion(setup.url));
  return { grade, host: publicHost ? "mempool.space" : endpointHost(setup.url) || null };
}

export interface Cell {
  value: "mempool" | "torHidden" | "yourNode" | "yourNodeOnly" | "yourServer" | "yourServerOnly" | "amiEveryVisit" | "amiOnionEveryVisit" | "installedApp";
  concern: boolean;
}

const c = (value: Cell["value"]): Cell => ({ value, concern: value === "mempool" || value === "amiEveryVisit" || value === "amiOnionEveryVisit" });

/** Who-sees-what rows: your IP, your addresses linked as one wallet, where the app code comes from. */
export const WHO_SEES: Record<ConnectionRow, readonly [Cell, Cell, Cell]> = {
  "hosted-public": [c("mempool"), c("mempool"), c("amiEveryVisit")],
  "tor-public": [c("torHidden"), c("mempool"), c("amiOnionEveryVisit")],
  "hosted-own": [c("yourNode"), c("yourNodeOnly"), c("amiEveryVisit")],
  "self-hosted": [c("yourNode"), c("yourNodeOnly"), c("yourNode")],
  "app-public": [c("mempool"), c("mempool"), c("installedApp")],
  "app-tor": [c("torHidden"), c("mempool"), c("installedApp")],
  "app-own": [c("yourServer"), c("yourServerOnly"), c("installedApp")],
};
