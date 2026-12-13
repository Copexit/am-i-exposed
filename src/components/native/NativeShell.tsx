"use client";

import { Suspense, useCallback, useEffect, useId, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useTranslation } from "react-i18next";
import { BookOpen, ChevronLeft, ChevronRight, Copy, Heart, Info, Menu, Minus, Network, Radar, ScanSearch, Search, Settings, Shield, Square, Wallet, X } from "lucide-react";
import { useNetwork } from "@/context/NetworkContext";
import { useChainTip } from "@/hooks/useChainTip";
import { SettingsBody } from "@/components/ApiSettings";
import { NETWORK_CONFIG } from "@/lib/bitcoin/networks";
import { setHash } from "@/lib/hash-nav";
import { isNavActive } from "@/components/chrome/nav";
import { confirmDialog, detectOs, isExternalHref, openExternal, setNativeZoom, showNativeWindow } from "@/lib/platform";
import { copyToClipboard } from "@/lib/clipboard";
import { useViewHash } from "@/components/chrome/useLocationHash";
import { crumbsFor, type Crumb } from "./breadcrumbs";
import { topModal, useModal } from "./top-modal";
import { SidebarHistory } from "./SidebarHistory";
import { PrivacyScreenSetting, usePrivacyScreen } from "./PrivacyScreen";
import { BitcoinHandlerSetting, ClipboardClearSetting, useNativeLinks } from "./Integrations";
import { AppLockSettings, WipeButton } from "./AppLock";
import { WalletWatchSettings, useWalletWatcher } from "./WalletWatch";
import { TipDetails } from "@/components/TipJar";
import { OPEN_SETTINGS_EVENT, OPEN_SUPPORT_EVENT } from "./SupportCard";
import { COINOS_PAY_URL } from "@/lib/constants";
import { SheetPanel } from "./SheetPanel";
import { dataTargetAt, urlRevealsData, type DataTarget } from "./data-target";
import { NativeBackendSettings, savedSetup, torScreenRequest, useSavedSetup, useTorStatus } from "./BackendSetup";
import { useNativeMenu, type MenuActions } from "./useNativeMenu";
import { UpdateBanner, UpdateDot, UpdatePrompt, UpdatesSetting, useUpdateChecker, useUpdateOffer } from "./Updates";
import { PayjoinPill } from "@/components/wallet/payjoin/PayjoinPill";
import { bookmarkStore } from "@/hooks/useBookmarks";

const SECTIONS = [
  { href: "/", icon: ScanSearch, key: "native.nav.scan", label: "Scan" },
  { href: "/wallets/", icon: Wallet, key: "connect.menu.label", label: "Wallets" },
  { href: "/graph/", icon: Network, key: "common.graphExplorer", label: "Graph" },
  { href: "/observatory/", icon: Radar, key: "common.observatory", label: "Observatory" },
  { href: "/guide/", icon: BookOpen, key: "native.nav.learn", label: "Learn" },
] as const;
/** Android's tab bar: the main sections, then More (Learn, Settings, Support, About) */
const TABS = SECTIONS.filter((s) => s.href !== "/guide/");

/** Opened without a link and with a saved wallet: the app starts on Wallets (once per launch) */
function startOnWallets(pathname: string, hash: string): boolean {
  if (pathname !== "/" || hash || sessionStorage.getItem("ami-started")) return false;
  sessionStorage.setItem("ami-started", "1");
  return bookmarkStore.getSnapshot().some((b) => b.type === "wallet");
}

const WEBSITE = "https://am-i.exposed/";
const REPO = "https://github.com/Copexit/am-i-exposed";

/**
 * App frame of the native builds, replacing the website header, footer and
 * privacy strip: sidebar, toolbar, scrolling content pane, status bar, plus
 * the menu bar, settings pane and About dialog.
 */
