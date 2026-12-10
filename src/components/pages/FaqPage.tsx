"use client";

import { useState } from "react";
import { ChevronDown, Search } from "lucide-react";
import { PageShell } from "@/components/PageShell";
import { PageCta } from "@/components/PageCta";
import { KnowledgeTabBar } from "@/components/KnowledgeTabBar";
import { useTranslation } from "react-i18next";
import { AnimatePresence, motion } from "motion/react";

const FAQ_ITEMS = [
  {
    id: "traceable",
    qKey: "faq.q_traceable",
    aKey: "faq.a_traceable",
  },
  {
    id: "traced-to-me",
    qKey: "faq.q_traced_to_me",
    aKey: "faq.a_traced_to_me",
  },
  {
    id: "check-privacy",
    qKey: "faq.q_check_privacy",
    aKey: "faq.a_check_privacy",
  },
  {
    id: "safe",
    qKey: "faq.q_safe",
    aKey: "faq.a_safe",
  },
  {
    id: "oxt-kycp",
    qKey: "faq.q_oxt_kycp",
    aKey: "faq.a_oxt_kycp",
  },
  {
    id: "coinjoin",
    qKey: "faq.q_coinjoin",
    aKey: "faq.a_coinjoin",
  },
  {
    id: "dust-attack",
    qKey: "faq.q_dust_attack",
    aKey: "faq.a_dust_attack",
  },
  {
    id: "address-reuse",
    qKey: "faq.q_address_reuse",
    aKey: "faq.a_address_reuse",
  },
  {
    id: "change-detection",
    qKey: "faq.q_change_detection",
    aKey: "faq.a_change_detection",
  },
  {
    id: "scoring",
    qKey: "faq.q_scoring",
    aKey: "faq.a_scoring",
  },
  {
    id: "tor",
    qKey: "faq.q_tor",
    aKey: "faq.a_tor",
  },
  {
    id: "cioh",
    qKey: "faq.q_cioh",
    aKey: "faq.a_cioh",
  },
  {
    id: "data",
    qKey: "faq.q_data",
    aKey: "faq.a_data",
  },
  {
    id: "payjoin-send",
    qKey: "faq.q_payjoin_send",
    aKey: "faq.a_payjoin_send",
  },
  {
    id: "usb-signing",
    qKey: "faq.q_usb_signing",
    aKey: "faq.a_usb_signing",
  },
  {
    id: "watch-only",
    qKey: "faq.q_watch_only",
    aKey: "faq.a_watch_only",
  },
  {
    id: "wallet-data",
    qKey: "faq.q_wallet_data",
    aKey: "faq.a_wallet_data",
  },
  {
    id: "hw-wallets",
    qKey: "faq.q_hw_wallets",
    aKey: "faq.a_hw_wallets",
  },
  {
    id: "spend-safety",
    qKey: "faq.q_spend_safety",
    aKey: "faq.a_spend_safety",
  },
];

