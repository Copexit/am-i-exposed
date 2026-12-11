"use client";

import { useState, useSyncExternalStore } from "react";

function subscribe(cb: () => void) {
  window.addEventListener("hashchange", cb);
  return () => window.removeEventListener("hashchange", cb);
}

/** Current `location.hash`, reactive to hashchange ("" on the server). */
export function useLocationHash(): string {
  return useSyncExternalStore(subscribe, () => window.location.hash, () => "");
}

const isConnect = (hash: string) => new URLSearchParams(hash.replace(/^#/, "")).has("connect");

/** The hash of what is shown: `#connect` (the sheet over it) keeps the one before it. */
export function useViewHash(): string {
  const hash = useLocationHash();
  const [shown, setShown] = useState(hash);
  if (!isConnect(hash) && hash !== shown) setShown(hash);
  return isConnect(hash) ? shown : hash;
}
