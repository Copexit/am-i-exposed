import { HDKey } from "@scure/bip32";
import { walletKey } from "@/lib/wallet/psbt-builder";
import type { MigrationRow } from "../plan";
import type { MigrationPlan } from "../wave";

const MASTER = HDKey.fromMasterSeed(new Uint8Array(32).fill(6));
const a = MASTER.derive("m/84'/1'/0'");
export const DEST_TPUB = new HDKey({ versions: { public: 0x043587cf, private: 0x04358394 }, publicKey: a.publicKey!, chainCode: a.chainCode!, depth: 3, index: a.index, parentFingerprint: a.parentFingerprint }).publicExtendedKey;
export const DEST = walletKey(DEST_TPUB, "p2wpkh");

export function plan(rows: MigrationRow[], extra: Partial<MigrationPlan> = {}): MigrationPlan {
  return { v: 1, sourceId: "src", network: "signet", destInput: DEST_TPUB, destScriptType: "p2wpkh", windowDays: 30, createdTip: 1000, endHeight: 1000 + 30 * 144, mode: "app", nextIndex: 0, rows, ...extra };
}
