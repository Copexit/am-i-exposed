"use client";

import { useCallback, useMemo, useReducer, useSyncExternalStore } from "react";
import { parsePayjoinClaim, withoutPj, type PayjoinClaim } from "@/lib/view/payjoin-claim";

const subscribe = (cb: () => void) => {
  window.addEventListener("hashchange", cb);
  return () => window.removeEventListener("hashchange", cb);
};
const readHash = () => window.location.hash;
const serverHash = () => "";

/**
 * The Payjoin claim (`pj=`) in the URL hash, used only when the hash's `tx` is `txid`.
 * Follows every hashchange (a pasted link for the same tx, Back); the claim lives only here and in the hash.
 */
export function usePayjoinClaim(txid: string | null, nIn: number, nOut: number): { claim: PayjoinClaim | null; invalid: boolean; hide: () => void } {
  const hash = useSyncExternalStore(subscribe, readHash, serverHash);
  // replaceState fires no event: bump a render so the hash is read again
  const [, rerender] = useReducer((n: number) => n + 1, 0);

  const { claim, invalid } = useMemo(() => {
    const params = new URLSearchParams(hash.slice(1));
    const pj = txid && params.get("tx")?.toLowerCase() === txid ? params.get("pj") : null;
    const parsed = pj === null ? null : parsePayjoinClaim(pj, nIn, nOut);
    return { claim: parsed, invalid: pj !== null && !parsed };
  }, [hash, txid, nIn, nOut]);

  const hide = useCallback(() => {
    window.history.replaceState(window.history.state, "", "#" + withoutPj(window.location.hash.slice(1)));
    rerender();
  }, []);

  return { claim, invalid, hide };
}
