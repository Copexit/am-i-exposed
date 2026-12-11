"use client";

import { lazy, Suspense, useState, type JSX } from "react";
import Link from "next/link";
import { useTranslation } from "react-i18next";
import { Globe, Laptop, Server, Smartphone, Zap } from "lucide-react";
import { useNetwork } from "@/context/NetworkContext";
import { NetworkSettings } from "@/components/settings/NetworkSettings";
import { appConnection, connectionGrade, webHost, WHO_SEES, type Cell, type ConnectionGrade } from "@/lib/connect/connection";
import { APP_INSTALL_PATH } from "@/lib/install";
import { RouteLine, shortHost } from "./RouteLine";

// Inlined per module (see platform.ts)
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";
const IS_MOBILE_APP = process.env.NEXT_PUBLIC_DESKTOP === "1" && process.env.NEXT_PUBLIC_NATIVE_TARGET === "mobile";

export interface ConnectionStepProps {
  /** Wallet bar: the same picture without Continue */
  readOnly?: boolean;
  onContinue?: () => void;
}

const button = "inline-flex items-center justify-center gap-2 min-h-[44px] rounded-lg px-4 text-sm font-medium transition-colors cursor-pointer focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none disabled:opacity-50 disabled:cursor-not-allowed";
const outline = `${button} border border-hairline-strong text-foreground hover:bg-surface-inset`;
const textButton = "min-h-[44px] px-1 text-sm text-muted hover:underline underline-offset-4 cursor-pointer focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none rounded disabled:opacity-50 disabled:cursor-not-allowed disabled:no-underline";
const SEVERITY_TEXT = { high: "text-severity-high", medium: "text-severity-medium", good: "text-severity-good" } as const;
const SEVERITY_CHIP = {
  high: "border-severity-high/40 bg-severity-high/10 text-severity-high",
  medium: "border-severity-medium/40 bg-severity-medium/10 text-severity-medium",
  good: "border-severity-good/40 bg-severity-good/10 text-severity-good",
  low: "border-severity-low/40 bg-severity-low/10 text-severity-low",
} as const;

/** An own grade that names a host: private only if that server is the user's, which cannot be checked. */
const unverified = (grade: ConnectionGrade, host: string | null): boolean => grade.severity === "good" && host !== null;

/** The connection as read here: the grade, the server it names (null: the node serving this page), and the app's Change server */
interface Resolved { grade: ConnectionGrade; host: string | null; onChangeServer?: () => void }
type RenderResolved = { render: (r: Resolved) => JSX.Element };

/** The native branch: BackendSetup installs the native fetch at import, so the web bundle never loads it. */
const NativeConnection = lazy(async () => {
  const m = await import("@/components/native/BackendSetup");
  function NativeConnection({ render }: RenderResolved): JSX.Element {
    const { grade, host } = appConnection(m.useSavedSetup() ?? m.savedSetup());
    return render({ grade, host, onChangeServer: m.reopenBackendSetup });
  }
  return { default: NativeConnection };
});

function WebConnection({ render }: RenderResolved): JSX.Element {
  const { isUmbrel, customApiUrl, torStatus } = useNetwork();
  // Only "checking" waits; unknown counts as clearnet (detection reports clearnet when skipped for a custom URL)
  const tor = torStatus === "checking" ? "checking" : torStatus === "tor";
  const onionPage = typeof location !== "undefined" && location.hostname.endsWith(".onion");
  const grade = connectionGrade({ app: false, isUmbrel, customApiUrl, onionPage, tor });
  const host = webHost(isUmbrel, customApiUrl);
  return render({ grade, host });
}

function Connection({ render }: RenderResolved): JSX.Element {
  if (!IS_NATIVE) return <WebConnection render={render} />;
  return (
    <Suspense fallback={null}>
      <NativeConnection render={render} />
    </Suspense>
  );
}

/** Step 4: where the lookups go and who sees this wallet's addresses and the IP, before any lookup. */
export function ConnectionStep(props: ConnectionStepProps): JSX.Element {
  return <Connection render={(r) => <ConnectionView {...props} {...r} />} />;
}

const DOT = { high: "bg-severity-high", medium: "bg-severity-medium", good: "bg-severity-good", low: "bg-severity-low" } as const;