const DEFAULTS: Record<string, string> = {
  "faq.q_traceable": "Is my Bitcoin transaction traceable?",
  "faq.a_traceable": "Most Bitcoin transactions are partially traceable. Chain analysis firms use heuristics like common-input-ownership, change detection, and address reuse to trace fund flows. am-i.exposed runs 33 of these heuristics client-side to show you exactly what surveillance firms can infer about your transactions.",
  "faq.q_traced_to_me": "Can Bitcoin be traced back to me?",
  "faq.a_traced_to_me": "Bitcoin is pseudonymous, not anonymous. If any address you control has ever been linked to your identity - through an exchange, a merchant, or public posting - chain analysis can follow the trail to your other addresses. The more you reuse addresses and make round-amount payments, the easier it is.",
  "faq.q_check_privacy": "How can I check my Bitcoin privacy?",
  "faq.a_check_privacy": "Paste your Bitcoin address or transaction ID into am-i.exposed. The tool analyzes it using 33 heuristics - the same techniques chain analysis firms use - and gives you a privacy score from 0 to 100 with a letter grade (A+ to F) and specific actionable findings. Everything runs in your browser with no tracking.",
  "faq.q_safe": "Is am-i.exposed safe to use?",
  "faq.a_safe": "All analysis runs client-side in your browser. There is no server, no accounts, no cookies, and no tracking. However, your browser makes API requests to mempool.space to fetch blockchain data, which means their servers can see your IP and queries. For maximum privacy, use Tor Browser or connect your own node.",
  "faq.q_oxt_kycp": "What happened to OXT.me and KYCP.org?",
  "faq.a_oxt_kycp": "OXT.me and KYCP.org went offline in April 2024 following the arrest of the Samourai Wallet developers. OXT was the gold standard for Boltzmann entropy analysis. KYCP made CoinJoin privacy assessment accessible to ordinary users. am-i.exposed was created to fill the gap left by these tools.",
  "faq.q_coinjoin": "Does CoinJoin improve Bitcoin privacy?",
  "faq.a_coinjoin": "Yes. CoinJoin is the most effective technique for improving on-chain privacy. It breaks the common-input-ownership heuristic by combining inputs from multiple independent participants. Whirlpool and WabiSabi CoinJoin transactions regularly score A+ on am-i.exposed.",
  "faq.q_dust_attack": "What is a Bitcoin dust attack?",
  "faq.a_dust_attack": "A dust attack sends tiny amounts of Bitcoin (dust) to your addresses. If you later spend that dust alongside your other UTXOs, you link those addresses together - giving the attacker a map of your wallet. am-i.exposed detects dust outputs and warns you not to spend them.",
  "faq.q_address_reuse": "Why is address reuse bad for Bitcoin privacy?",
  "faq.a_address_reuse": "Address reuse creates deterministic, irrefutable links between all transactions using that address. It carries the harshest penalty in privacy scoring. Most modern wallets generate a new address for each receive to avoid this. If you are reusing addresses, switch to a wallet that supports HD key derivation.",
  "faq.q_change_detection": "What is the change detection heuristic?",
  "faq.a_change_detection": "When you send Bitcoin, the leftover amount (change) is sent back to your own wallet. Chain analysis firms use several techniques to identify which output is the change: (1) Address type mismatch - if inputs are all bc1q but one output is a different type, the matching output is likely change. (2) Round amounts - a round payment (e.g. 0.01 BTC) next to a non-round output reveals which is the payment and which is change. (3) Unnecessary inputs - spending more inputs than needed can expose your wallet's total balance. (4) Peel chains - repeated small payments from a single source create a traceable chain of decreasing outputs. (5) nLockTime and nVersion fingerprinting - different wallets sign with different version values, so if the change output was created by a different wallet than the payment output, the mismatch reveals which is change. (6) Output ordering (BIP 69) - some wallets used to place change in a fixed position, making it trivially identifiable. (7) Script type mismatch - paying from native SegWit to a multisig address makes the type difference obvious. Change detection combined with address reuse are the two most devastating heuristics for privacy - together they allow an observer to trace the full flow of funds. To protect yourself: use a wallet that sends change to the same address type (Sparrow, Ashigaru), avoid round payment amounts, use coin control to select specific UTXOs, and consider Stonewall or PayJoin transactions which break the change heuristic entirely.",
  "faq.q_scoring": "How does Bitcoin privacy scoring work?",
  "faq.a_scoring": "Every analysis starts from a base score of 70. Each of the 33 heuristics applies a positive or negative modifier based on what it detects. The sum is clamped to 0-100. Only CoinJoin participation, Taproot usage, and high entropy can raise the score. Everything else can only lower it. Grades: A+ (90-100), B (75-89), C (50-74), D (25-49), F (0-24).",
  "faq.q_tor": "Can I use am-i.exposed with Tor?",
  "faq.a_tor": "Yes. When you use Tor Browser, am-i.exposed auto-detects it and routes API requests through the mempool.space .onion endpoint. This hides which addresses you are querying from mempool.space. For even stronger privacy, connect your own mempool instance via the Setup Guide.",
  "faq.q_cioh": "What is the Common Input Ownership Heuristic?",
  "faq.a_cioh": "If a Bitcoin transaction spends multiple inputs, all inputs are assumed to belong to the same entity. This is the foundational clustering heuristic used by chain surveillance firms like Chainalysis and Elliptic to link addresses together. CoinJoin is the primary way to break this assumption.",
  "faq.q_data": "Does am-i.exposed store my data?",
  "faq.a_data": "No data is sent to any server beyond the mempool.space API for blockchain data. Two optional checks run only when clicked: Chainalysis screening and the CoinJoin services check (Wabisator), both through a relay or Tor so your IP address is not shared. Fetched data is stored locally in your browser (IndexedDB) to avoid repeated requests, which further improves both privacy and performance of analysis. This cache can be cleared or disabled from Settings at any time. No analytics, no cookies, no tracking. The Observatory's P2P markets data (RoboSats, Mostro relays, HodlHodl) also goes through the relay or Tor, and the requests carry nothing about you.",
  "faq.q_payjoin_send": "How does Payjoin sending work?",
  "faq.a_payjoin_send": "Payjoin lets the recipient add one of their own coins to your payment, so the transaction no longer looks like one person spending their coins together. In a wallet with a pasted payment link that contains a Payjoin (BIP77) request, am-i.exposed first builds a normal payment (the original), which you sign on your device. The recipient answers through an encrypted relay with a changed version that includes their coin, and you sign that one too: two signatures in total. Nothing is broadcast until you have checked the second version. Your hardware wallet must be able to sign it: Ledger, Coldcard, Jade, KeepKey and Sparrow or other software are supported; Keystone, Passport and SeedSigner are unverified (a note is shown); Trezor and BitBox02 are blocked because they refuse inputs that are not their own. If the recipient does not answer or the request expires, you can send the original payment normally. The session is stored on this device, so closing the page does not lose it, and your keys and xpub are never part of it.",
  "faq.q_usb_signing": "Can I sign with a USB hardware wallet?",
  "faq.a_usb_signing": "Yes, in the desktop app (Linux, Windows, macOS). In Create transaction, the Device (USB) tab lists the connected hardware wallet, checks that its master fingerprint matches the wallet, and sends the transaction to it to sign; the signed copy is then checked against what you reviewed, as with a QR code or file. Supported: Ledger (with its Bitcoin app open), Coldcard, Trezor, KeepKey, BitBox02 (confirm the pairing code shown next to it) and Specter-DIY. Trezor Model T and Safe sign with the PIN entered on the device; a Trezor One or KeepKey that needs a PIN matrix or a passphrase from the computer shows \"locked\" and is not supported yet. Jade signs by QR code or file: its unlock would contact the Blockstream PIN server outside the app's proxy and Tor. The transaction goes only to the device, unless you choose to broadcast it. On Linux the device needs udev rules first: see the HWI project's udev folder (github.com/bitcoin-core/HWI, hwilib/udev). The website and the Android app use QR codes and files instead.",
  "faq.q_watch_only": "Can am-i.exposed be used as a Bitcoin wallet?",
  "faq.a_watch_only": "Yes, as a watch-only wallet. Paste or scan an xpub, a single-sig descriptor or a wallet export (Coldcard generic JSON, Sparrow, Bitcoin Core descriptors, or a BC-UR or BBQr QR code from a hardware wallet) to see the balance, every coin, BIP329 labels and a privacy audit of the whole wallet. The Coin Selection Advisor picks the coins, Create transaction builds an unsigned PSBT, your hardware wallet signs it (QR code, file, or USB in the desktop app), and the signed transaction can be broadcast or paid by Payjoin (BIP77). Watch-only means only public keys are ever loaded: private keys and seed phrases are never entered or stored, so am-i.exposed cannot spend on its own. Multisig wallets are not supported yet.",
  "faq.q_wallet_data": "What leaves my device when I use a watch-only wallet?",
  "faq.a_wallet_data": "The wallet's addresses. The addresses are derived from the xpub on your device, and each one is looked up on the configured backend: mempool.space by default, or your own node if one is set in Settings (a mempool instance, or an Electrum server in the desktop and Android apps). That backend sees your IP address together with every address it is asked about, so it can link them as one wallet; Tor hides the IP, not the link. The xpub itself is never sent anywhere. Saved wallets, labels and cached data stay in this browser (or the app), and the optional wallet lock encrypts saved xpubs with a password. A signed transaction is sent only when you choose to broadcast it, to the same backend.",
  "faq.q_hw_wallets": "Which hardware wallets work with the watch-only wallet?",
  "faq.a_hw_wallets": "Any single-sig signer that reads PSBTs. To import: an animated QR code (BBQr from a Coldcard Q, BC-UR from Keystone, Passport, Jade or SeedSigner), a wallet export file (Coldcard generic JSON, Sparrow, Bitcoin Core descriptors) or a pasted xpub or descriptor. To sign: the unsigned PSBT goes out as an animated QR code, a .psbt file (for example on a Coldcard Mk4 SD card) or base64 text, and the signed copy comes back the same way and is checked against what you reviewed. The desktop app also signs over USB with Ledger, Coldcard, Trezor, KeepKey, BitBox02 and Specter-DIY.",
  "faq.q_spend_safety": "Is it safe to spend from the website?",
  "faq.a_spend_safety": "Your keys stay on the hardware wallet, so a web page cannot sign anything by itself. A tampered page could still show a wrong recipient or change address, so always check the amount and the address on the device screen before signing; the change carries derivation data, so the device can confirm it belongs to your wallet. The hosted site (am-i.exposed) loads its code from the web on every visit and, unless you point it to your own node, queries mempool.space. For spending, the desktop or Android app (releases with published SHA-256 hashes) or a self-hosted copy on Umbrel or StartOS is safer: the code comes from a release you installed and, on a node, the lookups stay on your own server.",
};