export function NativeShell({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const router = useRouter();
  const pathname = usePathname() ?? "/";
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [supportOpen, setSupportOpen] = useState(false);
  usePrivacyScreen();
  useUpdateChecker();
  // am-i-exposed://tx|address/... and opted-in bitcoin: links open a scan
  useNativeLinks((hash) => {
    setSettingsOpen(false);
    if (window.location.pathname === "/") setHash(hash);
    else router.push(`/#${hash}`);
  });
  // Wallet watch: the wallet of a notification opens like a link
  useWalletWatcher((hash) => {
    setSettingsOpen(false);
    if (window.location.pathname === "/") setHash(hash);
    else router.push(`/#${hash}`);
  });
  const updateOffer = useUpdateOffer();
  const [sidebar, setSidebar] = useState(true);
  const [findOpen, setFindOpen] = useState(false);
  const paneRef = useRef<HTMLElement>(null);
  // Client-only facts: false in the prerendered HTML, so hydration matches
  const findable = useSyncExternalStore(noSubscribe, () => canFind() && !/android/i.test(navigator.userAgent), () => false);
  // #connect opens a sheet over the view: the pane keeps its scroll and the breadcrumb its place
  const hash = useViewHash();
  // What is open (a scanned tx/address/wallet): filters and anchors in the hash are not a new view
  const view = viewKey(hash);
  const crumbs: Crumb[] = settingsOpen
    ? [{ key: "native.nav.scan", label: "Scan", href: "/" }, { key: "settings.title", label: "Settings" }]
    : crumbsFor(pathname, hash);
  const { network, config } = useNetwork();
  // Listeners installed once call the latest handlers (the backend or language may change)
  const live = useRef<{ openOutside: (url: string) => Promise<void>; navigate: (path: string) => void; menuText: DataMenuText; dataActions: DataMenuActions } | null>(null);

  const go = useCallback(
    (href: string, { replace = false }: { replace?: boolean } = {}) => {
      setSettingsOpen(false);
      if (href === "/" && window.location.pathname === "/") setHash("", { replace });
      else if (replace) router.replace(href);
      else router.push(href);
    },
    [router],
  );

  // Scroll position per view: a new view starts at its top, Back returns to where it was
  const positions = useRef(new Map<string, number>());
  const popped = useRef(false);
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    const onScroll = () => positions.current.set(window.location.pathname + viewKey(window.location.hash), pane.scrollTop);
    const onPop = () => { popped.current = true; };
    pane.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("popstate", onPop);
    return () => {
      pane.removeEventListener("scroll", onScroll);
      window.removeEventListener("popstate", onPop);
    };
  }, []);
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    const target = popped.current ? (positions.current.get(pathname + view) ?? 0) : 0;
    popped.current = false;
    pane.scrollTo({ top: target });
    if (target === 0) return;
    // Views render lazily: retry until the content is tall enough to scroll there (up to ~1.5 s)
    let tries = 0;
    const timer = setInterval(() => {
      pane.scrollTo({ top: target });
      if (Math.abs(pane.scrollTop - target) < 2 || ++tries > 15) clearInterval(timer);
    }, 100);
    return () => clearInterval(timer);
  }, [pathname, view]);

  // Rendered: show the window (it starts hidden, so no white flash) and restore the zoom.
  // Not requestAnimationFrame: a hidden webview never runs frame callbacks.
  useEffect(() => {
    // Hydration of <html> drops attributes set before React: keep the OS marker (data-native is a static prop)
    document.documentElement.dataset.os = detectOs(navigator.userAgent);
    void showNativeWindow();
    void setNativeZoom(null);
  }, []);

  // Links that leave the app open in the system browser; internal links never open new windows
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.("a[href]");
      if (!(a instanceof HTMLAnchorElement)) return;
      if (isExternalHref(a.href, window.location.origin)) {
        e.preventDefault();
        void live.current?.openOutside(a.href);
      } else if (e.button === 1 || e.metaKey || e.ctrlKey || e.shiftKey) {
        e.preventDefault();
      }
    };
    const nativeOpen = window.open;
    window.open = (url?: string | URL) => {
      if (!url) return null;
      const href = String(url);
      if (isExternalHref(href, window.location.origin)) void live.current?.openOutside(href);
      // One window: an in-app URL ("open in new tab") opens here
      else {
        const u = new URL(href, window.location.href);
        if (u.origin === window.location.origin) live.current?.navigate(u.pathname + u.search + u.hash);
      }
      return null;
    };
    document.addEventListener("click", onClick, true);
    document.addEventListener("auxclick", onClick, true);
    return () => {
      document.removeEventListener("click", onClick, true);
      document.removeEventListener("auxclick", onClick, true);
      window.open = nativeOpen;
    };
  }, []);

  // Opened without a link and with a saved wallet: Wallets first (the website stays scan-first)
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    if (startOnWallets(window.location.pathname, window.location.hash)) router.replace("/wallets/");
  }, [router]);

  // No webview context menu (Reload, Inspect, Back, GTK's Insert Emoji): the app's own, in the app's language
  useEffect(() => {
    const onMenu = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      // Android: long-press is the system's text selection, not a menu
      if (document.documentElement.dataset.os === "android") return;
      e.preventDefault();
      if (!live.current) return;
      const field = target?.closest<HTMLElement>("input, textarea, [contenteditable='true']");
      if (field) { void popupEditMenu(live.current.menuText, hasFieldSelection(field)); return; }
      const data = dataTargetAt(target, network);
      if (data) void popupDataMenu(data, live.current.menuText, live.current.dataActions);
      else if (window.getSelection()?.toString()) void popupCopyMenu(live.current.menuText);
    };
    document.addEventListener("contextmenu", onMenu);
    return () => document.removeEventListener("contextmenu", onMenu);
  }, [network]);


  // Native apps do not reload: F5 / Ctrl+R would drop the analysis in memory
  useEffect(() => {
    if (process.env.NODE_ENV !== "production") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "F5" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "r")) e.preventDefault();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);

  /** The scan field of the current view (results have their own), else the Scan screen's. */
  const focusScanField = () => {
    setSettingsOpen(false);
    const field = () => document.querySelector<HTMLInputElement>("main input[type='text'], main input:not([type]), main textarea");
    const now = field();
    if (now && pathname === "/") {
      now.focus();
      now.select();
      return;
    }
    go("/");
    setTimeout(() => field()?.focus(), 150);
  };

  /** External link: a prompt first when it would tell a third party which txid or address is being looked at. */
  async function openOutside(url: string): Promise<void> {
    const own = (() => {
      try {
        return new URL(url).origin === new URL(config.explorerUrl || config.mempoolBaseUrl).origin && choiceIsOwn();
      } catch {
        return false;
      }
    })();
    if (urlRevealsData(url) && !own) {
      const host = new URL(url).host;
      const ok = await confirmDialog(
        t("native.leave.body", {
          host,
          defaultValue: "Opening this link in the browser tells {{host}} which transaction or address is being looked at, from your IP address. Continue?",
        }),
        t("native.leave.title", { defaultValue: "Open in the browser?" }),
      );
      if (!ok) return;
    }
    await openExternal(url);
  }

  const dataActions: DataMenuActions = {
    copy: (v) => void copyToClipboard(v),
    scan: (d) => {
      const h = d.kind === "txid" ? `tx=${d.value}` : `addr=${d.value}`;
      if (window.location.pathname === "/") setHash(h);
      else router.push(`/#${h}`);
    },
    graph: (txid) => router.push(`/graph/#txid=${txid}`),
    explorer: (d) => {
      const base = (config.explorerUrl || "https://mempool.space").replace(/\/+$/, "");
      void openOutside(`${base}/${d.kind === "txid" ? "tx" : "address"}/${d.value}`);
    },
  };
  useEffect(() => {
    live.current = { openOutside, navigate: (path) => {
        const u = new URL(path, window.location.href);
        // Same page: set the hash so hashchange listeners (scan, graph) load it
        if (u.pathname === window.location.pathname) window.location.hash = u.hash;
        else router.push(path);
      }, menuText: dataMenuText(t), dataActions };
  });

  // Android Back (hardware or gesture): close what is open, then go up, then to Scan, then leave
  const backState = useRef({ crumbs: [] as Crumb[], settingsOpen: false, aboutOpen: false });
  useEffect(() => {
    backState.current = { crumbs, settingsOpen, aboutOpen };
  });
  useEffect(() => {
    if (document.documentElement.dataset.os !== "android") return;
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void import("@tauri-apps/api/app").then(async ({ onBackButtonPress, exit }) => {
      const l = await onBackButtonPress(({ canGoBack }) => {
        const st = backState.current;
        // Any modal dialog: Escape on the top one closes it (all app dialogs close on Escape)
        const dialog = topModal();
        if (dialog) {
          dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          return;
        }
        // An open popover menu (Share, filters...): Escape closes it, like on a keyboard
        const menu = document.querySelector('[aria-expanded="true"][aria-haspopup]');
        if (menu) {
          menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
          return;
        }
        if (st.aboutOpen) return setAboutOpen(false);
        if (st.settingsOpen) return setSettingsOpen(false);
        if (st.crumbs.length > 1) {
          if (canGoBack) window.history.back();
          else go(st.crumbs[st.crumbs.length - 2]!.href!, { replace: true });
          return;
        }
        if (window.location.pathname !== "/") return go("/", { replace: true });
        void exit(0);
      });
      if (cancelled) void l.unregister();
      else unlisten = () => void l.unregister();
    }).catch(() => {});
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [go]);

  // Ctrl/Cmd+L or K: the scan field. Ctrl/Cmd+F: find in the page.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
      const k = e.key.toLowerCase();
      if (k === "l" || k === "k") {
        e.preventDefault();
        focusScanField();
      } else if (k === "f" && canFind()) {
        e.preventDefault();
        setFindOpen(true);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  });

  // The Scan screen's occasional support card opens the same sheet
  useEffect(() => {
    const open = () => setSupportOpen(true);
    window.addEventListener(OPEN_SUPPORT_EVENT, open);
    return () => window.removeEventListener(OPEN_SUPPORT_EVENT, open);
  }, []);

  // The connect sheet's "Turn on app lock" opens the settings, where the app lock lives
  useEffect(() => {
    const open = () => setSettingsOpen(true);
    window.addEventListener(OPEN_SETTINGS_EVENT, open);
    return () => window.removeEventListener(OPEN_SETTINGS_EVENT, open);
  }, []);

  const actions: MenuActions = {
    newScan: () => {
      go("/");
      requestAnimationFrame(() => document.querySelector<HTMLInputElement>("main input[type='text'], main input:not([type])")?.focus());
    },
    settings: () => setSettingsOpen(true),
    about: () => setAboutOpen(true),
    support: () => setSupportOpen(true),
    toggleSidebar: () => setSidebar((s) => !s),
    back: () => window.history.back(),
    forward: () => window.history.forward(),
    section: (i) => {
      const s = SECTIONS[i];
      if (s) go(s.href);
    },
    zoom: (dir) => void setNativeZoom(dir),
    open: (path) => go(path),
    website: () => void openExternal(WEBSITE),
    issue: () => void openExternal(`${REPO}/issues`),
    update: () => setSettingsOpen(true),
  };
  useNativeMenu(actions, updateOffer?.version ?? null);

  return (
    <div className={`native-shell h-full flex flex-col ${sidebar ? "" : "native-collapsed"}`}>
      <div className="flex-1 min-h-0 flex">
        <nav
          data-tauri-drag-region
          aria-label={t("common.mainNavigation", { defaultValue: "Main navigation" })}
          className={`native-sidebar ${sidebar ? "w-52" : "w-14"} shrink-0 hidden sm:flex flex-col border-r border-hairline bg-surface-1/60 py-3 transition-[width] duration-150`}
        >
          <div data-tauri-drag-region className={`flex items-center gap-2 px-4 pb-4 ${sidebar ? "" : "justify-center px-0"}`}>
            {/* eslint-disable-next-line @next/next/no-img-element -- static export, local SVG */}
            <img src="/icon.svg" alt="" width={22} height={22} className="rounded-md pointer-events-none" />
            {sidebar && (
              <span className="text-[14px] font-semibold tracking-tight text-foreground whitespace-nowrap">
                am-i.<span className="text-bitcoin">exposed</span>
              </span>
            )}
          </div>
          <ul className="space-y-0.5 px-2">
            {SECTIONS.map(({ href, icon: Icon, key, label }) => {
              const active = href === "/" ? pathname === "/" : isNavActive(href, pathname);
              return (
                <li key={href}>
                  <SidebarButton active={active && !settingsOpen} collapsed={!sidebar} onClick={() => go(href)} label={t(key, { defaultValue: label })}>
                    <Icon size={16} aria-hidden="true" />
                  </SidebarButton>
                </li>
              );
            })}
          </ul>
          {sidebar ? (
            <SidebarHistory onOpen={(type, input) => dataActions.scan({ kind: type, value: input })} />
          ) : (
            <div className="flex-1" />
          )}
          <ul className="space-y-0.5 px-2 pt-2">
            <li>
              <SidebarButton active={settingsOpen} collapsed={!sidebar} onClick={() => setSettingsOpen((o) => !o)} label={t("settings.title", { defaultValue: "Settings" })}>
                <Settings size={16} aria-hidden="true" />
              </SidebarButton>
            </li>
            <li>
              <SidebarButton active={supportOpen} collapsed={!sidebar} onClick={() => setSupportOpen(true)} label={t("native.support.nav", { defaultValue: "Support" })}>
                <Heart size={16} aria-hidden="true" className="text-bitcoin/80" />
              </SidebarButton>
            </li>
            <li>
              <SidebarButton active={false} collapsed={!sidebar} onClick={() => setAboutOpen(true)} label={t("native.nav.about", { defaultValue: "About" })}>
                <Info size={16} aria-hidden="true" />
              </SidebarButton>
            </li>
          </ul>
        </nav>

        <div className="flex-1 min-w-0 flex flex-col relative">
          <div data-print-hide data-tauri-drag-region className="native-titlebar h-11 shrink-0 flex items-center gap-1 px-3 border-b border-hairline">
            {crumbs.length > 1 && (
              <span className="sm:hidden -ml-2">
                <ToolbarButton touch label={t("native.toolbar.up", { defaultValue: "Up" })} onClick={() => (settingsOpen ? setSettingsOpen(false) : go(crumbs[crumbs.length - 2]!.href!))}>
                  <ChevronLeft size={22} aria-hidden="true" />
                </ToolbarButton>
              </span>
            )}
            <nav aria-label={t("native.crumb.label", { defaultValue: "Location" })} className="min-w-0 flex items-center gap-1 pl-1 text-[13px]">
              {crumbs.map((c, i) => (
                <span key={i} className={`min-w-0 items-center gap-1 ${i < crumbs.length - 1 ? "hidden sm:flex" : "flex"}`}>
                  {i > 0 && <ChevronRight size={13} className="shrink-0 text-faint hidden sm:block" aria-hidden="true" />}
                  {c.href ? (
                    <button type="button" onClick={() => go(c.href!)} className="truncate rounded px-1.5 py-0.5 text-muted hover:text-foreground hover:bg-surface-inset transition-colors">
                      {t(c.key, { defaultValue: c.label })}
                    </button>
                  ) : (
                    <span aria-current="page" className="truncate px-1.5 font-medium text-foreground">
                      {t(c.key, { defaultValue: c.label })}
                      {c.detail && <span className="num ml-1.5 font-normal text-muted">{c.detail}</span>}
                    </span>
                  )}
                </span>
              ))}
            </nav>
            <div className="ml-auto flex items-center gap-1">
              <PayjoinPill />
              <TorPill />
              {findOpen ? (
                <FindBar onClose={() => setFindOpen(false)} />
              ) : (
                findable && (
                  <ToolbarButton label={t("native.find.open", { defaultValue: "Find in page" })} shortcut="F" onClick={() => setFindOpen(true)}>
                    <Search size={15} aria-hidden="true" />
                  </ToolbarButton>
                )
              )}
            </div>
          </div>

          <UpdatePrompt />
          <UpdateBanner />
          <main ref={paneRef} id="main-content" className="native-pane flex-1 min-h-0 flex flex-col">
            {children}
          </main>

          {settingsOpen && <SettingsPane onClose={() => setSettingsOpen(false)} onSupport={() => setSupportOpen(true)} onAbout={() => setAboutOpen(true)} onLearn={() => go("/guide/")} />}
        </div>
      </div>

      <div data-print-hide className="hidden sm:block">
        <StatusBar onOpenSettings={() => setSettingsOpen(true)} update={updateOffer?.version ?? null} />
      </div>
      <nav aria-label={t("common.mainNavigation", { defaultValue: "Main navigation" })} className="native-tabbar sm:hidden shrink-0 grid grid-cols-5 border-t border-hairline bg-surface-1">
        {TABS.map(({ href, icon: Icon, key, label }) => {
          const active = !settingsOpen && (href === "/" ? pathname === "/" : isNavActive(href, pathname));
          return (
            <TabButton key={href} active={active} onClick={() => go(href, { replace: true })} label={t(key, { defaultValue: label })}>
              <Icon size={20} aria-hidden="true" />
            </TabButton>
          );
        })}
        <TabButton active={settingsOpen || isNavActive("/guide/", pathname)} onClick={() => setSettingsOpen(true)} label={t("common.more", { defaultValue: "More" })}>
          <span className="relative">
            <Menu size={20} aria-hidden="true" />
            {updateOffer && <UpdateDot className="absolute -top-0.5 -right-1" />}
          </span>
        </TabButton>
      </nav>
      {aboutOpen && (
        <AboutDialog
          onClose={() => setAboutOpen(false)}
          onSupport={() => {
            setAboutOpen(false);
            setSupportOpen(true);
          }}
        />
      )}
      {supportOpen && <SupportDialog onClose={() => setSupportOpen(false)} />}
    </div>
  );
}

