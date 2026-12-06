import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import Backend from "i18next-http-backend";
// English minus the result-view strings (findings, remediation): those are not in any
// prerendered page, so they load after first paint (loadLateStrings). Split at build
// time by the loader rules in next.config.ts; outside Turbopack (tests) both are the full file.
import enCommon from "../../../public/locales/en/common.json?core";
// Inlined per module, not imported: Turbopack folds the env check here, so web builds drop native branches
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

const SUPPORTED_LANGUAGES = ["en", "es", "pt", "de", "fr", "pl"] as const;
export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

const LANGUAGE_STORAGE_KEY = "ami-language";

export const LANGUAGE_OPTIONS: {
  code: SupportedLanguage;
  flag: string;
  label: string;
}[] = [
  { code: "en", flag: "\u{1F1EC}\u{1F1E7}", label: "EN" },
  { code: "es", flag: "\u{1F1EA}\u{1F1F8}", label: "ES" },
  { code: "pt", flag: "\u{1F1E7}\u{1F1F7}", label: "PT" },
  { code: "de", flag: "\u{1F1E9}\u{1F1EA}", label: "DE" },
  { code: "fr", flag: "\u{1F1EB}\u{1F1F7}", label: "FR" },
  { code: "pl", flag: "\u{1F1F5}\u{1F1F1}", label: "PL" }
];

// Detect preferred language from localStorage/navigator, but don't apply it
// during init. We force "en" at init time so the first client render matches the
// server-rendered HTML (which always uses English defaults). The I18nProvider
// applies the detected language after hydration via useEffect.
function detectPreferredLanguage(): SupportedLanguage {
  if (typeof window === "undefined") return "en";
  try {
    const stored = localStorage.getItem(LANGUAGE_STORAGE_KEY);
    if (stored && SUPPORTED_LANGUAGES.includes(stored as SupportedLanguage)) {
      return stored as SupportedLanguage;
    }
  } catch { /* localStorage unavailable */ }
  // The first of the system's preferred languages that the app has (Android: the system list)
  const prefs = navigator.languages?.length ? navigator.languages : [navigator.language];
  const match = prefs.map((l) => l?.split("-")[0]).find((l) => SUPPORTED_LANGUAGES.includes(l as SupportedLanguage));
  return (match as SupportedLanguage | undefined) ?? "en";
}

export { detectPreferredLanguage };

// Fire-and-forget: i18next logs init failures; English is bundled.
void i18n
  .use(Backend)
  .use(initReactI18next)
  .init({
    lng: "en", // Always start with English; provider switches after hydration
    supportedLngs: [...SUPPORTED_LANGUAGES],
    fallbackLng: "en",
    load: "languageOnly",
    defaultNS: "common",
    ns: ["common"],
    // Bundle English translations so t() returns correct values synchronously
    // during SSR and first render, preventing hydration mismatches.
    // Other languages are still loaded async via the HTTP backend.
    resources: {
      en: { common: enCommon },
    },
    partialBundledLanguages: true,
    backend: {
      loadPath: "/locales/{{lng}}/{{ns}}.json",
    },
    interpolation: {
      escapeValue: false,
    },
    react: {
      useSuspense: false,
      // Re-render when the late English strings are added
      bindI18nStore: "added",
    },
  });

// Persist language choice to localStorage (replaces LanguageDetector caching)
i18n.on("languageChanged", (lng) => {
  try {
    const [base = lng] = lng.split("-");
    localStorage.setItem(LANGUAGE_STORAGE_KEY, base);
  } catch { /* localStorage unavailable */ }
});

/**
 * Native apps: a key with a `<key>_native` variant shows that text instead
 * ("on this device" rather than "in your browser"). Applied to every bundle as
 * it loads, so call sites stay unchanged.
 */
export function nativeOverrides(bundle: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(bundle)) {
    if (k.endsWith("_native") && typeof v === "string") out[k.slice(0, -"_native".length)] = v;
  }
  return out;
}

const applyNative = (lng: string) => {
  const bundle = i18n.getResourceBundle(lng, "common") as Record<string, unknown> | undefined;
  if (bundle) i18n.addResources(lng, "common", nativeOverrides(bundle));
};
if (IS_NATIVE) {
  applyNative("en");
  i18n.on("loaded", (loaded: Record<string, unknown>) => Object.keys(loaded).forEach(applyNative));
}

let late: Promise<void> | null = null;
/** Adds the English strings left out of the startup bundle (once; later calls share it). */
export function loadLateStrings(): Promise<void> {
  late ??= import("../../../public/locales/en/common.json?late").then(({ default: strings }) => {
    i18n.addResourceBundle("en", "common", strings, true, false);
    if (IS_NATIVE) applyNative("en");
  }, () => { late = null; });
  return late;
}

export default i18n;
