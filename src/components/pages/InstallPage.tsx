"use client";

import { useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { motion } from "motion/react";
import { AppWindow, Download, ExternalLink, Laptop, Server, ShieldCheck, Smartphone, Terminal, Umbrella, ChevronDown, type LucideIcon } from "lucide-react";
import { PageShell } from "@/components/PageShell";
import { CopyButton } from "@/components/ui/CopyButton";
import { useLocationHash } from "@/components/chrome/useLocationHash";
import { AdvancedManualSetup } from "@/app/install/AdvancedManualSetup";
import { INSTALL_SYSTEMS, pickSystem, releaseAssets, REPO_URL, type InstallSystem, type ReleaseAsset } from "@/lib/install";
import { detectOs } from "@/lib/platform";
import { UMBREL_APP_URL, STARTOS_MARKETPLACE_URL } from "@/lib/external-links";

const VERSION = process.env.NEXT_PUBLIC_APP_VERSION ?? "0.0.0";
const ASSETS = releaseAssets(VERSION);
const SIGNING_URL = `${REPO_URL}/blob/main/SIGNING.md`;
const OBTAINIUM_URL = "https://obtainium.imranr.dev";

const ICONS: Record<InstallSystem, LucideIcon> = {
  linux: Terminal,
  windows: AppWindow,
  macos: Laptop,
  android: Smartphone,
  umbrel: Umbrella,
  startos: Server,
};

const NAMES: Record<InstallSystem, string> = {
  linux: "Linux",
  windows: "Windows",
  macos: "macOS",
  android: "Android",
  umbrel: "Umbrel",
  startos: "StartOS",
};

const noSubscribe = () => () => {};
const tabId = (s: InstallSystem) => `install-tab-${s}`;
const LINK = "inline-flex items-center gap-1.5 min-h-11 text-sm text-muted hover:text-foreground underline-offset-4 hover:underline transition-colors rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-bitcoin";

/** The tab follows the hash (#linux ... #startos), so a choice is shareable and Back-safe. */
function select(s: InstallSystem) {
  history.replaceState(null, "", `#${s}`);
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}

function Code({ code, label }: { code: string; label: string }) {
  return (
    <div className="relative mt-2">
      <pre className="bg-surface-inset border border-hairline rounded-lg py-2.5 pl-3 pr-10 text-xs font-mono overflow-x-auto whitespace-pre leading-relaxed">{code}</pre>
      <CopyButton text={code} label={label} />
    </div>
  );
}

function Steps({ items }: { items: { text: ReactNode; code?: string }[] }) {
  const { t } = useTranslation();
  return (
    <ol className="space-y-4">
      {items.map((s, i) => (
        <li key={i} className="flex gap-3">
          <span className="num shrink-0 w-6 h-6 rounded-full bg-surface-2 text-foreground text-xs font-semibold inline-flex items-center justify-center mt-px" aria-hidden="true">{i + 1}</span>
          <div className="min-w-0 flex-1 text-[15px] text-muted leading-relaxed">
            {s.text}
            {s.code && <Code code={s.code} label={t("installPage.copyCommand", { defaultValue: "Copy command" })} />}
          </div>
        </li>
      ))}
    </ol>
  );
}

function PrimaryButton({ href, children, external }: { href: string; children: ReactNode; external?: boolean }) {
  return (
    <a
      href={href}
      {...(external ? { target: "_blank", rel: "noopener noreferrer" } : { rel: "noopener" })}
      className="inline-flex w-full sm:w-auto items-center justify-center gap-2 min-h-12 px-6 rounded-lg bg-bitcoin text-black text-[15px] font-semibold hover:bg-bitcoin-hover transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-bitcoin"
    >
      {children}
    </a>
  );
}

function AppPanel({ system }: { system: "linux" | "windows" | "macos" | "android" }) {
  const { t } = useTranslation();
  const [primary, alt] = ASSETS[system] as readonly ReleaseAsset[];
  if (!primary) return null;
  const file = primary.file;

  const sub = {
    linux: t("installPage.linux.sub", { defaultValue: "AppImage for any x86_64 distribution, .deb for Debian and Ubuntu." }),
    windows: t("installPage.windows.sub", { defaultValue: "Installer for Windows 10 and 11 (x64)." }),
    macos: t("installPage.macos.sub", { defaultValue: "One build for Apple Silicon and Intel Macs." }),
    android: t("installPage.android.sub", { defaultValue: "Android 7 or later. Signed APK, no Google account needed." }),
  }[system];

  const steps = {
    linux: [
      { text: t("installPage.linux.step1", { defaultValue: "Make the AppImage executable and start it:" }), code: `chmod +x ${file}\n./${file}` },
      { text: t("installPage.linux.step2", { defaultValue: "On Debian or Ubuntu, the .deb package installs it with a menu entry instead:" }), code: `sudo apt install ./${alt?.file ?? ""}` },
    ],
    windows: [
      { text: t("installPage.windows.step1", { defaultValue: "Run the installer. The .msi package is there for managed installs." }) },
      { text: t("installPage.windows.step2", { defaultValue: "The app is not code-signed, so SmartScreen says \"Windows protected your PC\" on first launch: click More info, then Run anyway." }) },
    ],
    macos: [
      { text: t("installPage.macos.step1", { defaultValue: "Open the .dmg and drag am-i-exposed into Applications." }) },
      { text: t("installPage.macos.step2", { defaultValue: "The app is not notarized by Apple, so the first launch is blocked. Right-click it in Applications and choose Open, or on macOS 15 and later click Open Anyway in System Settings > Privacy & Security. Or clear the quarantine flag once:" }), code: "xattr -cr /Applications/am-i-exposed.app" },
    ],
    android: [
      { text: t("installPage.android.step1", { defaultValue: "Download the APK on the phone and open it." }) },
      { text: t("installPage.android.step2", { defaultValue: "Android asks to allow installs from this source: allow it for the browser, then tap Install." }) },
      {
        text: (
          <>
            {t("installPage.android.step3", { defaultValue: "For automatic updates from the GitHub releases, add the repository URL to Obtainium instead." })}{" "}
            <a href={OBTAINIUM_URL} target="_blank" rel="noopener noreferrer" className="text-bitcoin hover:underline underline-offset-4">Obtainium</a>
          </>
        ),
        code: REPO_URL,
      },
    ],
  }[system];

  const hashCheck = {
    linux: "sha256sum --ignore-missing -c SHA256SUMS",
    android: "sha256sum --ignore-missing -c SHA256SUMS",
    macos: "shasum -a 256 --ignore-missing -c SHA256SUMS",
    windows: `certutil -hashfile ${file} SHA256`,
  }[system];

  return (
    <div className="grid grid-cols-1 gap-8 md:grid-cols-[minmax(0,5fr)_minmax(0,6fr)] md:gap-10">
      <div className="space-y-5">
        <PanelTitle system={system} sub={sub} />
        <div className="space-y-3">
          <PrimaryButton href={primary.url}>
            <Download size={18} aria-hidden="true" />
            {t("installPage.download", { format: primary.format, defaultValue: "Download {{format}}" })}
          </PrimaryButton>
          <p className="num text-xs text-faint break-all">{file}</p>
          {alt && (
            <a href={alt.url} rel="noopener" className={LINK}>
              <Download size={14} aria-hidden="true" />
              {t("installPage.alsoAs", { format: alt.format, defaultValue: "Also as {{format}}" })}
            </a>
          )}
        </div>
        <p className="text-[13px] text-faint leading-relaxed border-l-2 border-hairline-strong pl-3">
          {t("installPage.githubNote", { version: VERSION, defaultValue: "Version {{version}}, downloaded straight from the GitHub release, so GitHub sees the download. This page counts nothing and loads nothing from third parties." })}
        </p>
      </div>

      <div className="space-y-6">
        <section aria-labelledby={`${system}-steps`} className="space-y-4">
          <h3 id={`${system}-steps`} className="eyebrow">{t("installPage.stepsTitle", { defaultValue: "Install" })}</h3>
          <Steps items={steps} />
        </section>

        <details className="group rounded-lg border border-hairline">
          <summary className="flex items-center justify-between gap-3 min-h-11 px-4 py-2.5 cursor-pointer select-none list-none [&::-webkit-details-marker]:hidden text-sm font-medium text-foreground hover:bg-surface-2/60 rounded-lg transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-bitcoin">
            <span className="inline-flex items-center gap-2">
              <ShieldCheck size={16} className="text-severity-good" aria-hidden="true" />
              {t("installPage.verifyTitle", { defaultValue: "Verify the download" })}
            </span>
            <ChevronDown size={16} className="text-muted transition-transform group-open:rotate-180" aria-hidden="true" />
          </summary>
          <div className="px-4 pb-4 pt-1 space-y-3 text-sm text-muted leading-relaxed">
            <p>{t("installPage.verifyIntro", { defaultValue: "Every release lists its files in SHA256SUMS, signed with the Copexit release key, and each file has a GitHub build provenance attestation. Download SHA256SUMS and SHA256SUMS.asc from the same release, then check the signature and the file:" })}</p>
            <Code code={`gpg --verify SHA256SUMS.asc SHA256SUMS\n${hashCheck}\ngh attestation verify ${file} --repo Copexit/am-i-exposed`} label={t("installPage.copyCommand", { defaultValue: "Copy command" })} />
            <p>
              <a href={SIGNING_URL} target="_blank" rel="noopener noreferrer" className="text-bitcoin hover:underline underline-offset-4">
                {t("installPage.signingLink", { defaultValue: "Importing the release key and checking its fingerprint (SIGNING.md)" })}
              </a>
            </p>
          </div>
        </details>

        <nav aria-label={t("installPage.moreLinks", { defaultValue: "More downloads" })} className="flex flex-wrap gap-x-5 gap-y-0 border-t border-hairline pt-3">
          <a href={ASSETS.tagUrl} target="_blank" rel="noopener noreferrer" className={LINK}>{t("installPage.allFormats", { defaultValue: "All formats and release notes" })}</a>
          <a href={ASSETS.sums} rel="noopener" className={`${LINK} num`}>SHA256SUMS</a>
          <a href={ASSETS.sumsSig} rel="noopener" className={`${LINK} num`}>SHA256SUMS.asc</a>
          <a href={ASSETS.source} target="_blank" rel="noopener noreferrer" className={LINK}>{t("installPage.source", { defaultValue: "Source code" })}</a>
        </nav>
      </div>
    </div>
  );
}

function PanelTitle({ system, sub }: { system: InstallSystem; sub: string }) {
  const Icon = ICONS[system];
  return (
    <div className="flex items-start gap-3">
      <span className="shrink-0 w-11 h-11 rounded-xl bg-bitcoin/10 text-bitcoin inline-flex items-center justify-center" aria-hidden="true">
        <Icon size={22} />
      </span>
      <div className="min-w-0">
        <h2 className="text-[22px] sm:text-[28px] leading-tight font-semibold tracking-tight text-foreground">{NAMES[system]}</h2>
        <p className="text-[15px] text-muted leading-relaxed mt-1">{sub}</p>
      </div>
    </div>
  );
}

function StorePanel({ system }: { system: "umbrel" | "startos" }) {
  const { t } = useTranslation();
  const umbrel = system === "umbrel";
  const steps = umbrel
    ? [
        t("setup.umbrel_step1", { defaultValue: "Open the App Store on your Umbrel dashboard" }),
        t("setup.umbrel_step2", { defaultValue: "Search for am-i.exposed" }),
        t("setup.umbrel_step3", { defaultValue: "Click Install" }),
      ]
    : [
        t("setup.start9_app_step1", { defaultValue: "Open the Marketplace on your StartOS dashboard" }),
        t("setup.start9_app_step2", { defaultValue: "Search for am-i.exposed" }),
        t("setup.start9_app_step3", { defaultValue: "Click Install" }),
      ];
  return (
    <div className="grid grid-cols-1 gap-8 md:grid-cols-[minmax(0,5fr)_minmax(0,6fr)] md:gap-10">
      <div className="space-y-5">
        <PanelTitle
          system={system}
          sub={umbrel
            ? t("installPage.umbrel.sub", { defaultValue: "In the official Umbrel App Store. Uses the mempool app on your Umbrel, no configuration needed." })
            : t("installPage.startos.sub", { defaultValue: "In the official Start9 Marketplace. Uses the mempool service on your server, no configuration needed." })}
        />
        <PrimaryButton href={umbrel ? UMBREL_APP_URL : STARTOS_MARKETPLACE_URL} external>
          <ExternalLink size={18} aria-hidden="true" />
          {umbrel
            ? t("setup.umbrel_store_link", { defaultValue: "View on the Umbrel App Store" })
            : t("setup.start9_store_link", { defaultValue: "View on the Start9 Marketplace" })}
        </PrimaryButton>
      </div>
      <div className="space-y-6">
        <section aria-labelledby={`${system}-steps`} className="space-y-4">
          <h3 id={`${system}-steps`} className="eyebrow">{t("installPage.stepsTitle", { defaultValue: "Install" })}</h3>
          <Steps items={steps.map((text) => ({ text }))} />
        </section>
        <p className="text-sm text-muted leading-relaxed border-t border-hairline pt-4">
          {umbrel
            ? t("setup.umbrel_app_footer", { defaultValue: "The app detects your local mempool automatically. All API requests stay on your local network and Chainalysis lookups are routed through a built-in Tor proxy." })
            : t("installPage.startos.footer", { defaultValue: "The app detects your local mempool automatically, and all API requests stay on your local network." })}
        </p>
      </div>
    </div>
  );
}

function NodeSection() {
  const { t } = useTranslation();
  const backends = [
    {
      title: t("installPage.node.ownTitle", { defaultValue: "Your own node" }),
      tag: t("installPage.node.recommended", { defaultValue: "Recommended" }),
      text: t("installPage.node.ownText", { defaultValue: "Only your node sees the lookups. Enter its mempool API, e.g. http://umbrel.local:3006/api. The apps reach it directly, with no CORS headers or SSH tunnel." }),
    },
    {
      title: "Tor",
      text: t("installPage.node.torText", { defaultValue: "The onion service sees the lookups, but not your IP address. Needs a running Tor: the Tor service or Tor Browser on a computer, Orbot on Android." }),
    },
    {
      title: t("installPage.node.publicTitle", { defaultValue: "Public mempool.space" }),
      text: t("installPage.node.publicText", { defaultValue: "mempool.space sees the lookups together with your IP address. No setup, after an explicit confirmation." }),
    },
  ];
  return (
    <section id="node" aria-labelledby="node-title" className="space-y-5 scroll-mt-20">
      <div className="space-y-2">
        <h2 id="node-title" className="text-[22px] sm:text-[28px] leading-tight font-semibold tracking-tight text-foreground">
          {t("installPage.node.title", { defaultValue: "Where the blockchain data comes from" })}
        </h2>
        <p className="text-[15px] text-muted leading-relaxed max-w-[72ch]">
          {t("installPage.node.intro", { defaultValue: "Analysis always runs on your device; blockchain data comes from a backend, which sees what is looked up. On first launch the apps ask which backend to use and request nothing until one is chosen. It can be changed later in Settings." })}
        </p>
      </div>
      <ul className="grid gap-3 sm:grid-cols-3">
        {backends.map((b) => (
          <li key={b.title} className="rounded-xl border border-hairline bg-surface-1 shadow-(--shadow-card) p-4 space-y-1.5">
            <p className="flex flex-wrap items-center gap-2 font-medium text-foreground">
              {b.title}
              {b.tag && <span className="eyebrow text-bitcoin! bg-bitcoin/10 rounded px-1.5 py-1">{b.tag}</span>}
            </p>
            <p className="text-sm text-muted leading-relaxed">{b.text}</p>
          </li>
        ))}
      </ul>
      <p className="text-sm text-muted leading-relaxed">
        {t("installPage.node.webDefault", { defaultValue: "The website uses the public mempool.space API unless a custom endpoint is set in its settings; the Umbrel and StartOS apps use the node they run on." })}
      </p>
      <AdvancedManualSetup />
    </section>
  );
}

export function InstallPage() {
  const { t } = useTranslation();
  const hash = useLocationHash();
  const ua = useSyncExternalStore(noSubscribe, () => navigator.userAgent, () => "");
  const system = pickSystem(hash, ua);
  const ios = ua !== "" && detectOs(ua) === "ios";

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const i = INSTALL_SYSTEMS.indexOf(system);
    const n = INSTALL_SYSTEMS.length;
    const next =
      e.key === "ArrowRight" ? INSTALL_SYSTEMS[(i + 1) % n]
      : e.key === "ArrowLeft" ? INSTALL_SYSTEMS[(i - 1 + n) % n]
      : e.key === "Home" ? INSTALL_SYSTEMS[0]
      : e.key === "End" ? INSTALL_SYSTEMS[n - 1]
      : undefined;
    if (!next) return;
    e.preventDefault();
    select(next);
    document.getElementById(tabId(next))?.focus();
  };

  return (
    <PageShell spacing="space-y-12">
      <div className="space-y-6">
        <div className="space-y-3">
          <h1 className="text-[28px] sm:text-[40px] leading-tight font-semibold tracking-tight text-foreground text-balance">
            {t("installPage.title", { defaultValue: "Install am-i.exposed" })}
          </h1>
          <p className="text-[17px] text-muted leading-relaxed max-w-[64ch]">
            {t("installPage.lead", { defaultValue: "The same privacy scanner as the website, as an app for your computer or phone, or on your own node. Free, open source, no accounts." })}
          </p>
        </div>

        {ios && (
          <p className="text-sm text-muted leading-relaxed rounded-lg bg-surface-2 px-4 py-3">
            {t("installPage.iosNote", { defaultValue: "There is no iPhone or iPad app yet. The website works in Safari, and the Umbrel and StartOS apps run on a node at home." })}
          </p>
        )}

        <div className="space-y-3">
          <div
            role="tablist"
            aria-label={t("installPage.tabsLabel", { defaultValue: "Choose your system" })}
            onKeyDown={onKeyDown}
            className="grid grid-cols-3 sm:grid-cols-6 gap-1 p-1 rounded-xl bg-surface-inset border border-hairline"
          >
            {INSTALL_SYSTEMS.map((s) => {
              const Icon = ICONS[s];
              const on = s === system;
              return (
                <button
                  key={s}
                  type="button"
                  id={tabId(s)}
                  role="tab"
                  aria-selected={on}
                  aria-controls="install-panel"
                  tabIndex={on ? 0 : -1}
                  onClick={() => select(s)}
                  className={`inline-flex flex-col sm:flex-row items-center justify-center gap-1 sm:gap-2 min-h-14 sm:min-h-11 px-2 rounded-lg text-sm font-medium transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-bitcoin ${
                    on ? "bg-surface-1 text-foreground shadow-(--shadow-sm) ring-1 ring-hairline-strong" : "text-muted hover:text-foreground hover:bg-surface-2/60"
                  }`}
                >
                  <Icon size={18} className={on ? "text-bitcoin" : undefined} aria-hidden="true" />
                  {NAMES[s]}
                </button>
              );
            })}
          </div>

          <div
            id="install-panel"
            role="tabpanel"
            aria-labelledby={tabId(system)}
            data-testid="install-panel"
            className="rounded-xl border border-hairline bg-surface-1 shadow-(--shadow-card) p-5 sm:p-8"
          >
            <motion.div key={system} initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.18, ease: "easeOut" }}>
              {system === "umbrel" || system === "startos" ? <StorePanel system={system} /> : <AppPanel system={system} />}
            </motion.div>
          </div>
        </div>
      </div>

      <NodeSection />
    </PageShell>
  );
}