function TabButton({ active, onClick, label, children }: { active: boolean; onClick: () => void; label: string; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      className={`flex flex-col items-center justify-center gap-1 pt-2 pb-1.5 text-[11px] ${active ? "text-foreground font-medium" : "text-muted"}`}
    >
      {/* Android-style active pill behind the icon */}
      <span className={`flex items-center justify-center h-7 w-14 rounded-full transition-colors duration-200 ${active ? "bg-bitcoin/15 text-bitcoin" : ""}`}>{children}</span>
      <span className="truncate max-w-full px-0.5 tracking-tight">{label}</span>
    </button>
  );
}

const noSubscribe = () => () => {};

const VIEW_PARAMS = ["tx", "txid", "addr", "check", "xpub", "psbt"];
function viewKey(hash: string): string {
  const p = new URLSearchParams(hash.replace(/^#/, ""));
  return VIEW_PARAMS.map((k) => p.get(k) ?? "").join("|");
}

function choiceIsOwn(): boolean {
  return savedSetup().server !== "public";
}

interface DataMenuText { copy: string; copyUri: string; scan: string; graph: string; explorer: string; cut: string; paste: string; selectAll: string }
interface DataMenuActions {
  copy: (value: string) => void;
  scan: (d: DataTarget) => void;
  graph: (txid: string) => void;
  explorer: (d: DataTarget) => void;
}

function dataMenuText(t: (k: string, o: { defaultValue: string }) => string): DataMenuText {
  return {
    copy: t("native.ctx.copy", { defaultValue: "Copy" }),
    copyUri: t("native.ctx.copyUri", { defaultValue: "Copy as bitcoin: URI" }),
    scan: t("native.ctx.scan", { defaultValue: "Scan" }),
    graph: t("native.ctx.graph", { defaultValue: "Open in Graph" }),
    explorer: t("native.ctx.explorer", { defaultValue: "Open in Explorer" }),
    cut: t("native.ctx.cut", { defaultValue: "Cut" }),
    paste: t("native.ctx.paste", { defaultValue: "Paste" }),
    selectAll: t("native.ctx.selectAll", { defaultValue: "Select all" }),
  };
}

/** Right-click on a txid or address: the actions for that value, as a native menu. */
async function popupDataMenu(d: DataTarget, text: DataMenuText, act: DataMenuActions): Promise<void> {
  const { Menu, MenuItem, PredefinedMenuItem } = await import("@tauri-apps/api/menu");
  const item = (label: string, action: () => void) => MenuItem.new({ text: label, action });
  const items = [
    await item(text.copy, () => act.copy(d.value)),
    ...(d.kind === "address" ? [await item(text.copyUri, () => act.copy(`bitcoin:${d.value}`))] : []),
    await PredefinedMenuItem.new({ item: "Separator" }),
    await item(text.scan, () => act.scan(d)),
    ...(d.kind === "txid" ? [await item(text.graph, () => act.graph(d.value))] : []),
    await item(text.explorer, () => act.explorer(d)),
  ];
  const menu = await Menu.new({ items });
  await menu.popup();
}

type WindowWithFind = Window & { find?: (text: string, caseSensitive?: boolean, backwards?: boolean, wrap?: boolean) => boolean };
function canFind(): boolean {
  return typeof window !== "undefined" && typeof (window as WindowWithFind).find === "function";
}

/** In-page find (webviews have no find bar): Enter next, Shift+Enter previous, Escape closes. */
function FindBar({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const [q, setQ] = useState("");
  const [miss, setMiss] = useState(false);
  const run = (backwards: boolean) => {
    if (!q) return;
    setMiss(!(window as WindowWithFind).find?.(q, false, backwards, true));
  };
  return (
    <div className="flex items-center gap-1">
      <input
        autoFocus
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setMiss(false);
        }}
        onKeyDown={(e) => {
          if (e.key === "Enter") run(e.shiftKey);
          if (e.key === "Escape") onClose();
        }}
        placeholder={t("native.find.placeholder", { defaultValue: "Find in page" })}
        aria-label={t("native.find.placeholder", { defaultValue: "Find in page" })}
        spellCheck={false}
        className={`w-56 h-7 rounded-md border bg-surface-inset px-2 text-[13px] text-foreground ${miss ? "border-severity-high/60" : "border-card-border"}`}
      />
      <ToolbarButton label={t("common.close", { defaultValue: "Close" })} onClick={onClose}>
        <X size={14} aria-hidden="true" />
      </ToolbarButton>
    </div>
  );
}

async function popupCopyMenu(text: DataMenuText): Promise<void> {
  const { Menu, PredefinedMenuItem } = await import("@tauri-apps/api/menu");
  const menu = await Menu.new({ items: [await PredefinedMenuItem.new({ item: "Copy", text: text.copy })] });
  await menu.popup();
}

/** Selected text inside a field (number inputs have no selection range: none) */
function hasFieldSelection(field: HTMLElement): boolean {
  if (field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) {
    try { return field.selectionStart !== null && field.selectionStart !== field.selectionEnd; } catch { return false; }
  }
  return !!window.getSelection()?.toString();
}

/** Right-click in a text field: the edit actions in the app's language (Cut and Copy only with a selection). */
async function popupEditMenu(text: DataMenuText, selected: boolean): Promise<void> {
  const { Menu, PredefinedMenuItem } = await import("@tauri-apps/api/menu");
  const items = [
    ...(selected ? [await PredefinedMenuItem.new({ item: "Cut", text: text.cut }), await PredefinedMenuItem.new({ item: "Copy", text: text.copy })] : []),
    await PredefinedMenuItem.new({ item: "Paste", text: text.paste }),
    await PredefinedMenuItem.new({ item: "Separator" }),
    await PredefinedMenuItem.new({ item: "SelectAll", text: text.selectAll }),
  ];
  const menu = await Menu.new({ items });
  await menu.popup();
}

function SidebarButton({ active, collapsed, onClick, label, children }: { active: boolean; collapsed: boolean; onClick: () => void; label: string; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      title={collapsed ? label : undefined}
      aria-label={collapsed ? label : undefined}
      className={`w-full flex items-center gap-2.5 rounded-md px-2.5 py-1.5 text-[13px] transition-colors ${collapsed ? "justify-center" : ""} ${
        active ? "bg-bitcoin/12 text-foreground" : "text-muted hover:bg-surface-inset hover:text-foreground"
      }`}
    >
      <span className={active ? "text-bitcoin" : ""}>{children}</span>
      {!collapsed && <span className="truncate">{label}</span>}
    </button>
  );
}

/** `touch`: the phone app bar's 44px tap target */
/**
 * Built-in Tor state in the phone's top bar (desktop has it in the status bar): connecting
 * with its progress, not connected, or connected. While not connected a tap opens the Tor
 * screen at once.
 */
function TorPill() {
  const { t } = useTranslation();
  const tor = useTorStatus();
  if (!tor) return null;
  const base = "sm:hidden inline-flex items-center gap-1.5 h-7 rounded-full border px-2.5 text-xs font-medium num";
  if (tor.ready) {
    return (
      <span role="status" title={t("native.tor.pillReadyTitle", { defaultValue: "Connected through the built-in Tor" })} className={`${base} border-severity-good/30 bg-severity-good/10 text-severity-good`}>
        <Shield size={13} aria-hidden="true" />
        Tor
      </span>
    );
  }
  const failed = Boolean(tor.error);
  return (
    <button
      type="button"
      onClick={torScreenRequest.ask}
      aria-live="polite"
      className={`${base} cursor-pointer ${failed ? "border-severity-high/40 bg-severity-high/10 text-severity-high" : "border-severity-medium/40 bg-severity-medium/10 text-severity-medium"}`}
    >
      <span className={`size-1.5 rounded-full ${failed ? "bg-severity-high" : "bg-severity-medium motion-safe:animate-pulse"}`} aria-hidden="true" />
      {failed
        ? t("native.tor.statusError", { defaultValue: "Tor not connected" })
        : t("native.tor.statusConnecting", { progress: Math.round(tor.progress), defaultValue: "Tor {{progress}}%" })}
    </button>
  );
}

/**
 * The app's own window frame on desktop (decorations off, tauri.conf.json): window buttons
 * at the top right (Linux, Windows; macOS keeps its native ones, phones have none, CSS),
 * above every screen including the lock and Tor screens, and a drag strip along the top
 * edge while a full-window dialog covers the top bar (the bar itself is the drag region).
 */
export function WindowChrome() {
  return (
    <>
      <div data-tauri-drag-region aria-hidden="true" className="native-drag-strip fixed inset-x-0 top-0 h-9 z-[1100]" />
      <WindowControls />
    </>
  );
}

function WindowControls() {
  const { t } = useTranslation();
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    let off: (() => void) | undefined;
    let gone = false;
    void import("@tauri-apps/api/window").then(async ({ getCurrentWindow }) => {
      const w = getCurrentWindow();
      const sync = async () => setMaximized(await w.isMaximized());
      await sync();
      const unlisten = await w.onResized(() => void sync());
      if (gone) unlisten();
      else off = unlisten;
    });
    return () => {
      gone = true;
      off?.();
    };
  }, []);
  const act = (fn: "minimize" | "toggleMaximize" | "close") => () =>
    void import("@tauri-apps/api/window").then(({ getCurrentWindow }) => getCurrentWindow()[fn]());
  const base = "h-11 w-11 inline-flex items-center justify-center text-muted transition-colors duration-150";
  const minimize = t("native.window.minimize", { defaultValue: "Minimize" });
  const maximize = maximized ? t("native.window.restore", { defaultValue: "Restore" }) : t("native.window.maximize", { defaultValue: "Maximize" });
  const close = t("native.window.close", { defaultValue: "Close" });
  return (
    <div className="native-window-controls fixed top-0 right-0 z-[1101] items-stretch">
      <button type="button" onClick={act("minimize")} aria-label={minimize} title={minimize} className={`${base} hover:bg-surface-inset hover:text-foreground`}>
        <Minus size={15} aria-hidden="true" />
      </button>
      <button type="button" onClick={act("toggleMaximize")} aria-label={maximize} title={maximize} className={`${base} hover:bg-surface-inset hover:text-foreground`}>
        {maximized ? <Copy size={13} className="-scale-x-100" aria-hidden="true" /> : <Square size={12} aria-hidden="true" />}
      </button>
      <button type="button" onClick={act("close")} aria-label={close} title={close} className={`${base} hover:bg-severity-critical hover:text-white`}>
        <X size={16} aria-hidden="true" />
      </button>
    </div>
  );
}

