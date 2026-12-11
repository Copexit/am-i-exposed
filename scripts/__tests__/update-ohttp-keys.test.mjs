import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { connect } from "node:net";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../update-ohttp-keys.mjs", import.meta.url));
// key id 1, KEM 0x0016, uncompressed point, then 0x0004 0x0001 0x0003: 74 bytes
const KEY = Buffer.concat([Buffer.from([1, 0x00, 0x16, 0x04]), Buffer.alloc(64, 7), Buffer.from([0, 4, 0, 1, 0, 3])]);
let server, base, connects = 0;

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.url !== "/.well-known/ohttp-gateway") { res.writeHead(404); return res.end(); }
    const mode = req.headers.host.split(".")[0];
    if (req.headers.accept !== "application/ohttp-keys") { res.writeHead(406); return res.end(); }
    if (mode === "fail") { res.writeHead(500); return res.end(); }
    res.writeHead(200, { "content-type": "application/ohttp-keys" });
    res.end(mode === "big" ? Buffer.alloc(65_603) : mode === "p256" ? Buffer.concat([Buffer.from([1, 0x00, 0x10]), KEY.subarray(3)]) : mode === "short" ? KEY.subarray(0, 73) : KEY);
  });
  // A relay: CONNECT host:port is tunnelled to this same server
  server.on("connect", (req, sock) => {
    connects++;
    const up = connect(server.address().port, "127.0.0.1", () => { sock.write("HTTP/1.1 200 OK\r\n\r\n"); up.pipe(sock); sock.pipe(up); });
    up.on("error", () => sock.destroy());
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = server.address().port;
});
afterAll(() => new Promise((r) => server.close(r)));

// *.localhost resolves to 127.0.0.1; the label tells the stub how to answer
const dir = (mode) => `http://${mode}.localhost:${base}`;

function run(args) {
  return new Promise((resolve) => execFile(process.execPath, [SCRIPT, ...args], (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stderr })));
}

function outFile() {
  const p = join(mkdtempSync(join(tmpdir(), "ohttp-keys-")), "keys.json");
  writeFileSync(p, "unchanged");
  return p;
}

describe("update-ohttp-keys", () => {
  it("writes the file with today's date on 200", async () => {
    const out = outFile();
    const r = await run(["--out", out, "--directory", dir("ok"), "--directory", dir("ok2")]);
    expect(r.code).toBe(0);
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({
      version: 1,
      fetchedAt: new Date().toISOString().slice(0, 10),
      directories: [{ url: dir("ok"), keys: KEY.toString("base64") }, { url: dir("ok2"), keys: KEY.toString("base64") }],
    });
  });

  it("through a relay: CONNECT to the directory, then the GET inside", async () => {
    const out = outFile();
    const before = connects;
    const r = await run(["--out", out, "--relay", `http://127.0.0.1:${base}`, "--directory", dir("ok")]);
    expect(r.code).toBe(0);
    expect(connects).toBe(before + 1);
    expect(JSON.parse(readFileSync(out, "utf8")).directories[0].keys).toBe(KEY.toString("base64"));
  });

  it.each(["fail", "big", "p256", "short"])("exits non-zero and leaves the file unchanged on %s", async (mode) => {
    const out = outFile();
    const r = await run(["--out", out, "--directory", dir("ok"), "--directory", dir(mode)]);
    expect(r.code).not.toBe(0);
    expect(readFileSync(out, "utf8")).toBe("unchanged");
  });

  it("exits non-zero when the file would pass parseKeyFile's 16 KiB cap", async () => {
    const out = outFile();
    const dirs = Array.from({ length: 120 }, (_, i) => ["--directory", dir(`ok${i}`)]).flat();
    const r = await run(["--out", out, ...dirs]);
    expect(r.code).not.toBe(0);
    expect(readFileSync(out, "utf8")).toBe("unchanged");
  });
});
