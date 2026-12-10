import type { Metadata } from "next";
import { BreadcrumbJsonLd } from "@/components/BreadcrumbJsonLd";
import { faqEntries } from "@/data/faq";
// Build time only (server component): the JSON-LD carries the same English text the page shows
import en from "../../../public/locales/en/common.json";

export const metadata: Metadata = {
  title: "FAQ - Bitcoin Privacy Questions Answered | am-i.exposed",
  description:
    "Answers to common Bitcoin privacy questions. Is Bitcoin traceable? What is CoinJoin? How does privacy scoring work? How does the watch-only wallet work?",
  keywords: [
    "bitcoin privacy FAQ",
    "is bitcoin traceable",
    "bitcoin CoinJoin explained",
    "bitcoin dust attack",
    "bitcoin address reuse",
    "OXT alternative",
    "KYCP alternative",
    "bitcoin chain analysis",
  ],
  alternates: {
    canonical: "https://am-i.exposed/faq/",
  },
  openGraph: {
    title: "FAQ - Bitcoin Privacy Questions Answered | am-i.exposed",
    description:
      "Answers to common Bitcoin privacy questions. Is Bitcoin traceable? What is CoinJoin? How does privacy scoring work? How does the watch-only wallet work?",
    url: "https://am-i.exposed/faq/",
    type: "article",
    siteName: "am-i.exposed",
    locale: "en_US",
  },
  twitter: {
    card: "summary_large_image",
    title: "FAQ - Bitcoin Privacy Questions Answered | am-i.exposed",
    description:
      "Answers to common Bitcoin privacy questions. Is Bitcoin traceable? What is CoinJoin? How does privacy scoring work? How does the watch-only wallet work?",
  },
};

export default function FaqLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <>
      <BreadcrumbJsonLd name="FAQ" path="/faq/" />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: JSON.stringify({
            "@context": "https://schema.org",
            "@type": "FAQPage",
            mainEntity: faqEntries(en).map((item) => ({
              "@type": "Question",
              name: item.q,
              acceptedAnswer: {
                "@type": "Answer",
                text: item.a,
              },
            })),
          }),
        }}
      />
      {children}
    </>
  );
}
