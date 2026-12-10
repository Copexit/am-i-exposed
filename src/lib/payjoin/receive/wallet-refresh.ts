/**
 * The loaded wallet's refresh for its receive sessions (registerReceiveWallet): a fresh
 * quickRefresh of its own addresses, then every saved coin phase 1 did not verify
 * (verifyCoins), so a coin spent since the scan is never offered to a sender. Plus the
 * wallet key (with a remembered fingerprint for a bare xpub) and the frozen coins (BIP329 output records with spendable: false).
 * Own addresses only, never a txid lookup; null on another network or any failure.
 */
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import type { MempoolUtxo } from "@/lib/api/types";
import type { ScriptType } from "@/lib/bitcoin/descriptor";
import type { BitcoinNetwork, NetworkConfig } from "@/lib/bitcoin/networks";
import type { Bip329Record } from "@/lib/wallet/bip329";
import type { WalletKey } from "@/lib/wallet/psbt-builder";

export type ReceiveWalletData = { utxos: MempoolUtxo[]; infos: WalletAddressInfo[]; key: WalletKey; frozen: ReadonlySet<string> };

/** A bare xpub's key with the fingerprint remembered for it (as Create transaction remembers it): the signer needs one. */
const withFingerprint = (key: WalletKey, remembered: () => string | null): WalletKey =>
  key.fingerprint ? key : { ...key, fingerprint: remembered() };

export function receiveWalletRefresh(o: {
  query: string; scriptType: ScriptType; network: BitcoinNetwork; config: NetworkConfig; gapLimit: number | null;
  /** The view's data as it is now (read at each refresh) */
  current: () => { infos: readonly WalletAddressInfo[]; labels: readonly Bip329Record[] };
  /** A bare xpub's fingerprint as remembered for Create transaction (useBookmarks rememberedFingerprint): src/lib stays framework-free */
  rememberedFingerprint?: () => string | null;
}): (network: BitcoinNetwork) => Promise<ReceiveWalletData | null> {
  return async (network) => {
    // The wallet's data is for the view's network: a session of another network gets nothing
    if (network !== o.network) return null;
    try {
      const [
        { quickRefresh, verifyCoins, REFRESH_WINDOW }, { walletChains }, { parseXpub }, { createApiClient, isLocalApi }, { walletKey },
        { lastUsedIndex, SNAPSHOT_VERSION },
      ] = await Promise.all([
        import("@/lib/wallet/refresh"), import("@/lib/wallet/scan"), import("@/lib/bitcoin/descriptor"), import("@/lib/api/client"),
        import("@/lib/wallet/psbt-builder"), import("@/lib/wallet/saved-wallets"),
      ]);
      const { infos, labels } = o.current();
      const parsed = parseXpub(o.query, o.scriptType);
      const local = isLocalApi(o.config.mempoolBaseUrl);
      const api = createApiClient(o.config, undefined, { fresh: true });
      const snap = {
        v: SNAPSHOT_VERSION, scannedAt: 0, fullScanAt: 0, gapLimit: o.gapLimit ?? REFRESH_WINDOW, tipHeight: null,
        scriptType: parsed.scriptType, lastUsed: lastUsedIndex(infos), infos: [...infos], traces: [], labels: [],
      };
      // ponytail: no tip height, so only unconfirmed txs are refetched (not shallow ones); coin status comes from the backend anyway
      const r = await quickRefresh(snap, parsed, walletChains(parsed), api, async () => null, { local });
      const fresh = r.pending.length > 0 ? await verifyCoins(r.infos, r.pending, api, { local }, () => {}) : r.infos;
      return {
        infos: fresh,
        utxos: fresh.flatMap((i) => i.utxos),
        key: withFingerprint(walletKey(o.query, o.scriptType), () => o.rememberedFingerprint?.() ?? null),
        frozen: new Set(labels.filter((l) => l.type === "output" && l.spendable === false).map((l) => l.ref)),
      };
    } catch {
      return null;
    }
  };
}
