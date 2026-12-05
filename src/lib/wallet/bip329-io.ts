import { saveBlob } from "@/lib/download";
import { MAX_FILE_BYTES, parseBip329, serializeBip329, type Bip329ParseResult, type Bip329Record } from "./bip329";

/** Read a BIP329 file: null when it is larger than MAX_FILE_BYTES. */
export async function readBip329File(file: File): Promise<Bip329ParseResult | null> {
  if (file.size > MAX_FILE_BYTES) return null;
  return parseBip329(await file.text());
}

/** Download records as a BIP329 .jsonl file. */
export function downloadBip329(records: readonly Bip329Record[], filename: string) {
  void saveBlob(filename, new Blob([serializeBip329(records)], { type: "application/jsonl" }));
}
