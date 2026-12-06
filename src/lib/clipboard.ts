import { CLIPBOARD_CLEAR_KEY, hapticTick, scheduleClipboardClear } from "@/lib/platform";
// Inlined per module, not imported: Turbopack folds the env check here, so web builds drop native branches
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

const CLEAR_AFTER_MS = 60_000;

/**
 * Apps, with the setting on: an address, txid or xpub just copied is cleared from the
 * clipboard after 60 s, unless something else was copied meanwhile.
 */
async function maybeScheduleClear(text: string): Promise<void> {
  if (!IS_NATIVE) return;
  try {
    if (localStorage.getItem(CLIPBOARD_CLEAR_KEY) !== "1") return;
  } catch {
    return;
  }
  const { cleanInput, detectInputType } = await import("@/lib/analysis/detect-input");
  const kind = detectInputType(cleanInput(text));
  if (kind === "address" || kind === "txid" || kind === "xpub") scheduleClipboardClear(text, CLEAR_AFTER_MS);
}

/**
 * Copy text to clipboard with fallback for HTTP environments.
 * navigator.clipboard.writeText() requires a secure context (HTTPS).
 * Falls back to legacy document.execCommand("copy") for HTTP (Umbrel/Start9).
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  if (navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      hapticTick();
      void maybeScheduleClear(text).catch(() => {});
      return true;
    } catch {
      // Secure context may still throw - fall through to legacy
    }
  }

  // Fallback for HTTP environments
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  try {
    const ok = document.execCommand("copy");
    if (ok) void maybeScheduleClear(text).catch(() => {});
    return ok;
  } catch {
    return false;
  } finally {
    document.body.removeChild(textarea);
  }
}
