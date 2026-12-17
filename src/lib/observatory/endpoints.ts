/**
 * Sole source of truth for which URLs the Whirlpool tab hits at runtime
 * (WabiSabi data goes through serviceRpc, see wabisator-client.ts).
 *
 * Whirlpool goes through the generic /svc/<id> route: the worker on the public
 * site, the tor-proxy sidecar when self-hosted (NetworkContext.isUmbrel), or the
 * provider itself in the apps (serviceUrl in src/lib/services/route.ts).
 */

import { serviceUrl } from "@/lib/services/route";

export interface ObservatoryEndpoints {
  whirlpoolBase: string;
}

export function getObservatoryEndpoints({
  isUmbrel,
}: {
  isUmbrel: boolean;
}): ObservatoryEndpoints {
  return {
    whirlpoolBase: serviceUrl("whirlpoolstats", "", { isUmbrel }),
  };
}
