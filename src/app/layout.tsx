import type { Metadata, Viewport } from "next";
import { Geist, Geist_Mono } from "next/font/google";
import { NetworkProvider } from "@/context/NetworkContext";
import { SkipLink } from "@/components/chrome/SkipLink";
import { I18nProvider } from "@/lib/i18n/I18nProvider";
import { LangAttributeSync } from "@/lib/i18n/LangAttributeSync";
import { DARK_COLORS, LIGHT_COLORS } from "@/lib/palette";
import { AppShell } from "@/components/chrome/AppShell";
import { NATIVE_PREPAINT } from "@/lib/platform";
import "./globals.css";
// Inlined per module, not imported: Turbopack folds the env check here, so web builds drop native branches
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

const geistSans = Geist({
  variable: "--font-geist-sans",
  subsets: ["latin"],
});

const geistMono = Geist_Mono({
  variable: "--font-geist-mono",
  subsets: ["latin"],
});

// Native: draw under the system bars (Android edge to edge); the shell pads with safe-area insets
export const viewport: Viewport = IS_NATIVE ? { width: "device-width", initialScale: 1, viewportFit: "cover" } : { width: "device-width", initialScale: 1 };

export const metadata: Metadata = {
  metadataBase: new URL("https://am-i.exposed"),
  title: "am-i.exposed - Bitcoin Privacy Scanner and Watch-only Wallet",
  description:
    "Bitcoin privacy scanner and watch-only wallet. Paste an address, txid or xpub for a privacy score, or watch a wallet and build PSBTs for your hardware wallet. Client-side, no tracking.",
  keywords: [
    "bitcoin transaction privacy",
    "check bitcoin privacy",
    "bitcoin address reuse",
    "bitcoin privacy score",
    "bitcoin privacy checker",
    "is my bitcoin transaction traceable",
    "bitcoin chain analysis",
    "bitcoin privacy tool",
    "bitcoin watch-only wallet",
  ],
  alternates: {
    canonical: "https://am-i.exposed/",
  },
  openGraph: {
    title: "am-i.exposed - Bitcoin Privacy Scanner and Watch-only Wallet",
    description:
      "Bitcoin privacy scanner and watch-only wallet. Paste an address, txid or xpub for a privacy score, or watch a wallet and build PSBTs for your hardware wallet. Client-side, no tracking.",
    url: "https://am-i.exposed/",
    siteName: "am-i.exposed",
    type: "website",
    locale: "en_US",
  },
  twitter: {
    card: "summary_large_image",
    title: "am-i.exposed - Bitcoin Privacy Scanner and Watch-only Wallet",
    description:
      "Bitcoin privacy scanner and watch-only wallet. Paste an address, txid or xpub for a privacy score, or watch a wallet and build PSBTs for your hardware wallet. Client-side, no tracking.",
  },
  icons: {
    icon: [
      { url: "/icon.svg", type: "image/svg+xml" },
      { url: "/icon-192.png", sizes: "192x192", type: "image/png" },
    ],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180" }],
  },
  applicationName: "am-i.exposed",
  manifest: "/manifest.json",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning {...(IS_NATIVE ? { "data-native": "" } : {})}>
      <head>
        {/* Native: the CSP comes from src-tauri/tauri.conf.json (Tauri adds the inline script hashes) */}
        {!IS_NATIVE && (
          <meta
            httpEquiv="Content-Security-Policy"
            content="default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self' https: http://*.onion http://localhost:* http://127.0.0.1:* http://*.local:*; img-src 'self' data:; worker-src 'self'; base-uri 'self'; form-action 'self'; object-src 'none'"
          />
        )}
        <meta name="referrer" content="no-referrer" />
        {IS_NATIVE && <script dangerouslySetInnerHTML={{ __html: NATIVE_PREPAINT }} />}
        <meta name="theme-color" content={DARK_COLORS.background} id="meta-theme-color" />
        {/* Pre-paint theme (mirrors useTheme): stored "light"/"dark", else the OS preference. */}
        <script dangerouslySetInnerHTML={{ __html: `(function(){try{var s=localStorage.getItem("ami-theme");if(s==="light"||(s!=="dark"&&typeof matchMedia==="function"&&matchMedia("(prefers-color-scheme: light)").matches)){document.documentElement.dataset.theme="light";var m=document.getElementById("meta-theme-color");if(m)m.content="${LIGHT_COLORS.background}"}}catch(e){}})()` }} />
      </head>
      <body
        className={`${geistSans.variable} ${geistMono.variable} antialiased min-h-screen flex flex-col`}
      >
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: JSON.stringify({
              "@context": "https://schema.org",
              "@type": "WebApplication",
              name: "am-i.exposed",
              url: "https://am-i.exposed/",
              description:
                "Free, client-side Bitcoin privacy scanner and watch-only wallet. Get a privacy score and actionable findings for any address, transaction or xpub, and build PSBTs from a watch-only wallet to sign on a hardware wallet.",
              applicationCategory: "FinanceApplication",
              operatingSystem: "Any",
              browserRequirements: "Requires a modern web browser",
              offers: {
                "@type": "Offer",
                price: "0",
                priceCurrency: "USD",
              },
              author: {
                "@type": "Organization",
                name: "Copexit",
                url: "https://github.com/Copexit",
              },
              datePublished: "2025-04-01",
              dateModified: "2026-12-10",
              screenshot: "https://am-i.exposed/opengraph-image",
              featureList: [
                "34 Bitcoin privacy heuristics",
                "Transaction and address analysis",
                "CoinJoin detection (Whirlpool, WabiSabi, JoinMarket)",
                "Boltzmann entropy estimation",
                "Wallet fingerprinting",
                "Watch-only wallet: xpub, descriptor or hardware wallet export; balance, coins, BIP329 labels",
                "Coin selection and PSBT creation, signed on a hardware wallet by QR code, file or USB (desktop app)",
                "Payjoin sending (BIP77)",
                "100% client-side analysis",
                "No tracking or data collection",
                "PWA - works offline",
                "6 languages supported",
              ],
            }),
          }}
        />
        <I18nProvider>
          <SkipLink />
          <LangAttributeSync />
          <NetworkProvider>
            <AppShell>{children}</AppShell>
          </NetworkProvider>
        </I18nProvider>
      </body>
    </html>
  );
}
