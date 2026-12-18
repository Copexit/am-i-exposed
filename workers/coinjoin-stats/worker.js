/**
 * coinjoin-stats Cloudflare Worker
 *
 * CORS + edge cache in front of the services in src/lib/services/registry.json,
 * served at /svc/<id>/<path> (see svc.js). Everything else is 404.
 */

import { handleSvc } from "./svc.js";

const DEFAULT_ORIGINS = [
  "https://am-i.exposed",
  "http://localhost:3000",
  "http://localhost:8787",
];

function resolveOrigins(env) {
  const list = (env.ALLOWED_ORIGINS || env.ALLOWED_ORIGIN || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : DEFAULT_ORIGINS;
}

function corsHeaders(env, requestOrigin) {
  const list = resolveOrigins(env);
  const echo = requestOrigin && list.includes(requestOrigin) ? requestOrigin : list[0];
  return {
    "Access-Control-Allow-Origin": echo,
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
  };
}

const handler = {
  async fetch(request, env, ctx) {
    const cors = corsHeaders(env, request.headers.get("Origin"));
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    if (url.pathname.startsWith("/svc/")) return handleSvc(request, url, ctx, cors);
    return new Response("Not found", { status: 404, headers: { "Content-Type": "text/plain", ...cors } });
  },
};

export default handler;
