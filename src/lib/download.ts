import { IS_NATIVE, nativeSaveFile } from "@/lib/platform";

/**
 * Save a file: a native save dialog in the apps (webviews can drop <a download>),
 * a browser download on the web.
 */
export async function saveBlob(filename: string, blob: Blob): Promise<void> {
  if (IS_NATIVE) {
    await nativeSaveFile(filename, new Uint8Array(await blob.arrayBuffer()));
    return;
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // Firefox starts the download after click() returns: revoke later
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Save a JSON string as a file. */
export function downloadJson(filename: string, json: string): void {
  void saveBlob(filename, new Blob([json], { type: "application/json" }));
}