export function FaqPage() {
  const { t } = useTranslation();
  const [open, setOpen] = useState<string | null>(null);
  const [search, setSearch] = useState("");

  const toggle = (id: string) => setOpen((prev) => (prev === id ? null : id));

  const filteredItems = search.trim()
    ? FAQ_ITEMS.filter((item) => {
        const q = search.toLowerCase();
        const question = t(item.qKey, { defaultValue: DEFAULTS[item.qKey] }).toLowerCase();
        const answer = t(item.aKey, { defaultValue: DEFAULTS[item.aKey] }).toLowerCase();
        return question.includes(q) || answer.includes(q);
      })
    : FAQ_ITEMS;

  return (
    <PageShell>
        <KnowledgeTabBar />

        {/* Title */}
        <div className="space-y-3">
          <h1 className="text-3xl sm:text-4xl font-bold tracking-tight text-foreground">
            {t("faq.title", { defaultValue: "Frequently Asked Questions" })}
          </h1>
          <p className="text-muted text-lg leading-relaxed max-w-2xl">
            {t("faq.subtitle", { defaultValue: "Common questions about Bitcoin privacy and how am-i.exposed works." })}
          </p>
        </div>

        {/* Search box */}
        <div className="relative">
          <Search size={16} aria-hidden="true" className="absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
          <input
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("faq.searchPlaceholder", { defaultValue: "Search questions..." })}
            className={`w-full pl-9 ${search ? "pr-24" : "pr-4"} py-2.5 rounded-lg bg-surface-inset border border-card-border text-sm text-foreground placeholder:text-muted/70 focus:outline-none focus:border-bitcoin/50 transition-colors`}
            aria-label={t("faq.searchLabel", { defaultValue: "Search FAQ" })}
          />
          {search && (
            <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted">
              {filteredItems.length} {t("faq.results", { defaultValue: "results" })}
            </span>
          )}
        </div>

        {/* FAQ accordion */}
        <div className="space-y-3">
          {filteredItems.map((item) => (
            <div
              key={item.id}
              id={item.id}
              className="rounded-xl border border-card-border bg-surface-elevated/50 overflow-hidden"
            >
              <button
                id={`faq-trigger-${item.id}`}
                onClick={() => toggle(item.id)}
                aria-expanded={open === item.id}
                aria-controls={`faq-panel-${item.id}`}
                className="w-full flex items-center justify-between gap-4 px-5 py-4 text-left cursor-pointer min-h-[44px] rounded-lg hover:bg-surface-elevated transition-colors"
              >
                <span className="text-sm font-medium text-foreground leading-relaxed">
                  {t(item.qKey, { defaultValue: DEFAULTS[item.qKey] })}
                </span>
                <ChevronDown
                  size={16}
                  className={`shrink-0 text-muted transition-transform duration-200 ${open === item.id ? "rotate-180" : ""}`}
                />
              </button>
              <AnimatePresence>
                {open === item.id && (
                  <motion.div
                    initial={{ height: 0, opacity: 0 }}
                    animate={{ height: "auto", opacity: 1 }}
                    exit={{ height: 0, opacity: 0 }}
                    transition={{ duration: 0.2 }}
                    className="overflow-hidden"
                  >
                    <div id={`faq-panel-${item.id}`} role="region" aria-labelledby={`faq-trigger-${item.id}`} className="px-5 pb-4 text-sm text-muted leading-relaxed space-y-3">
                      {t(item.aKey, { defaultValue: DEFAULTS[item.aKey] }).split("\n\n").map((para: string, i: number) => (
                        <p key={i}>{para}</p>
                      ))}
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          ))}
        </div>

        <PageCta
          text={t("faq.cta", { defaultValue: "Still have questions? Check the methodology or scan a transaction to see for yourself." })}
          scanLabel={t("faq.scanNow", { defaultValue: "Scan now" })}
        />
    </PageShell>
  );
}
