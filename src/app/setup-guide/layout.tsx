import type { Metadata } from "next";

// Moved to /install/: the page only redirects, so search engines follow the canonical and drop it.
export const metadata: Metadata = {
  title: "Install am-i.exposed",
  alternates: { canonical: "https://am-i.exposed/install/" },
  robots: { index: false, follow: true },
};

export default function SetupGuideLayout({ children }: { children: React.ReactNode }) {
  return children;
}
