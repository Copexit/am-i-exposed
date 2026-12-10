import type { Metadata } from "next";
import { BreadcrumbJsonLd } from "@/components/BreadcrumbJsonLd";

const FAQ_ITEMS = [
  {
    q: "Is my Bitcoin transaction traceable?",
    a: "Most Bitcoin transactions are partially traceable. Chain analysis firms use heuristics like common-input-ownership, change detection, and address reuse to trace fund flows. am-i.exposed runs 33 of these heuristics client-side to show you exactly what surveillance firms can infer about your transactions.",
  },
  {
    q: "Can Bitcoin be traced back to me?",
    a: "Bitcoin is pseudonymous, not anonymous. If any address you control has ever been linked to your identity - through an exchange, a merchant, or public posting - chain analysis can follow the trail to your other addresses. The more you reuse addresses and make round-amount payments, the easier it is.",
  },
  {
    q: "How can I check my Bitcoin privacy?",
    a: "Paste your Bitcoin address or transaction ID into am-i.exposed. The tool analyzes it using 33 heuristics - the same techniques chain analysis firms use - and gives you a privacy score from 0 to 100 with a letter grade (A+ to F) and specific actionable findings. Everything runs in your browser with no tracking.",
  },
  {
    q: "Is am-i.exposed safe to use?",
    a: "All analysis runs client-side in your browser. There is no server, no accounts, no cookies, and no tracking. However, your browser makes API requests to mempool.space to fetch blockchain data, which means their servers can see your IP and queries. For maximum privacy, use Tor Browser or connect your own node.",
  },
  {
    q: "What happened to OXT.me and KYCP.org?",
    a: "OXT.me and KYCP.org went offline in April 2024 following the arrest of the Samourai Wallet developers. OXT was the gold standard for Boltzmann entropy analysis. KYCP made CoinJoin privacy assessment accessible to ordinary users. am-i.exposed was created to fill the gap left by these tools.",
  },
  {
    q: "Does CoinJoin improve Bitcoin privacy?",
    a: "Yes. CoinJoin is the most effective technique for improving on-chain privacy. It breaks the common-input-ownership heuristic by combining inputs from multiple independent participants. Whirlpool and WabiSabi CoinJoin transactions regularly score A+ on am-i.exposed.",
  },
  {
    q: "What is a Bitcoin dust attack?",
    a: "A dust attack sends tiny amounts of Bitcoin (dust) to your addresses. If you later spend that dust alongside your other UTXOs, you link those addresses together - giving the attacker a map of your wallet. am-i.exposed detects dust outputs and warns you not to spend them.",
  },
  {
    q: "Why is address reuse bad for Bitcoin privacy?",
    a: "Address reuse creates deterministic, irrefutable links between all transactions using that address. It carries the harshest penalty in privacy scoring. Most modern wallets generate a new address for each receive to avoid this. If you are reusing addresses, switch to a wallet that supports HD key derivation.",
  },
  {
    q: "What is change detection in Bitcoin?",
    a: "Most Bitcoin transactions produce a change output - the leftover coins returned to the sender. Chain analysis firms identify change outputs using heuristics: address type matching, round payment amounts, value disparity, and unnecessary inputs. When change is identified, the payment amount and direction are revealed. Using CoinJoin or avoiding round-amount payments makes change detection harder.",
  },
  {
    q: "How does Bitcoin privacy scoring work?",
    a: "Every analysis starts from a base score of 70. Each of the 33 heuristics applies a positive or negative modifier based on what it detects. The sum is clamped to 0-100. Only CoinJoin participation, Taproot usage, and high entropy can raise the score. Everything else can only lower it. Grades: A+ (90-100), B (75-89), C (50-74), D (25-49), F (0-24).",
  },
  {
    q: "Can I use am-i.exposed with Tor?",
    a: "Yes. When you use Tor Browser, am-i.exposed auto-detects it and routes API requests through the mempool.space .onion endpoint. This hides which addresses you are querying from mempool.space. For even stronger privacy, connect your own mempool instance via the Setup Guide.",
  },
  {
    q: "What is the Common Input Ownership Heuristic?",
    a: "If a Bitcoin transaction spends multiple inputs, all inputs are assumed to belong to the same entity. This is the foundational clustering heuristic used by chain surveillance firms like Chainalysis and Elliptic to link addresses together. CoinJoin is the primary way to break this assumption.",
  },
  {
    q: "Does am-i.exposed store my data?",
    a: "No data is sent to any server beyond the mempool.space API for blockchain data. Fetched data is stored locally in your browser (IndexedDB) to avoid repeated requests, which further improves both privacy and performance of analysis. This cache can be cleared or disabled from Settings at any time. No analytics, no cookies, no tracking.",
  },
  {
    q: "Can am-i.exposed be used as a Bitcoin wallet?",
    a: "Yes, as a watch-only wallet. Paste or scan an xpub, a single-sig descriptor or a wallet export (Coldcard generic JSON, Sparrow, Bitcoin Core descriptors, or a BC-UR or BBQr QR code from a hardware wallet) to see the balance, every coin, BIP329 labels and a privacy audit of the whole wallet. The Coin Selection Advisor picks the coins, Create transaction builds an unsigned PSBT, your hardware wallet signs it (QR code, file, or USB in the desktop app), and the signed transaction can be broadcast or paid by Payjoin (BIP77). Watch-only means only public keys are ever loaded: private keys and seed phrases are never entered or stored, so am-i.exposed cannot spend on its own. Multisig wallets are not supported yet.",
  },
  {
    q: "What leaves my device when I use a watch-only wallet?",
    a: "The wallet's addresses. The addresses are derived from the xpub on your device, and each one is looked up on the configured backend: mempool.space by default, or your own node if one is set in Settings (a mempool instance, or an Electrum server in the desktop and Android apps). That backend sees your IP address together with every address it is asked about, so it can link them as one wallet; Tor hides the IP, not the link. The xpub itself is never sent anywhere. Saved wallets, labels and cached data stay in this browser (or the app), and the optional wallet lock encrypts saved xpubs with a password. A signed transaction is sent only when you choose to broadcast it, to the same backend.",
  },
  {
    q: "Which hardware wallets work with the watch-only wallet?",
    a: "Any single-sig signer that reads PSBTs. To import: an animated QR code (BBQr from a Coldcard Q, BC-UR from Keystone, Passport, Jade or SeedSigner), a wallet export file (Coldcard generic JSON, Sparrow, Bitcoin Core descriptors) or a pasted xpub or descriptor. To sign: the unsigned PSBT goes out as an animated QR code, a .psbt file (for example on a Coldcard Mk4 SD card) or base64 text, and the signed copy comes back the same way and is checked against what you reviewed. The desktop app also signs over USB with Ledger, Coldcard, Trezor, KeepKey, BitBox02 and Specter-DIY.",
  },
  {
    q: "Is it safe to spend from the website?",
    a: "Your keys stay on the hardware wallet, so a web page cannot sign anything by itself. A tampered page could still show a wrong recipient or change address, so always check the amount and the address on the device screen before signing; the change carries derivation data, so the device can confirm it belongs to your wallet. The hosted site (am-i.exposed) loads its code from the web on every visit and, unless you point it to your own node, queries mempool.space. For spending, the desktop or Android app (releases with published SHA-256 hashes) or a self-hosted copy on Umbrel or StartOS is safer: the code comes from a release you installed and, on a node, the lookups stay on your own server.",
  },
];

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
            mainEntity: FAQ_ITEMS.map((item) => ({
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
