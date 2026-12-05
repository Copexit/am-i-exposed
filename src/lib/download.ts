import { IS_NATIVE, nativeSaveFile } from "@/lib/platform";

/**
 * Save a file: a native save dialog in the apps (webviews can drop <a download>),
 * a browser download on the web.
 */
export async function saveBlob(filename: string, blob: Blob): Promise<boolean> {
  if (IS_NATIVE) return nativeSaveFile(filename, new Uint8Array(await blob.arrayBuffer()));
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  // Firefox starts the download after click() returns: revoke later
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

/**
 * Save a JSON string as a file. Resolves false when the user cancels the
 * native save dialog; rejects when the file cannot be written.
 */
export function downloadJson(filename: string, json: string): Promise<boolean> {
  return saveBlob(filename, new Blob([json], { type: "application/json" }));
}
