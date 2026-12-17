# CoinJoin Stats CORS Proxy

Cloudflare Worker that reverse-proxies the Observatory's data sources (WabiSabi, Whirlpool, Payjoin metrics, P2P markets) so the am-i.exposed frontend (a static site) can query them from the browser. The upstreams omit CORS headers, so the worker forwards the request server-side, adds `Access-Control-Allow-Origin` and edge-caches aggregate answers.

Every route is `/svc/<id>/<path>`, driven by `src/lib/services/registry.json`. Anything else is 404 (the legacy `/whirlpool/*` and `POST /liquisabi/api` routes are gone).

## /svc route

`/svc/<id>/<path>` is a registry-driven proxy. Services, routes, JSON-RPC methods, classes and TTLs are read from `src/lib/services/registry.json` (shared with the frontend), so adding a service needs no worker code change.

- `aggregate` calls are edge-cached for the registry `ttl`.
- `lookup` calls (carrying a user txid) are validated, forwarded with a rebuilt JSON-RPC body, and answered with `Cache-Control: no-store`. They never touch the edge cache.
- Unknown services/routes give 404, bodies over 64 KB give 413, bad params 400, upstream failures 502.
- GET routes may declare a `fixedQuery` (appended after the validated params, never overridable) and an `offset` validator (0..5000, floored to a multiple of 100). HodlHodl uses both for `pagination[offset]` and `pagination[limit]=100`.
- POST routes with a `fixedBody` (Payjoin metrics, see below) forward exactly that body; the client's body is never read. Such a route must be a POST `aggregate`, or it is `500 MISCONFIGURED`.
- A service without a clearnet `base` (onion-only RoboSats coordinators) answers `404 ONION_ONLY`; those are reached only by the self-hosted sidecar over Tor.

### P2P routes (Observatory P2P markets)

| Route | Upstream | TTL |
|---|---|---|
| `GET /svc/robosats-{temple,lake}/api/{info,limits,historical}/` | coordinator clearnet REST | 60 / 300 / 3600 s |
| `GET /svc/robosats-nostr/orders` | RoboSats federation relays, kind 38383 pending orders | 30 s |
| `GET /svc/mostro-nostr/{orders,info,trades}` | Mostro relays: orders, 38385 info, 7 days of `success` | 30 / 300 / 600 s |
| `GET /svc/hodlhodl/api/v1/offers?pagination[offset]=N` | HodlHodl REST, 100 offers per page | 60 s |

Nostr routes (`nostr` block in the registry) open a WebSocket to every listed relay through a `fetch` upgrade, send the registry filter (`since` rounded to the TTL when `sinceSeconds` is set), collect until EOSE/CLOSED, an error or `timeoutMs`, and answer one snapshot `{ events, relays: [{ url, status, count }], fetchedAt }`. Malformed events, kinds outside the filter and duplicates are dropped; the snapshot is capped at 3,000 events and 4 MiB. It is `502 UPSTREAM_DOWN` only when every relay errors. The client cannot send a filter, and signatures are verified by the browser, not here. A `nostr` route that is not a GET `aggregate` is `500 MISCONFIGURED`.

### Payjoin metrics (Observatory Payjoin tab)

| Route | Upstream | TTL |
|---|---|---|
| `POST /svc/payjoin-metrics/api/public/dashboards/<token>/panels/{5,7,9}/query` | Payjoin Dev Kit public Grafana dashboard (payjoin.grafana.net): requests completed by operator, mailbox entries by operator, latest week table | 3600 s |

The body sent upstream is the registry's `fixedBody` (weekly interval, one year). The dashboard token is public (it is in the shared dashboard URL); a rotated token is one registry edit.

## Setup

```bash
# 1. Install Wrangler
npm install -g wrangler

# 2. Authenticate
wrangler login

# 3. Deploy
cd workers/coinjoin-stats
wrangler deploy
```

No API keys or secrets - every upstream is public.

## Local development

```bash
cd workers/coinjoin-stats
wrangler dev
```

Local dev server runs at `http://localhost:8787`. Set `ALLOWED_ORIGIN = "*"` in `.dev.vars` if you need to test from arbitrary origins (don't commit).

## Security & privacy

- **No secrets.** Every upstream is unauthenticated.
- **CORS** restricted to `https://am-i.exposed` via `wrangler.toml`. Change `ALLOWED_ORIGIN` if deploying to a different domain.
- **Method allowlist** for JSON-RPC: `/svc` allows only the methods each route declares in `src/lib/services/registry.json`, and `lookup` params are validated (txid shape) before forwarding.
- **Body cap** of 4 MB rejects oversized upstream responses.
- **No logging.** The worker does not log request bodies, IPs, or responses.

## Self-hosted alternative

On Umbrel / StartOS the app does **not** hit this worker. Instead it uses the local `umbrel/tor-proxy/` sidecar, which serves its Chainalysis path plus the same registry-driven `/svc/<id>/<path>` route (identical validation, no cache, every response `no-store`) and forwards through Tor SOCKS5h to each service's onion address when the registry lists one, otherwise its clearnet base. The worker only serves the public GitHub Pages deployment.
