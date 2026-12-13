import type { Metadata } from "next";
import { BreadcrumbJsonLd } from "@/components/BreadcrumbJsonLd";

const TITLE = "Watch-only Bitcoin Wallet | am-i.exposed";
const DESCRIPTION =
  "A watch-only Bitcoin wallet with a privacy grade: balance, coins, receiving (with Payjoin) and sending through your hardware wallet. Keys never leave your device.";

export const metadata: Metadata = {
  title: TITLE,
  description: DESCRIPTION,
  keywords: ["watch-only bitcoin wallet", "bitcoin privacy wallet", "xpub wallet", "hardware wallet companion", "payjoin wallet"],
  alternates: { canonical: "https://am-i.exposed/wallets/" },
  openGraph: { title: TITLE, description: DESCRIPTION, url: "https://am-i.exposed/wallets/", type: "website", siteName: "am-i.exposed", locale: "en_US" },
  twitter: { card: "summary_large_image", title: TITLE, description: DESCRIPTION },
};

export default function WalletsLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <BreadcrumbJsonLd name="Wallets" path="/wallets/" />
      {children}
    </>
  );
}
