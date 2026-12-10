"use client";

import type { JSX } from "react";
import { Trans, useTranslation } from "react-i18next";
import { useNetwork } from "@/context/NetworkContext";
import { endpointHost, isPublicOnion } from "@/lib/api/backend-class";
import { PHASES, WalletPhaseList, type WalletPhase } from "@/components/flows/WalletLoading";
import { fmtN } from "@/lib/format";
import type { ConnectWallet } from "./ConnectWalletSheet";

/**
 * Step 6: the first scan's phases, under a line naming the host the addresses go to, and the
 * slow note on a public API. Before the page's scan reports its first phase, derive shows as running.
 * `chains`: 1 for a descriptor fixed to one chain, else 2 (with the gap limit: the first lookup window).
 */
export function SyncStep({ wallet, chains }: { wallet: ConnectWallet; chains: number }): JSX.Element {
  const { t } = useTranslation();
  const { isUmbrel, customApiUrl, config } = useNetwork();
  // Complete (the bookmark save waiting on an unlock or a retry): the last stage
  const phase = wallet.phase === "complete" ? "analyzing" : PHASES.find((p): p is WalletPhase => p === wallet.phase) ?? "deriving";
  const ownNode = !!customApiUrl && !isPublicOnion(customApiUrl);
  const publicApi = !isUmbrel && !ownNode;
  const count = wallet.gapLimit === null ? null : Math.max(wallet.gapLimit * chains, wallet.progress.fetched);
  return (
    <div className="space-y-4">
      {count !== null && (
        <p className="text-sm text-muted break-words">
          <Trans
            i18nKey="connect.sync.lookingUp"
            values={{
              addresses: t("flows.addressesQueried", { count, value: fmtN(count), defaultValue: "{{value}} addresses" }),
              host: isUmbrel ? t("connect.connection.yourNode", { defaultValue: "your node" }) : endpointHost(config.mempoolBaseUrl),
            }}
            components={{ mono: ownNode ? <span className="font-mono text-foreground break-all" /> : <span className="text-foreground" /> }}
          />
        </p>
      )}
      <WalletPhaseList phase={phase} progress={wallet.progress} traceProgress={wallet.traceProgress} />
      {publicApi && (
        <p className="text-[13px] text-muted leading-relaxed">
          {t("wallet.hostedSlowNote", { defaultValue: "Using the public API - this may take several minutes. For faster scans, connect a personal mempool instance." })}
        </p>
      )}
    </div>
  );
}
