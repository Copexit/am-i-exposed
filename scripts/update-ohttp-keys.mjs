#!/usr/bin/env node
// Refreshes src/lib/payjoin/ohttp-keys.json, the OHTTP keys bundled for Payjoin receiving
// (also served from the repo's raw GitHub copy on main). Run before every release and
// commit the file. Developer machine or CI only, never a user's device.
//
//   node scripts/update-ohttp-keys.mjs [--relay <url>]... [--out <path>] [--directory <url>]...
//
// For each directory: GET /.well-known/ohttp-gateway (Accept: application/ohttp-keys),
// directly or through an OHTTP relay (HTTP CONNECT) not run by the directory's operator.
// Status 200 and at most 65,602 bytes, or the script exits non-zero and writes nothing.
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as tlsConnect } from "node:tls";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

/** The payjoin.org/mailroom hosts: keep equal to RELAYS in src/lib/payjoin/relays.ts. */
const DIRECTORIES = ["https://pj.bobspacebkk.com", "https://pj.pow.plan-b.foundation", "https://payjoin.lab.vinteum.org"];
/** rust-payjoin's MAX_OHTTP_KEYS_BODY_LEN. */
const MAX_BODY = 65_602;
const TIMEOUT_MS = 15_000;
/** parseKeyFile's cap in src/lib/payjoin/receive/keys.ts: a bigger file would be ignored by the app. */
const MAX_FILE_CHARS = 16_384;

/** Minimal key config shape: key id, KEM 0x0016 (DHKEM secp256k1), uncompressed point (0x04...). */
function checkConfig(directory, buf) {
  if (buf.length < 74 || buf[1] !== 0x00 || buf[2] !== 0x16 || buf[3] !== 0x04) throw new Error(`${directory}: not a DHKEM(secp256k1) key config`);
  return buf.toString("base64");
}
const DEFAULT_OUT = fileURLToPath(new URL("../src/lib/payjoin/ohttp-keys.json", import.meta.url));

const { values } = parseArgs({
  options: {
    relay: { type: "string", multiple: true, default: [] },
    out: { type: "string", default: DEFAULT_OUT },
    directory: { type: "string", multiple: true }, // tests point it at a local stub
  },
});

const requester = (url) => (url.protocol === "https:" ? httpsRequest : httpRequest);
const portOf = (url) => url.port || (url.protocol === "https:" ? "443" : "80");
// Same rule as operatorOf in relays.ts: host:port for localhost and IPs, else the last two DNS labels
const operatorOf = (url) => {
  const h = url.hostname;
  if (h === "localhost" || /^[\d.]+$/.test(h) || h.startsWith("[")) return url.host;
  return h.split(".").slice(-2).join(".");
};

/** A socket to the directory through the relay's CONNECT tunnel. */
function tunnel(relay, dir) {
  return new Promise((resolve, reject) => {
    const target = `${dir.hostname}:${portOf(dir)}`;
    const req = requester(relay)(relay, { method: "CONNECT", path: target, headers: { host: target }, timeout: TIMEOUT_MS });
    req.on("connect", (res, socket) => {
      if (res.statusCode < 200 || res.statusCode > 299) { socket.destroy(); return reject(new Error(`relay ${relay.origin} answered CONNECT with ${res.statusCode}`)); }
      resolve(socket);
    });
    req.on("timeout", () => req.destroy(new Error(`relay ${relay.origin} timed out`)));
    req.on("error", reject);
    req.end();
  });
}

async function fetchKeys(directory, relay) {
  const dir = new URL("/.well-known/ohttp-gateway", directory);
  const opts = { headers: { accept: "application/ohttp-keys" }, timeout: TIMEOUT_MS };
  if (relay) {
    const socket = await tunnel(relay, dir);
    opts.createConnection = () => (dir.protocol === "https:" ? tlsConnect({ socket, servername: dir.hostname }) : socket);
  }
  return new Promise((resolve, reject) => {
    const req = requester(dir)(dir, opts, (res) => {
      if (res.statusCode !== 200) { res.resume(); return reject(new Error(`${directory} answered ${res.statusCode}`)); }
      const chunks = [];
      let size = 0;
      res.on("data", (c) => {
        size += c.length;
        if (size > MAX_BODY) req.destroy(new Error(`${directory}: body over ${MAX_BODY} bytes`));
        else chunks.push(c);
      });
      res.on("end", () => { try { resolve(checkConfig(directory, Buffer.concat(chunks))); } catch (e) { reject(e); } });
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error(`${directory} timed out`)));
    req.on("error", reject);
    req.end();
  });
}

const relays = values.relay.map((r) => new URL(r));
const directories = [];
try {
  for (const url of values.directory ?? DIRECTORIES) {
    let relay;
    if (relays.length > 0) {
      relay = relays.find((r) => operatorOf(r) !== operatorOf(new URL(url)));
      if (!relay) throw new Error(`${url}: every --relay is run by its operator`);
    }
    directories.push({ url, keys: await fetchKeys(url, relay) });
    console.log(`ok: ${url}${relay ? ` via ${relay.origin}` : ""}`);
  }
} catch (e) {
  console.error(`update-ohttp-keys: ${e instanceof Error ? e.message : e}; ${values.out} left unchanged`);
  process.exit(1);
}
const text = `${JSON.stringify({ version: 1, fetchedAt: new Date().toISOString().slice(0, 10), directories }, null, 2)}\n`;
if (text.length > MAX_FILE_CHARS) {
  console.error(`update-ohttp-keys: file over ${MAX_FILE_CHARS} chars; ${values.out} left unchanged`);
  process.exit(1);
}
writeFileSync(values.out, text);
console.log(`wrote ${values.out}`);
