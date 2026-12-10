"use client";

import type { JSX } from "react";
import { PHASES, WalletPhaseList, type WalletPhase } from "@/components/flows/WalletLoading";
import type { ConnectWallet } from "./ConnectWalletSheet";

/** Step 6: the first scan's phases. Before the page's scan reports its first phase, derive shows as running. */
export function SyncStep({ wallet }: { wallet: ConnectWallet }): JSX.Element {
  // Complete (the bookmark save waiting on an unlock or a retry): the last stage
  const phase = wallet.phase === "complete" ? "analyzing" : PHASES.find((p): p is WalletPhase => p === wallet.phase) ?? "deriving";
  return <WalletPhaseList phase={phase} progress={wallet.progress} traceProgress={wallet.traceProgress} />;
}