function ToolbarButton({ label, onClick, shortcut, touch = false, children }: { label: string; onClick: () => void; shortcut?: string; touch?: boolean; children: ReactNode }) {
  // Tooltip shows the keyboard shortcut (Cmd on macOS, Ctrl elsewhere)
  const keys = shortcut && (typeof navigator !== "undefined" && detectOs(navigator.userAgent) === "macos" ? `\u2318${shortcut}` : `Ctrl+${shortcut}`);
  return (
    <button
      type="button"
      onClick={onClick}
      aria-label={label}
      title={keys ? `${label} (${keys})` : label}
      className={`inline-flex ${touch ? "size-11 rounded-full text-foreground" : "size-7 rounded-md text-muted"} items-center justify-center hover:bg-surface-inset hover:text-foreground transition-colors`}
    >
      {children}
    </button>
  );
}

function StatusBar({ onOpenSettings, update }: { onOpenSettings: () => void; update: string | null }) {
  const { t } = useTranslation();
  const { network } = useNetwork();
  const tip = useChainTip();
  const setup = useSavedSetup();
  const tor = useTorStatus();
  const backend =
    tor && !tor.ready
      ? tor.error
        ? { label: t("native.tor.statusError", { defaultValue: "Tor not connected" }), dot: "bg-severity-high", title: tor.error }
        : { label: t("native.tor.statusConnecting", { progress: tor.progress, defaultValue: "Tor {{progress}}%" }), dot: "bg-severity-medium" }
      : setup === null
        ? { label: t("native.status.noBackend", { defaultValue: "No backend" }), dot: "bg-muted" }
        : {
            label:
              setup.server === "mempool"
                ? t("native.status.ownNode", { defaultValue: "Own node" })
                : setup.server === "electrum"
                  ? t("native.status.electrum", { defaultValue: "Own Electrum" })
                  : "mempool.space",
            dot: setup.server === "public" && setup.route === "direct" ? "bg-severity-medium" : "bg-severity-good",
          };
  return (
    <footer className="native-statusbar h-[26px] shrink-0 flex items-center gap-4 px-3 border-t border-hairline bg-surface-1/60 text-[11px] text-muted">
      <button type="button" onClick={onOpenSettings} title={"title" in backend ? backend.title : undefined} className="flex items-center gap-1.5 hover:text-foreground transition-colors">
        <span className={`size-1.5 rounded-full ${backend.dot}`} aria-hidden="true" />
        {backend.label}
      </button>
      <span>{NETWORK_CONFIG[network].label}</span>
      {tip !== null && (
        <span className="num">
          {t("native.status.block", { height: tip.toLocaleString(), defaultValue: "Block {{height}}" })}
        </span>
      )}
      {/* Any server through Tor, built-in or external */}
      {setup && setup.route !== "direct" && <span>{t("native.status.tor", { defaultValue: "Tor" })}</span>}
      {update ? (
        <button
          type="button"
          onClick={onOpenSettings}
          title={t("native.updates.button", { version: update, defaultValue: "Update to {{version}}" })}
          className="ml-auto num flex items-center gap-1.5 hover:text-foreground transition-colors"
        >
          <UpdateDot />
          v{process.env.NEXT_PUBLIC_APP_VERSION}
        </button>
      ) : (
        <span className="ml-auto num">v{process.env.NEXT_PUBLIC_APP_VERSION}</span>
      )}
    </footer>
  );
}