/** Wallet bar: the server's host with the grade's dot; opens the step 4 picture. */
export function ConnectionChip({ onClick, className = "" }: { onClick: () => void; className?: string }): JSX.Element {
  const { t } = useTranslation();
  return (
    <Connection render={({ grade, host }) => {
      const label = host ? shortHost(host) : t("connect.connection.yourNodeLabel", { defaultValue: "Your node" });
      const tone = unverified(grade, host) ? "low" : grade.severity;
      const state = grade.severity === null
        ? t("connect.connection.checking", { defaultValue: "Checking connection..." })
        : tone === "low"
          ? t("connect.connection.privateIfYours", { defaultValue: "Private only if you run this server" })
          : {
            high: t("connect.connection.exposed", { defaultValue: "Exposed" }),
            medium: t("connect.connection.partly", { defaultValue: "Partly private" }),
            good: t("connect.connection.private", { defaultValue: "Private" }),
          }[grade.severity];
      return (
        <button type="button" onClick={onClick} aria-haspopup="dialog" title={state}
          aria-label={t("wallet.bar.connection", { host: label, state, defaultValue: "Connection to {{host}}: {{state}}" })}
          className={`inline-flex items-center gap-2 min-h-[44px] min-w-0 px-2.5 rounded-full text-[13px] text-foreground hover:bg-surface-2 transition-colors cursor-pointer focus-visible:ring-2 focus-visible:ring-bitcoin focus-visible:outline-none ${className}`}>
          <span aria-hidden="true" className={`w-2 h-2 rounded-full shrink-0 ${tone ? DOT[tone] : "bg-muted"}`} />
          <span className="num truncate">{label}</span>
        </button>
      );
    }} />
  );
}

