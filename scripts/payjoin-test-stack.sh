#!/usr/bin/env bash
# Local BIP77 Payjoin stack for the e2e (e2e/payjoin-send.spec.ts, e2e/payjoin-receive.spec.ts). Test only.
#
#   bash scripts/payjoin-test-stack.sh check   build or find the binaries, then exit
#   bash scripts/payjoin-test-stack.sh         run the stack in the foreground (Ctrl-C stops it)
#
# Ports: 3501 directory (payjoin-mailroom), 3502 relay as the browser sees it (a
# counting proxy in front of a second mailroom on 3503: a mailroom refuses to relay
# to itself), 3510 the test receiver's control API (payjoin-send-rs pj-test-receiver),
# 3511 the test sender's control API (pj-test-sender). Both bots use the relay on 3503
# directly, so the proxy counts only the app. The directory also accepts BIP78 (v1)
# requests (`[v1]` in its config.toml), for the sender's `v1` mode.
#
# PAYJOIN_MAILROOM_BIN: a payjoin-mailroom binary; otherwise it is built at the
# pinned rev (as the payjoin-rs CI job does) into payjoin-send-rs/target.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REV=4cb8471d7d6ef618ba4ba1812d6afbd4544c999d
TARGET="$ROOT/payjoin-send-rs/target"
BOT="$TARGET/debug/pj-test-receiver"
SENDER="$TARGET/debug/pj-test-sender"
MAILROOM="${PAYJOIN_MAILROOM_BIN:-$TARGET/mailroom-bin/bin/payjoin-mailroom}"

# Locally: a low-memory, background-friendly build; CI runners build at full speed
if [ -n "${CI:-}" ]; then LOW=(); JOBS=(); else LOW=(nice -n 10); JOBS=(-j 2); fi

build() {
  if [ ! -x "$MAILROOM" ]; then
    echo "building payjoin-mailroom at $REV" >&2
    BITCOIND_SKIP_DOWNLOAD=1 "${LOW[@]}" cargo install --git https://github.com/payjoin/rust-payjoin --rev "$REV" payjoin-mailroom \
      --locked "${JOBS[@]}" --root "$TARGET/mailroom-bin" --target-dir "$TARGET/mailroom" >&2
  fi
  (cd "$ROOT/payjoin-send-rs" && "${LOW[@]}" cargo build "${JOBS[@]}" --features test-env --bin pj-test-receiver --bin pj-test-sender >&2)
}

if [ "${1:-}" = "check" ]; then
  build
  echo "ok: $MAILROOM, $BOT, $SENDER"
  exit 0
fi

build
for port in 3501 3502 3503 3510 3511; do
  if (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then echo "port $port is in use (stack already running?)" >&2; exit 1; fi
done
DATA="$(mktemp -d "$TARGET/pj-stack.XXXXXX")"
PIDS=()
cleanup() {
  for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null || true; done
  wait 2>/dev/null || true
  rm -rf "$DATA"
}
trap cleanup EXIT INT TERM

wait_port() {
  for _ in $(seq 1 100); do
    (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null && return 0
    sleep 0.2
  done
  echo "port $1 did not open" >&2
  exit 1
}

for port in 3501 3503; do
  mkdir -p "$DATA/$port"
  # The directory takes BIP78 requests to a mailbox too (the sender bot's v1 mode); a key in
  # the table so it is never read as absent (no address list is configured, nothing is blocked)
  if [ "$port" = 3501 ]; then printf '[v1]\nblocked_addresses_refresh_secs = 60\n' >"$DATA/$port/config.toml"; fi
  (cd "$DATA/$port" && PJ_LISTENER="127.0.0.1:$port" PJ_STORAGE_DIR="$DATA/$port/data" exec "$MAILROOM") >"$DATA/mailroom-$port.log" 2>&1 &
  PIDS+=($!)
  wait_port "$port"
done

# The directory's OHTTP keys (fresh per run) for test builds, in place of the bundled
# src/lib/payjoin/ohttp-keys.json; gitignored, the e2e serves it as the repo key file
node "$ROOT/scripts/update-ohttp-keys.mjs" --directory http://localhost:3501 --out "$ROOT/src/lib/payjoin/__tests__/ohttp-keys.local.json" >&2

# Counting proxy: 3502 -> 3503, CORS for the app's origin, GET /__count = relay POSTs so far
node -e '
const http = require("http");
let count = 0;
const cors = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "POST, GET, OPTIONS" };
http.createServer((req, res) => {
  if (req.method === "OPTIONS") { res.writeHead(204, cors); return res.end(); }
  if (req.method === "GET" && req.url === "/__count") { res.writeHead(200, { ...cors, "content-type": "text/plain" }); return res.end(String(count)); }
  if (req.method === "POST") count++;
  const up = http.request({ host: "127.0.0.1", port: 3503, path: req.url, method: req.method, headers: req.headers }, (r) => {
    const headers = { ...r.headers, ...cors };
    res.writeHead(r.statusCode || 502, headers);
    r.pipe(res);
  });
  up.on("error", () => { res.writeHead(502, cors); res.end(); });
  req.pipe(up);
}).listen(3502, "127.0.0.1");
' &
PIDS+=($!)
wait_port 3502

"$BOT" --directory http://localhost:3501 --ohttp-relay http://localhost:3503 &
PIDS+=($!)
wait_port 3510

"$SENDER" --ohttp-relay http://localhost:3503 &
PIDS+=($!)
wait_port 3511

echo "payjoin test stack up: directory :3501, relay :3502, receiver control :3510, sender control :3511"
wait -n "${PIDS[@]}"
