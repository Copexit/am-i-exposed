import type { Metadata } from "next";
import { BreadcrumbJsonLd } from "@/components/BreadcrumbJsonLd";

const TITLE = "Install am-i.exposed - Desktop, Android, Umbrel and StartOS";
const DESCRIPTION =
  "Download the am-i.exposed Bitcoin privacy scanner and watch-only wallet for Linux, Windows, macOS and Android, or install it on your Umbrel or StartOS node. Verifiable releases, no accounts, no telemetry.";

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  keywords: [
    "am-i.exposed download",
    "bitcoin privacy app",
    "bitcoin privacy scanner desktop",
    "bitcoin privacy android apk",
    "am-i.exposed umbrel app",
    "am-i.exposed startos app",
    "mempool self-host guide",
    "bitcoin node privacy setup",
  ],
  alternates: {
    canonical: "https://am-i.exposed/install/",
  },
  openGraph: {
    title: TITLE,
    description: DESCRIPTION,
    url: "https://am-i.exposed/install/",
    type: "website",
    siteName: "am-i.exposed",
    locale: "en_US",
  },
  twitter: {
    card: "summary_large_image",
    title: TITLE,
    description: DESCRIPTION,
  },
};

export default function InstallLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <BreadcrumbJsonLd name="Install" path="/install/" />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify({
            "@context": "https://schema.org",
            "@type": "SoftwareApplication",
            name: "am-i.exposed",
            applicationCategory: "FinanceApplication",
            operatingSystem: "Linux, Windows, macOS, Android, Umbrel, StartOS",
            url: "https://am-i.exposed/install/",
            license: "https://opensource.org/licenses/MIT",
            offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
          }),
        }}
      />
      {children}
    </>
  );
}
