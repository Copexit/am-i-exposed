"use client";

import Link from "next/link";
import { useTranslation } from "react-i18next";
import { AlertTriangle, Info } from "lucide-react";
import { useNetwork } from "@/context/NetworkContext";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";
import { APP_INSTALL_PATH } from "@/lib/install";

// Inlined per module, not imported: Turbopack folds the env check here
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

const link = "inline-flex items-center min-h-[44px] text-bitcoin hover:underline underline-offset-4 focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none rounded";

/** Non-blocking note for spending from the hosted website: the page is re-fetched on every visit. */
export function SpendingWarning({ network }: { network: BitcoinNetwork }) {
  const { t } = useTranslation();
  const { isUmbrel } = useNetwork();
  if (IS_NATIVE || isUmbrel) return null;

  if (network !== "mainnet") {
    return (
      <p className="flex gap-2 text-[13px] text-muted" data-testid="spending-warning-low">
        <Info size={15} className="shrink-0 mt-0.5" aria-hidden="true" />
        {t("wallet.spend.practice", { defaultValue: "Practice network. For real funds, the desktop or Android app, or a copy on your own node, is safer for spending." })}
      </p>
    );
  }
  return (
    <div className="rounded-lg border border-severity-medium/40 bg-severity-medium/10 px-4 py-3 text-[13px] text-foreground" data-testid="spending-warning-medium">
      <p className="flex gap-2">
        <AlertTriangle size={15} className="shrink-0 mt-0.5 text-severity-medium" aria-hidden="true" />
        {t("wallet.spend.mainnet", { defaultValue: "This page loads from am-i.exposed on every visit. A changed copy could swap the address being paid. Check the address and amount on the signer's screen before approving. For spending, the desktop or Android app, or a copy on your own node, is safer." })}
      </p>
      <p className="mt-1 flex flex-wrap gap-x-4 pl-[23px]">
        <Link href={APP_INSTALL_PATH} className={link}>{t("connect.getApp", { defaultValue: "Get the app" })}</Link>
        {/* The install page has no node section; #umbrel is the node-app route (F14) */}
        <Link href={`${APP_INSTALL_PATH}#umbrel`} className={link}>{t("wallet.spend.selfHost", { defaultValue: "Self-host" })}</Link>
      </p>
    </div>
  );
}
