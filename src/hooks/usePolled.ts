"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export interface Polled<T> { data: T | null; error: Error | null; loading: boolean; updatedAt: number | null; refresh: () => void }

const visible = () => typeof document === "undefined" || document.visibilityState === "visible";

/** Fetches on mount/key change, then every intervalMs while the tab is visible (0: once). Keeps last data on error. */
export function usePolled<T>(key: string | null, fetcher: (signal: AbortSignal) => Promise<T>, intervalMs: number): Polled<T> {
  const [state, setState] = useState<{ key: string | null; data: T | null; error: Error | null; loading: boolean; updatedAt: number | null }>(
    { key, data: null, error: null, loading: key !== null, updatedAt: null },
  );
  const fetcherRef = useRef(fetcher);
  useEffect(() => { fetcherRef.current = fetcher; });
  const runRef = useRef<() => void>(() => {});

  // Reset during render on key change so stale data from another key never shows.
  if (state.key !== key) setState({ key, data: null, error: null, loading: key !== null, updatedAt: null });

  useEffect(() => {
    if (key === null) return;
    let ctrl: AbortController | null = null;
    let timer: ReturnType<typeof setInterval> | undefined;
    let last = 0;
    let disposed = false;

    let inFlight = false;
    // Replaces any in-flight request (manual refresh); ticks use tick() so slow requests are not discarded.
    const run = () => {
      ctrl?.abort();
      const c = (ctrl = new AbortController());
      inFlight = true;
      last = Date.now();
      const done = () => { if (ctrl === c) inFlight = false; };
      fetcherRef.current(c.signal).then(
        (data) => { done(); if (!c.signal.aborted && !disposed) setState((s) => ({ ...s, data, error: null, loading: false, updatedAt: Date.now() })); },
        (e: unknown) => { done(); if (!c.signal.aborted && !disposed) setState((s) => ({ ...s, error: e instanceof Error ? e : new Error(String(e)), loading: false })); },
      );
    };
    const tick = () => { if (!inFlight) run(); };
    const start = () => { if (timer === undefined && intervalMs > 0) timer = setInterval(tick, intervalMs); };
    const stop = () => { clearInterval(timer); timer = undefined; };
    const onVis = () => {
      if (!visible()) return stop();
      if (intervalMs > 0 && Date.now() - last >= intervalMs) tick();
      start();
    };

    runRef.current = run;
    run();
    if (visible()) start();
    document.addEventListener("visibilitychange", onVis);
    return () => { disposed = true; ctrl?.abort(); stop(); document.removeEventListener("visibilitychange", onVis); };
  }, [key, intervalMs]);

  const refresh = useCallback(() => runRef.current(), []);
  return { data: state.key === key ? state.data : null, error: state.error, loading: state.loading, updatedAt: state.updatedAt, refresh };
}
