import { createJsonEngine } from "./json-engine";
import type { PayjoinEngine } from "./engine";

interface Pending {
  resolve: (json: string) => void;
  reject: (e: Error) => void;
}

let worker: Worker | null = null;
let nextId = 0;
const pending = new Map<number, Pending>();

function failAll(err: Error) {
  for (const p of pending.values()) p.reject(err);
  pending.clear();
}

function getWorker(): Worker {
  if (worker) return worker;
  const w = new Worker("/workers/payjoin.worker.js", { type: "module" });
  w.onmessage = (e: MessageEvent<{ id: number; result?: string; error?: string }>) => {
    const p = pending.get(e.data.id);
    if (!p) return;
    pending.delete(e.data.id);
    if (e.data.error !== undefined) p.reject(new Error(e.data.error));
    else p.resolve(e.data.result ?? "");
  };
  // A load failure rejects every pending call; the next call starts a fresh worker
  w.onerror = (e) => {
    w.terminate();
    if (worker === w) worker = null;
    failAll(new Error(e.message || "payjoin worker failed to load"));
  };
  worker = w;
  return w;
}

/** One call of the engine's JSON API in the worker: sending and receiving share the worker and its engine. */
export function workerCall(fn: string, args: unknown[]): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    getWorker().postMessage({ id, fn, args });
  });
}

export function createWebEngine(): PayjoinEngine {
  return createJsonEngine(workerCall);
}
