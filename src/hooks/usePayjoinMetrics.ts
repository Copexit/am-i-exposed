"use client";

import { useNetwork } from "@/context/NetworkContext";
import { getPayjoinLatest, getPayjoinMetrics, type PayjoinMetrics, type PayjoinOperatorWeek } from "@/lib/observatory/payjoin-client";
import { usePolled, type Polled } from "./usePolled";

// Weekly data: fetched once on mount, no polling. Waits for routeReady so an Umbrel visitor never hits the public worker.
export function usePayjoinMetrics(): Polled<PayjoinMetrics> {
  const { isUmbrel, routeReady } = useNetwork();
  return usePolled(routeReady ? `payjoin:${isUmbrel}` : null, (signal) => getPayjoinMetrics({ isUmbrel, signal }), 0);
}

export function usePayjoinLatest(): Polled<PayjoinOperatorWeek[]> {
  const { isUmbrel, routeReady } = useNetwork();
  return usePolled(routeReady ? `payjoin-latest:${isUmbrel}` : null, (signal) => getPayjoinLatest({ isUmbrel, signal }), 0);
}
