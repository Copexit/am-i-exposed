import { accountPathOf, deriveOneAddress, type ParsedXpub, type ScriptType } from "@/lib/bitcoin/descriptor";
import type { BitcoinNetwork } from "@/lib/bitcoin/networks";

export interface ConfirmInfo {
  scriptType: ScriptType;
  /** Descriptor or wallet-JSON origin, 8 lowercase hex. */
  fingerprint: string | null;
  /** null when the key depth does not allow a guess: the field must ask. */
  accountPath: string | null;
  pathGuessed: boolean;
  keyNetwork: "mainnet" | "testnet";
  networkMismatch: boolean;
  /** Receive chain index 0 (chain 1 for a change-only descriptor). */
  firstAddress: string;
}

export function describeImport(parsed: ParsedXpub, appNetwork: BitcoinNetwork): ConfirmInfo {
  return {
    scriptType: parsed.scriptType,
    fingerprint: parsed.fingerprint ?? null,
    accountPath: accountPathOf(parsed) ?? null,
    pathGuessed: !parsed.origin,
    keyNetwork: parsed.network,
    networkMismatch: (parsed.network === "mainnet") !== (appNetwork === "mainnet"),
    firstAddress: deriveOneAddress(parsed, parsed.singleChain === 1 ? 1 : 0, 0).address,
  };
}