/** Settings group: an eyebrow over its rows; hidden when none of its rows applies on this device. */
function SettingsGroup({ title, children, className = "" }: { title: string; children: ReactNode; className?: string }) {
  return (
    <section className={`space-y-2 has-[>div:empty]:hidden ${className}`}>
      <h3 className="px-1 text-[11px] font-medium uppercase tracking-wider text-faint">{title}</h3>
      <div className="space-y-2">{children}</div>
    </section>
  );
}

function SettingsPane({ onClose, onSupport, onAbout, onLearn }: { onClose: () => void; onSupport: () => void; onAbout: () => void; onLearn: () => void }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  useModal(ref, true, onClose);
  const row = "w-full flex items-center gap-3 rounded-xl border border-card-border bg-surface-inset/60 px-4 min-h-[52px] text-left cursor-pointer";
  return (
    <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={t("settings.title", { defaultValue: "Settings" })} className="absolute inset-0 top-11 z-50 bg-background native-pane">
      <div className="max-w-xl mx-auto px-4 sm:px-6 py-5 sm:py-6 space-y-7">
        {/* Phones: the app bar already shows the title and Up */}
        <div className="hidden sm:flex items-center justify-between">
          <h2 className="text-base font-semibold text-foreground">{t("settings.title", { defaultValue: "Settings" })}</h2>
          <button type="button" onClick={onClose} aria-label={t("common.close", { defaultValue: "Close" })} className="inline-flex size-7 items-center justify-center rounded-md text-muted hover:bg-surface-inset hover:text-foreground">
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        {/* Where lookups go: the setting that matters most, first */}
        <SettingsGroup title={t("native.settings.groupConnection", { defaultValue: "Connection" })}>
          <NativeBackendSettings />
        </SettingsGroup>
        <SettingsGroup title={t("native.settings.groupPrivacy", { defaultValue: "Privacy and security" })}>
          <AppLockSettings />
          <PrivacyScreenSetting />
          <ClipboardClearSetting />
        </SettingsGroup>
        <SettingsGroup title={t("native.settings.groupSystem", { defaultValue: "System" })}>
          <BitcoinHandlerSetting />
          <WalletWatchSettings />
          <UpdatesSetting />
        </SettingsGroup>
        <SettingsGroup title={t("native.settings.groupGeneral", { defaultValue: "General" })}>
          {/* The settings shared with the website, as one card like the rows above */}
          <div className="rounded-xl border border-card-border bg-surface-inset/60 p-4 space-y-4">
            <Suspense fallback={<div className="h-48" aria-busy="true" />}>
              <SettingsBody onClose={onClose} />
            </Suspense>
          </div>
        </SettingsGroup>
        {/* Phones have no sidebar: Support and About live here */}
        <SettingsGroup title={t("native.nav.about", { defaultValue: "About" })} className="sm:hidden">
          <button type="button" data-testid="more-learn" onClick={onLearn} className={row}>
            <BookOpen size={18} className="shrink-0 text-muted" aria-hidden="true" />
            <span className="flex-1 text-sm text-foreground">{t("native.nav.learn", { defaultValue: "Learn" })}</span>
            <ChevronRight size={16} className="text-muted" aria-hidden="true" />
          </button>
          <button type="button" onClick={onSupport} className={row}>
            <Heart size={18} className="shrink-0 text-bitcoin" aria-hidden="true" />
            <span className="flex-1 text-sm text-foreground">{t("native.support.row", { defaultValue: "Support am-i.exposed" })}</span>
            <ChevronRight size={16} className="text-muted" aria-hidden="true" />
          </button>
          <button type="button" onClick={onAbout} className={row}>
            <Info size={18} className="shrink-0 text-muted" aria-hidden="true" />
            <span className="flex-1 text-sm text-foreground">{t("native.menu.about", { defaultValue: "About am-i.exposed" })}</span>
            <span className="num text-xs text-muted">v{process.env.NEXT_PUBLIC_APP_VERSION}</span>
            <ChevronRight size={16} className="text-muted" aria-hidden="true" />
          </button>
        </SettingsGroup>
        <SettingsGroup title={t("native.settings.groupData", { defaultValue: "Data on this device" })}>
          <WipeButton />
        </SettingsGroup>
      </div>
    </div>
  );
}