function ConnectionView({
  grade,
  host,
  readOnly,
  onContinue,
  onChangeServer,
}: ConnectionStepProps & {
  grade: ConnectionGrade;
  /** The server that answers the lookups; null only for the node serving this page */
  host: string | null;
  /** App only: opens the backend setup */
  onChangeServer?: () => void;
}): JSX.Element {
  const { t } = useTranslation();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const app = onChangeServer !== undefined;
  const hostName = host ?? "";

  const continueBtn = (label: string, className: string) =>
    !readOnly && (
      <button type="button" onClick={onContinue} disabled={grade.row === "checking"} className={className}>
        {label}
      </button>
    );

  if (grade.row === "checking") {
    return (
      <div className="space-y-4">
        <span className="inline-flex items-center rounded-full border border-hairline px-2.5 py-0.5 text-xs font-medium text-muted">
          {t("connect.connection.checking", { defaultValue: "Checking connection..." })}
        </span>
        <div>{continueBtn(t("connect.continue", { defaultValue: "Continue" }), textButton)}</div>
      </div>
    );
  }

  const { row, severity } = grade;
  const own = severity === "good";
  const tor = row === "tor-public" || row === "app-tor";

  const chipTone = unverified(grade, host) ? "low" : severity;
  const chip = {
    high: t("connect.connection.exposed", { defaultValue: "Exposed" }),
    medium: t("connect.connection.partly", { defaultValue: "Partly private" }),
    good: t("connect.connection.private", { defaultValue: "Private" }),
    low: t("connect.connection.privateIfYours", { defaultValue: "Private only if you run this server" }),
  }[chipTone];

  const sentence = {
    "hosted-public": t("connect.connection.seesAll", { host: hostName, defaultValue: "{{host}} sees this IP with every address of this wallet." }),
    "app-public": t("connect.connection.seesAll", { host: hostName, defaultValue: "{{host}} sees this IP with every address of this wallet." }),
    "tor-public": t("connect.connection.torLinks", { host: hostName, defaultValue: "Tor hides the IP, not the lookups: {{host}} can still link these addresses as one wallet." }),
    "hosted-own": host
      ? t("connect.connection.ownHost", { host, defaultValue: "Lookups go only to the server at {{host}}." })
      : t("connect.connection.ownNode", { defaultValue: "Lookups go only to your node." }),
    "self-hosted": t("connect.connection.selfHosted", { defaultValue: "Lookups and the app stay on your node." }),
    "app-tor": t("native.setup.seesLookups", { defaultValue: "Tor hides the IP address, not the lookups: mempool.space still sees what is looked up and can link a session." }),
    "app-own": host
      ? t("connect.connection.ownHost", { host, defaultValue: "Lookups go only to the server at {{host}}." })
      : t("native.setup.private", { defaultValue: "Lookups go only to your server." }),
  }[row];

  // Own rows name the server, so a third-party instance is never just "your node"
  const cellText = (v: Cell["value"]): string => {
    switch (v) {
      case "mempool": return hostName;
      case "torHidden": return t("connect.connection.torHidden", { defaultValue: "hidden by Tor" });
      case "yourNode": return host ? t("connect.connection.serverAt", { host, defaultValue: "the server at {{host}}" }) : t("connect.connection.yourNode", { defaultValue: "your node" });
      case "yourNodeOnly": return host ? t("connect.connection.serverAtOnly", { host, defaultValue: "only the server at {{host}}" }) : t("connect.connection.yourNodeOnly", { defaultValue: "your node only" });
      case "yourServer": return host ? t("connect.connection.serverAt", { host, defaultValue: "the server at {{host}}" }) : t("connect.connection.yourServer", { defaultValue: "your server" });
      case "yourServerOnly": return host ? t("connect.connection.serverAtOnly", { host, defaultValue: "only the server at {{host}}" }) : t("connect.connection.yourServerOnly", { defaultValue: "your server only" });
      case "amiEveryVisit": return t("connect.connection.amiEveryVisit", { defaultValue: "am-i.exposed, every visit" });
      case "amiOnionEveryVisit": return t("connect.connection.amiOnionEveryVisit", { defaultValue: "am-i.exposed (or its onion), every visit" });
      case "installedApp": return t("connect.connection.installedApp", { defaultValue: "installed app" });
    }
  };
  // Concerns take the chip's color; on a good grade the page load is only a low note
  const cellClass = (c: Cell) => (!c.concern ? "text-muted" : own ? "text-severity-low" : SEVERITY_TEXT[severity]);
  const rowLabels = [
    t("connect.connection.rowIp", { defaultValue: "Your IP address" }),
    t("connect.connection.rowAddresses", { defaultValue: "Your addresses, linked as one wallet" }),
    t("connect.connection.rowCode", { defaultValue: "App code comes from" }),
  ];
  const useNode = app
    ? <button type="button" onClick={onChangeServer} className={outline}>{t("connect.connection.changeServer", { defaultValue: "Change server" })}</button>
    : (
      <button type="button" onClick={() => setSettingsOpen((o) => !o)} aria-expanded={settingsOpen} className={outline}>
        {t("connect.connection.useNode", { defaultValue: "Use my node" })}
      </button>
    );

  return (
    <div className="space-y-4">
      <RouteLine
        device={IS_MOBILE_APP ? Smartphone : Laptop}
        deviceLabel={t("native.setup.thisDevice", { defaultValue: "This device" })}
        hop={tor ? "Tor" : null}
        serverIcon={grade.electrum ? Zap : own ? Server : Globe}
        serverLabel={host ? shortHost(host) : t("connect.connection.yourNodeLabel", { defaultValue: "Your node" })}
        tone={own ? "good" : tor ? "muted" : "warn"}
        mono={own && !!host}
      />

      <div className="space-y-1.5">
        <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium ${SEVERITY_CHIP[chipTone]}`}>{chip}</span>
        <p className="text-sm text-foreground leading-relaxed">{sentence}</p>
        {row === "hosted-own" && (
          <p className="text-[13px] text-severity-low">{t("connect.connection.pageNote", { defaultValue: "The page itself still loads from am-i.exposed on every visit." })}</p>
        )}
        {grade.electrum && (
          <p className="text-[13px] text-muted">{t("native.setup.electrumGaps", { defaultValue: "Without mempool: no fiat prices, address autocomplete or pre-broadcast check." })}</p>
        )}
      </div>

      <table className="w-full text-[13px]">
        <caption className="sr-only">{t("connect.connection.whoSees", { defaultValue: "Who sees what" })}</caption>
        <tbody className="divide-y divide-hairline">
          {WHO_SEES[row].map((c, i) => (
            <tr key={i}>
              <th scope="row" className="py-2 pr-3 text-left font-normal text-muted align-top">{rowLabels[i]}</th>
              <td className={`py-2 text-right break-all ${cellClass(c)}`}>{cellText(c.value)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {settingsOpen && (
        <div className="rounded-xl border border-hairline p-3">
          <NetworkSettings onClosePanel={() => setSettingsOpen(false)} />
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {severity === "good" ? (
          continueBtn(t("connect.continue", { defaultValue: "Continue" }), `${button} bg-bitcoin text-black hover:bg-bitcoin/90`)
        ) : (
          <>
            {useNode}
            {severity === "high" && !app && (
              <Link href={APP_INSTALL_PATH} className={outline}>{t("connect.getApp", { defaultValue: "Get the app" })}</Link>
            )}
            {continueBtn(
              severity === "high" ? t("connect.connection.continueAnyway", { defaultValue: "Continue anyway" }) : t("connect.continue", { defaultValue: "Continue" }),
              textButton,
            )}
          </>
        )}
      </div>
    </div>
  );
}
