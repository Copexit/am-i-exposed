import { backendClass, endpointHost } from "@/lib/api/backend-class";
import { NETWORK_CONFIG } from "@/lib/bitcoin/networks";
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

function isMempoolOnion(url: string): boolean {
  const host = endpointHost(url);
  return Object.values(NETWORK_CONFIG).some((c) => c.mempoolOnionUrl && endpointHost(c.mempoolOnionUrl) === host);
}

export function connectionGrade(ctx: ConnectionCtx): ConnectionGrade {
  let row: ConnectionRow;
  if (ctx.app) {
    const { server, route } = ctx.setup;
    row = server !== "public" ? "app-own" : route === "direct" ? "app-public" : "app-tor";
    return { row, severity: SEVERITY[row], electrum: server === "electrum" };
  }
  if (ctx.isUmbrel) row = "self-hosted";
  else if (backendClass(ctx) === "self-hosted") row = "hosted-own";
  else if (ctx.onionPage || ctx.tor === true || (ctx.customApiUrl && isMempoolOnion(ctx.customApiUrl))) row = "tor-public";
  else if (ctx.tor === "checking") return { row: "checking", severity: null };
  else row = "hosted-public";
  return { row, severity: SEVERITY[row], electrum: false };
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