function AboutDialog({ onClose, onSupport }: { onClose: () => void; onSupport: () => void }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useModal(ref, true, onClose);
  // 44px rows on touch screens, plain text links on desktop
  const link = "inline-flex items-center min-h-11 sm:min-h-0 text-sm text-bitcoin hover:underline";
  return (
    <div className="fixed inset-0 z-[250] flex items-center justify-center bg-background/70 backdrop-blur-sm p-4" onClick={onClose}>
      <div
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
        className="glass rounded-2xl border border-card-border w-full max-w-sm p-6 text-center space-y-3 shadow-lg"
      >
        {/* eslint-disable-next-line @next/next/no-img-element -- static export, local SVG */}
        <img src="/icon.svg" alt="" width={72} height={72} className="mx-auto rounded-2xl" />
        <h2 id={titleId} className="text-lg font-semibold text-foreground">
          am-i.<span className="text-bitcoin">exposed</span>
        </h2>
        <p className="num text-xs text-muted">v{process.env.NEXT_PUBLIC_APP_VERSION}</p>
        <p className="text-sm text-muted">{t("common.tagline", { defaultValue: "Your privacy. Diagnosed." })}</p>
        <p className="text-sm text-muted">
          {t("common.by", { defaultValue: "by" })} Copexit &amp; Arkad
        </p>
        <div className="flex flex-col items-center sm:gap-1.5 pt-2">
          <a href={WEBSITE} className={link}>am-i.exposed</a>
          <a href={REPO} className={link}>{t("native.about.source", { defaultValue: "Source code (MIT license)" })}</a>
          <a href="https://am-i.exposed/install/" className={link}>{t("native.about.otherDevices", { defaultValue: "Get the app for another device" })}</a>
        </div>
        <button type="button" onClick={onSupport} className="mt-3 w-full inline-flex items-center justify-center gap-2 rounded-lg px-4 min-h-[44px] text-sm font-medium bg-bitcoin/10 text-bitcoin border border-bitcoin/30 hover:bg-bitcoin/15">
          <Heart size={15} aria-hidden="true" />
          {t("native.support.button", { defaultValue: "Support the project" })}
        </button>
        <button type="button" onClick={onClose} className="w-full rounded-lg px-4 min-h-[44px] text-sm bg-surface-inset hover:bg-surface-inset/70 text-foreground">
          {t("common.close", { defaultValue: "Close" })}
        </button>
      </div>
    </div>
  );
}

