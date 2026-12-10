// Payjoin WASM Web Worker (sending and receiving share one engine instance).
// Protocol: { id, fn, args } -> { id, result: <JSON string> } or { id, error }.
// "missing_exports" lists the FNS names this WASM build lacks.
// The crate is built with panic=abort: a Rust panic traps and can leave the
// module unusable, so any throw from a pj_* call drops the instance and the
// next request re-initialises it (the facade resumes sessions from events).

const FNS = {
  parse_uri: "pj_parse_uri",
  check: "pj_check",
  start: "pj_start",
  next_request: "pj_next_request",
  process_response: "pj_process_response",
  resume: "pj_resume",
  version: "pj_version",
  recv_create: "pj_recv_create",
  recv_next_request: "pj_recv_next_request",
  recv_process_response: "pj_recv_process_response",
  recv_original: "pj_recv_original",
  recv_check: "pj_recv_check",
  recv_contribute: "pj_recv_contribute",
  recv_to_sign: "pj_recv_to_sign",
  recv_finalize: "pj_recv_finalize",
  recv_cancel: "pj_recv_cancel",
  recv_classify: "pj_recv_classify",
  recv_close: "pj_recv_close",
  recv_resume: "pj_recv_resume",
};

let wasmExports = null;
let initPromise = null;

async function initWasm() {
  if (wasmExports) return;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const jsResponse = await fetch("/wasm/payjoin/payjoin_send_rs.js");
    if (!jsResponse.ok) throw new Error("payjoin glue fetch failed: " + jsResponse.status);
    const jsText = await jsResponse.text();

    const blob = new Blob([jsText], { type: "application/javascript" });
    const blobUrl = URL.createObjectURL(blob);

    try {
      const mod = await import(blobUrl);
      const wasmUrl = new URL("/wasm/payjoin/payjoin_send_rs_bg.wasm", self.location.origin);
      await mod.default({ module_or_path: wasmUrl.href });
      wasmExports = mod;
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
  })();

  try {
    await initPromise;
  } finally {
    initPromise = null;
  }
}

// Requests run one at a time: a trap in one must not interleave with another.
let queue = Promise.resolve();

self.onmessage = (e) => {
  const { id, fn, args } = e.data;
  queue = queue.then(async () => {
    // The names of FNS this build does not export (a site whose WASM predates them)
    if (fn === "missing_exports") {
      try {
        await initWasm();
        const missing = Object.keys(FNS).filter((k) => typeof wasmExports[FNS[k]] !== "function");
        self.postMessage({ id, result: JSON.stringify({ ok: missing }) });
      } catch (err) {
        self.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
      }
      return;
    }
    const name = FNS[fn];
    if (!name) {
      self.postMessage({ id, error: "unknown fn: " + fn });
      return;
    }
    try {
      await initWasm();
    } catch (err) {
      self.postMessage({ id, error: err instanceof Error ? err.message : String(err) });
      return;
    }
    // A build without this export (stale WASM): an error, not a trap, so the instance is kept
    if (typeof wasmExports[name] !== "function") {
      self.postMessage({ id, error: "missing export: " + name });
      return;
    }
    try {
      const result = wasmExports[name](...(args || []));
      self.postMessage({ id, result });
    } catch (err) {
      wasmExports = null;
      self.postMessage({ id, error: "trap: " + (err instanceof Error ? err.message : String(err)) });
    }
  });
};