/**
 * Tip jar of the apps: opened only by the user (sidebar, Settings, About, Help
 * menu), never by itself. Bitcoin or Lightning through the project's coinos page.
 */
function SupportDialog({ onClose }: { onClose: () => void }) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const sheet = useRef<(() => void) | null>(null);
  // Every way out slides the sheet down first; it calls onClose when done
  const close = () => (sheet.current ?? onClose)();
  useModal(ref, true, close);
  return (
    <div className="fixed inset-0 z-[260] flex items-end sm:items-center justify-center bg-background/70 backdrop-blur-sm sm:p-4 native-safe-top" onClick={close}>
      <SheetPanel
        ref={ref}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onClick={(e) => e.stopPropagation()}
        onDismiss={onClose}
        closeRef={sheet}
        className="glass w-full sm:max-w-sm rounded-t-2xl sm:rounded-2xl border border-card-border shadow-lg max-h-[90dvh] flex flex-col"
        header={<div className="h-3 sm:h-0" />}
      >
        <div className="min-h-0 overflow-y-auto px-6 pt-2 sm:pt-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:pb-6 space-y-4">
        <div className="text-center space-y-1.5">
          <span className="mx-auto grid place-items-center size-11 rounded-full bg-bitcoin/15 text-bitcoin" aria-hidden="true">
            <Heart size={20} />
          </span>
          <h2 id={titleId} className="text-lg font-semibold text-foreground">
            {t("native.support.title", { defaultValue: "Support am-i.exposed" })}
          </h2>
          <p className="text-sm text-muted leading-relaxed">
            {t("native.support.body", {
              defaultValue: "Free and open source, with no ads, accounts or tracking. Tips pay for development and the entity data. Any amount helps.",
            })}
          </p>
        </div>
        <TipDetails />
        {/* A phone cannot scan its own screen: one tap to the payment page (Lightning or on-chain) */}
        <a
          href={COINOS_PAY_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center justify-center gap-2 w-full rounded-lg px-4 min-h-[48px] text-sm font-semibold bg-bitcoin text-black hover:bg-bitcoin/90"
        >
          <Heart size={15} aria-hidden="true" />
          {t("native.support.open", { defaultValue: "Open the tip page" })}
        </a>
        <button type="button" onClick={close} className="w-full rounded-lg px-4 min-h-[44px] text-sm bg-surface-inset hover:bg-surface-inset/70 text-foreground">
          {t("native.support.later", { defaultValue: "Maybe later" })}
        </button>
        </div>
      </SheetPanel>
    </div>
  );
}
