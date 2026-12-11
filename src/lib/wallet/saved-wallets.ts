/**
 * Saved wallet scans: one schema-versioned snapshot per wallet in IndexedDB,
 * so reopening a wallet renders at once and only a quick refresh hits the API.
 *
 * DB "aie-wallets" (separate from the "aie-cache" response cache, cleared with it):
 * - "meta": small records for the settings list (no addresses, no txs)
 * - "data": the snapshot as a JSON string (its length is the size counted against the caps)
 *
 * The key is a SHA-256 of key + script type + chain + backend, and the raw
 * xpub is never written: a BIP329 "xpub" label for this wallet is stored with
 * a placeholder ref, labels of other xpubs are dropped. Nothing is saved or
 * read while the "Persist cache across sessions" setting is off.
 *
 * Wallet lock on (web): the snapshot json is sealed with the vault's data key,
 * and so are the script type and backend of its `meta` (the clear meta keeps
 * only key, scan time and size); without the key nothing is read or written. Native
 * apps store it in clear in their encrypted store.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { ParsedXpub, ScriptType, DerivedAddress } from "@/lib/bitcoin/descriptor";
import type { WalletAddressInfo } from "@/lib/analysis/wallet-audit";
import type { MempoolAddress, MempoolTransaction, MempoolUtxo } from "@/lib/api/types";
import type { UtxoTraceResult } from "@/lib/wallet/scan";
import type { TraceLayer } from "@/lib/analysis/chain/recursive-trace";
import type { Bip329Record } from "@/lib/wallet/bip329";
import { cacheKeyPrefix } from "@/lib/api/cache-policy";
import { getAnalysisSettings } from "@/lib/analysis/settings";
import { nativeStore } from "@/lib/platform";
import { isLockOn } from "@/lib/backup/wallet-vault";
import { isDekSealed, openWithDek, sealWithDek, type DataKey } from "@/lib/crypto/envelope";
// Inlined per module, not imported: Turbopack folds the env check here, so web builds drop native branches
const IS_NATIVE = process.env.NEXT_PUBLIC_DESKTOP === "1";

/** Bump when the snapshot layout changes: older snapshots trigger a full rescan (labels are kept). */
export const SNAPSHOT_VERSION = 1;
/** One wallet larger than this is not saved (graph traces are dropped first). */
export const MAX_SNAPSHOT_BYTES = 25 * 1024 * 1024;
/** All saved wallets together: the least recently scanned are dropped past this. */
export const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
/** A quick refresh cannot see a payment to an old address: a full walk runs at least this often. */
export const FULL_RESCAN_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

const DB_NAME = "aie-wallets";
const DB_VERSION = 1;
const SELF_XPUB = "@this-wallet";
/** How long a clear waits for other tabs to let go of the database. */
const CLEAR_BLOCKED_MS = 5000;

/** Everything needed to rebuild the results without the network. */
export interface WalletSnapshot {
  v: number;
  /** Last scan or refresh (ms) */
  scannedAt: number;
  /** Last complete gap-limit walk (ms): drives the weekly full rescan */
  fullScanAt: number;
  gapLimit: number;
  tipHeight: number | null;
  scriptType: ScriptType;
  /** Highest used index per chain (-1 = none) */
  lastUsed: { 0: number; 1: number };
  /** A complete scan: a partial one (failed addresses) is never saved */
  infos: WalletAddressInfo[];
  traces: [string, UtxoTraceResult][];
  labels: Bip329Record[];
}

/** Settings list entry. */
export interface SavedWalletMeta {
  key: string;
  /** Absent for a sealed record: sealed with the snapshot */
  scriptType?: ScriptType;
  /** cacheKeyPrefix of the backend, e.g. "signet@https://mempool.space/signet/api"; absent for a sealed record */
  backend?: string;
  scannedAt: number;
  size: number;
}

/** The meta fields a sealed record keeps inside its sealed text, out of the clear meta. */
type SealedFields = Pick<SavedWalletMeta, "scriptType" | "backend">;
const sealedFields = ({ scriptType, backend }: SavedWalletMeta): SealedFields => ({ scriptType, backend });
const clearMeta = ({ key, scannedAt, size }: SavedWalletMeta): SavedWalletMeta => ({ key, scannedAt, size });

/** A trace layer's Map as a plain array (JSON drops Maps). */
type StoredLayer = { depth: number; txs: MempoolTransaction[] };
type StoredTrace = Omit<UtxoTraceResult, "backward" | "forward"> & { backward: StoredLayer[]; forward: StoredLayer[] };

/** Stored layout: each tx once, addresses refer to it by txid. */
interface StoredSnapshot extends Omit<WalletSnapshot, "infos" | "traces"> {
  addresses: { derived: DerivedAddress; addressData: MempoolAddress | null; utxos: MempoolUtxo[]; txids: string[] }[];
  txs: Record<string, MempoolTransaction>;
  traces: [string, StoredTrace][];
}

const layersOut = (ls: TraceLayer[]): StoredLayer[] => ls.map(l => ({ depth: l.depth, txs: [...l.txs.values()] }));
const layersIn = (ls: StoredLayer[]): TraceLayer[] => ls.map(l => ({ depth: l.depth, txs: new Map(l.txs.map(t => [t.txid, t])) }));

export class SavedWalletError extends Error {
  constructor(public code: "tooLarge" | "quota", public size = 0) {
    super(code === "tooLarge" ? `Wallet snapshot too large (${size} bytes)` : "Browser storage is full");
    this.name = "SavedWalletError";
  }
}

/** Hex SHA-256 identifying a wallet on one backend. Never contains the key itself. */
export function walletKey(parsed: Pick<ParsedXpub, "xpub" | "scriptType" | "singleChain">, baseUrl: string): string {
  const id = [parsed.xpub, parsed.scriptType, parsed.singleChain ?? "*", cacheKeyPrefix(baseUrl)].join("|");
  return bytesToHex(sha256(new TextEncoder().encode(id)));
}

/** The address has a transaction, confirmed or in the mempool. */
export function isUsed(i: WalletAddressInfo): boolean {
  const s = i.addressData;
  return i.txs.length > 0 || (!!s && s.chain_stats.tx_count + s.mempool_stats.tx_count > 0);
}

/** Highest used index per chain. */
export function lastUsedIndex(infos: readonly WalletAddressInfo[]): { 0: number; 1: number } {
  const out = { 0: -1, 1: -1 };
  for (const i of infos) {
    const c = i.derived.isChange ? 1 : 0;
    if (isUsed(i) && i.derived.index > out[c]) out[c] = i.derived.index;
  }
  return out;
}

function toStored(s: WalletSnapshot, xpub: string): StoredSnapshot {
  const txs: Record<string, MempoolTransaction> = {};
  const addresses = s.infos.map(({ derived, addressData, utxos, txs: list }) => {
    for (const tx of list) txs[tx.txid] = tx;
    return { derived, addressData, utxos, txids: list.map(t => t.txid) };
  });
  const labels = s.labels.flatMap(r => r.type !== "xpub" ? [r] : r.ref === xpub ? [{ ...r, ref: SELF_XPUB }] : []);
  const { infos: _infos, ...rest } = s;
  const traces = s.traces.map(([id, t]): [string, StoredTrace] => [id, { ...t, backward: layersOut(t.backward), forward: layersOut(t.forward) }]);
  return { ...rest, labels, addresses, txs, traces };
}

function fromStored(s: StoredSnapshot, xpub: string): WalletSnapshot {
  const { addresses, txs, ...rest } = s;
  return {
    ...rest,
    infos: addresses.map(a => ({
      derived: a.derived,
      addressData: a.addressData,
      utxos: a.utxos,
      txs: a.txids.flatMap(id => txs[id] ? [txs[id]] : []),
    })),
    traces: s.traces.map(([id, t]): [string, UtxoTraceResult] => [id, { ...t, backward: layersIn(t.backward), forward: layersIn(t.forward) }]),
    labels: s.labels.map(r => r.type === "xpub" && r.ref === SELF_XPUB ? { ...r, ref: xpub } : r),
  };
}

/**
 * Bring an older snapshot forward. No migration exists yet: an unknown version
 * keeps only its labels and is marked stale, so the caller runs a full rescan.
 */
export function migrate(raw: unknown, xpub: string): WalletSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<StoredSnapshot>;
  if (r.v === SNAPSHOT_VERSION) return fromStored(r as StoredSnapshot, xpub);
  const labels = Array.isArray(r.labels) ? r.labels.map(l => l.type === "xpub" && l.ref === SELF_XPUB ? { ...l, ref: xpub } : l) : [];
  return {
    v: typeof r.v === "number" ? r.v : 0, scannedAt: 0, fullScanAt: 0, gapLimit: 0, tipHeight: null,
    scriptType: r.scriptType ?? "p2wpkh", lastUsed: { 0: -1, 1: -1 }, infos: [], traces: [], labels,
  };
}

/** Why the saved scan cannot be quick-refreshed, or null. */
export function fullRescanReason(s: WalletSnapshot, gapLimit: number, now = Date.now()): "schema" | "age" | "gap" | null {
  if (s.v !== SNAPSHOT_VERSION) return "schema";
  if (now - s.fullScanAt > FULL_RESCAN_AFTER_MS) return "age";
  if (gapLimit > s.gapLimit) return "gap";
  return null;
}

// ---------- IndexedDB ----------

let dbPromise: Promise<IDBDatabase> | null = null;

// Native apps: the encrypted store instead, one namespace per object store
const META_NS = "wallet-meta";
const DATA_NS = "wallet-data";

/** Native: delete `evict`, then put the entries (meta and data together). */
async function nativeWrite(evict: Iterable<string>, puts: { meta: SavedWalletMeta; json: string }[]): Promise<void> {
  const del = [...evict].map((k): [string, null] => [k, null]);
  await nativeStore.write(META_NS, [...del, ...puts.map((p): [string, string] => [p.meta.key, JSON.stringify(p.meta)])]);
  await nativeStore.write(DATA_NS, [...del, ...puts.map((p): [string, string] => [p.meta.key, p.json])]);
}

// ---------- Forget/clear epochs, across tabs ----------

/** Bumped by clear (all wallets) and forget (one key); a save started under an older epoch is dropped. */
let clearEpoch = 0;
const keyEpochs = new Map<string, number>();
const listeners = new Set<(key: string | null) => void>();
let channel: BroadcastChannel | null | undefined;

type ChannelMessage = { type: "forget"; key: string } | { type: "clear" };

function bump(msg: ChannelMessage) {
  if (msg.type === "clear") clearEpoch++;
  else keyEpochs.set(msg.key, (keyEpochs.get(msg.key) ?? 0) + 1);
  for (const cb of listeners) cb(msg.type === "clear" ? null : msg.key);
}

function getChannel(): BroadcastChannel | null {
  if (channel !== undefined) return channel;
  channel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(DB_NAME);
  if (channel) {
    channel.onmessage = (e: MessageEvent<ChannelMessage>) => bump(e.data);
    // Node (tests): do not keep the process alive
    (channel as { unref?: () => void }).unref?.();
  }
  return channel;
}

/** Apply a forget/clear here and tell the other tabs. */
function announce(msg: ChannelMessage) {
  bump(msg);
  getChannel()?.postMessage(msg);
}

/** Token for saveSnapshot: captured when a scan starts, stale once the wallet is forgotten or cleared. */
export function savedEpoch(key: string): string {
  getChannel();
  return `${clearEpoch}:${keyEpochs.get(key) ?? 0}`;
}

/** Called with the forgotten key, or null after a clear (in this tab or another one). */
export function onSavedWalletsChanged(cb: (key: string | null) => void): () => void {
  getChannel();
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

function enabled(): boolean {
  return getAnalysisSettings().enableCache && (IS_NATIVE || (typeof indexedDB !== "undefined" && indexedDB !== null));
}

function openDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta", { keyPath: "key" });
      if (!db.objectStoreNames.contains("data")) db.createObjectStore("data", { keyPath: "key" });
    };
    req.onsuccess = () => {
      const db = req.result;
      // Another tab clears the store: let its delete go through
      db.onversionchange = () => { db.close(); dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => { dbPromise = null; reject(req.error); };
  });
  return dbPromise;
}

function run<T>(stores: string[], mode: IDBTransactionMode, fn: (tx: IDBTransaction) => IDBRequest<T> | void): Promise<T> {
  return openDb().then(db => new Promise<T>((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    const req = fn(tx);
    tx.oncomplete = () => resolve(req ? req.result : (undefined as T));
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  }));
}

/** Saved wallets, most recently scanned first. */
export async function listSavedWallets(): Promise<SavedWalletMeta[]> {
  if (!enabled()) return [];
  try {
    const all = IS_NATIVE
      ? (await nativeStore.getAll(META_NS)).map(([, v]) => JSON.parse(v) as SavedWalletMeta)
      : await run<SavedWalletMeta[]>(["meta"], "readonly", tx => tx.objectStore("meta").getAll());
    return all.sort((a, b) => b.scannedAt - a.scannedAt);
  } catch {
    return [];
  }
}

// ---------- Sealed snapshots (web, wallet lock on) ----------

/** How sealWithDek's output serializes: tells a sealed record from a clear snapshot without parsing megabytes. */
const SEALED_PREFIX = '{"format":"am-i-exposed-dek"';
/** Above this a json not starting with the prefix is taken as clear without parsing (sealWithDek's own output always has it). */
const SEALED_PARSE_MAX = 64 * 1024;
function isSealedJson(json: string): boolean {
  if (json.startsWith(SEALED_PREFIX)) return true;
  if (json.length > SEALED_PARSE_MAX || !json.includes('"am-i-exposed-dek"')) return false;
  try {
    return isDekSealed(JSON.parse(json));
  } catch {
    return false;
  }
}

/**
 * The record's key goes inside the sealed text, so a record moved to another wallet's slot does not open.
 * The meta's script type and backend follow on a last line (JSON.stringify output holds no newline).
 */
const seal = async (key: string, json: string, dek: DataKey, fields: SealedFields) =>
  JSON.stringify(await sealWithDek(`${key}\n${json}\n${JSON.stringify(fields)}`, dek));

/** A sealed record's clear json and sealed meta fields, or null when it does not open (other key, damaged, another slot). */
async function unsealRecord(key: string, json: string, dek: DataKey): Promise<{ json: string; fields: SealedFields } | null> {
  try {
    const s: unknown = JSON.parse(json);
    if (!isDekSealed(s)) return null;
    const text = await openWithDek(s, dek);
    if (!text.startsWith(`${key}\n`)) return null;
    const body = text.slice(key.length + 1);
    const nl = body.indexOf("\n");
    if (nl < 0) return { json: body, fields: {} };
    const f = JSON.parse(body.slice(nl + 1)) as SealedFields;
    return { json: body.slice(0, nl), fields: { scriptType: f.scriptType, backend: f.backend } };
  } catch {
    return null;
  }
}

const unseal = async (key: string, json: string, dek: DataKey): Promise<string | null> => (await unsealRecord(key, json, dek))?.json ?? null;

/** Web with the lock on and no data key: snapshots are neither read nor written. */
const lockedOut = (dek: DataKey | null | undefined) => !IS_NATIVE && !dek && isLockOn();

export async function loadSnapshot(key: string, xpub: string, dek?: DataKey | null): Promise<WalletSnapshot | null> {
  if (!enabled() || lockedOut(dek)) return null;
  try {
    let json = IS_NATIVE
      ? await nativeStore.get(DATA_NS, key)
      : (await run<{ key: string; json: string } | undefined>(["data"], "readonly", tx => tx.objectStore("data").get(key)))?.json;
    // A sealed record that does not open: the wallet rescans
    if (json && !IS_NATIVE && isSealedJson(json)) json = dek ? await unseal(key, json, dek) : null;
    return json ? migrate(JSON.parse(json), xpub) : null;
  } catch {
    return null;
  }
}

/**
 * Save (replace) a wallet's snapshot. Drops graph traces when over the
 * per-wallet cap, then evicts the least recently scanned wallets to stay under
 * the total cap. Throws SavedWalletError when it still cannot be stored.
 * With `epoch` (from savedEpoch), nothing is written once the wallet was
 * forgotten or cleared since; returns whether it was written. With `dek`
 * (web), the stored json is sealed and the caps count the sealed string.
 */
export async function saveSnapshot(
  key: string, xpub: string, backend: string, snap: WalletSnapshot, epoch?: string, dek?: DataKey | null,
): Promise<boolean> {
  if (!enabled() || lockedOut(dek)) return false;
  const sealWith = dek && !IS_NATIVE ? dek : null;
  const fields: SealedFields = { scriptType: snap.scriptType, backend: cacheKeyPrefix(backend) };
  const encode = (s: WalletSnapshot) => {
    const json = JSON.stringify(toStored(s, xpub));
    return sealWith ? seal(key, json, sealWith, fields) : json;
  };
  let json = await encode(snap);
  if (json.length > MAX_SNAPSHOT_BYTES && snap.traces.length > 0) json = await encode({ ...snap, traces: [] });
  if (json.length > MAX_SNAPSHOT_BYTES) throw new SavedWalletError("tooLarge", json.length);

  const full: SavedWalletMeta = { key, ...fields, scannedAt: snap.scannedAt, size: json.length };
  const meta = sealWith ? clearMeta(full) : full;
  const others = (await listSavedWallets()).filter(m => m.key !== key);
  let total = json.length + others.reduce((n, m) => n + m.size, 0);
  const evict: string[] = [];
  // ponytail: evicts by last scan, not last open; a per-open timestamp if users notice
  for (const m of [...others].reverse()) {
    if (total <= MAX_TOTAL_BYTES) break;
    evict.push(m.key);
    total -= m.size;
  }
  let stale = false;
  try {
    if (IS_NATIVE) {
      // One window and the check right before the write: nothing can come in between
      if (epoch !== undefined && epoch !== savedEpoch(key)) return false;
      await nativeWrite(evict, [{ meta, json }]);
      return true;
    }
    await run(["meta", "data"], "readwrite", tx => {
      // Checked inside the transaction: a forget announced earlier wins, one queued later deletes this write
      if (epoch !== undefined && epoch !== savedEpoch(key)) { stale = true; return; }
      // The lock turned on while this clear save was being prepared: it is not written
      if (!dek && lockedOut(null)) { stale = true; return; }
      // The lock turned off meanwhile: a record sealed with its data key would never open again
      if (dek && !isLockOn()) { stale = true; return; }
      for (const k of evict) { tx.objectStore("meta").delete(k); tx.objectStore("data").delete(k); }
      tx.objectStore("meta").put(meta);
      tx.objectStore("data").put({ key, json });
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === "QuotaExceededError") throw new SavedWalletError("quota", json.length);
    throw e;
  }
  return !stale;
}

/** A saved wallet as carried in a backup: its list entry and the stored snapshot JSON (no raw key inside). */
export interface SavedWalletEntry {
  meta: SavedWalletMeta;
  json: string;
}

/** A backup's entry, a sealed json re-serialized in sealWithDek's key order (isSealedJson knows it by its prefix at any size); null when malformed. */
function toSavedWalletEntry(e: unknown): SavedWalletEntry | null {
  if (typeof e !== "object" || e === null) return null;
  const { meta, json } = e as Partial<SavedWalletEntry>;
  if (typeof json !== "string" || json.length > MAX_SNAPSHOT_BYTES || typeof meta !== "object" || meta === null) return null;
  const optStr = (x: unknown) => x === undefined || typeof x === "string";
  if (!/^[0-9a-f]{64}$/.test(String(meta.key)) || !optStr(meta.scriptType) || !optStr(meta.backend) || typeof meta.scannedAt !== "number") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  if (!isDekSealed(parsed)) return { meta, json };
  const { format, v, kid, iv, gzip, ct } = parsed;
  return { meta, json: JSON.stringify({ format, v, kid, iv, gzip, ct }) };
}

/** Every saved wallet with its snapshot, for a backup. Empty while the cache setting is off. */
export async function exportSavedWallets(): Promise<SavedWalletEntry[]> {
  if (!enabled()) return [];
  try {
    const [metas, rows] = await Promise.all([
      listSavedWallets(),
      IS_NATIVE
        ? nativeStore.getAll(DATA_NS).then(rows => rows.map(([key, json]) => ({ key, json })))
        : run<{ key: string; json: string }[]>(["data"], "readonly", tx => tx.objectStore("data").getAll()),
    ]);
    const byKey = new Map(rows.map(r => [r.key, r.json]));
    return metas.flatMap(meta => {
      const json = byKey.get(meta.key);
      return json === undefined ? [] : [{ meta, json }];
    });
  } catch {
    return [];
  }
}

/** How a backup's saved scans are stored under the wallet lock (decided by prepareWalletImport). */
export interface RecordImport {
  /** Keys a sealed record is tried with: it is decrypted, its kid is not trusted */
  open: CryptoKey[];
  /** Lock on and unlocked: every record is (re-)sealed with this data key */
  seal: DataKey | null;
  /** Sealed records stored unopened: their vault is this very one, or adopted with them */
  keepSealed: boolean;
  /** Clear records stored in clear: only while the lock is off */
  clear: boolean;
}

/** Everything as it is in the file (no wallet lock involved). */
const AS_IS: RecordImport = { open: [], seal: null, keepSealed: true, clear: true };

/** A sealed record opened with the first of `keys` that decrypts it, or null. */
async function openWithAny(key: string, json: string, keys: CryptoKey[]): Promise<{ json: string; fields: SealedFields } | null> {
  let kid: unknown;
  try {
    kid = (JSON.parse(json) as { kid?: unknown }).kid;
  } catch {
    return null;
  }
  if (typeof kid !== "string") return null;
  for (const k of keys) {
    const rec = await unsealRecord(key, json, { key: k, kid });
    if (rec !== null) return rec;
  }
  return null;
}

/** The record to store for a backup's entry, or null when it is skipped. Native apps store clear json in their encrypted store. */
async function importRecord({ meta, json }: SavedWalletEntry, how: RecordImport): Promise<SavedWalletEntry | null> {
  if (isSealedJson(json)) {
    if (how.keepSealed && !IS_NATIVE) return { meta: clearMeta(meta), json };
    const rec = await openWithAny(meta.key, json, how.open);
    if (rec === null) return null;
    json = rec.json;
    meta = { ...meta, ...defined(rec.fields) };
  }
  if (IS_NATIVE) return { meta, json };
  if (how.seal) return { meta: clearMeta(meta), json: await seal(meta.key, json, how.seal, sealedFields(meta)) };
  return how.clear ? { meta, json } : null;
}

const defined = <T extends object>(o: T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;

/**
 * Merge saved wallets from a backup: a missing key is added, an existing one
 * keeps whichever snapshot was scanned later. Each record is stored as `how`
 * says (sealed, opened or skipped under the wallet lock). The caps hold as in
 * saveSnapshot (entries over the per-wallet cap are skipped, the least
 * recently scanned are dropped past the total). Returns the count written and
 * the count skipped by the lock; throws SavedWalletError ("quota") when the
 * browser storage is full.
 */
export async function importSavedWallets(entries: unknown[], how: RecordImport = AS_IS): Promise<{ written: number; skipped: number }> {
  if (!enabled()) return { written: 0, skipped: 0 };
  const existing = new Map((await listSavedWallets()).map(m => [m.key, m]));
  const incoming = new Map<string, SavedWalletEntry>();
  for (const e of entries.map(toSavedWalletEntry)) {
    if (!e) continue;
    const cur = existing.get(e.meta.key);
    const dup = incoming.get(e.meta.key);
    if ((!cur || e.meta.scannedAt > cur.scannedAt) && (!dup || e.meta.scannedAt > dup.meta.scannedAt)) incoming.set(e.meta.key, e);
  }
  let skipped = 0;
  for (const e of [...incoming.values()]) {
    const rec = await importRecord(e, how);
    if (rec === null || rec.json.length > MAX_SNAPSHOT_BYTES) {
      incoming.delete(e.meta.key);
      skipped++;
    } else {
      incoming.set(e.meta.key, rec);
    }
  }
  if (incoming.size === 0) return { written: 0, skipped };
  const metas = new Map(existing);
  for (const { meta, json } of incoming.values()) {
    metas.set(meta.key, { key: meta.key, ...defined({ scriptType: meta.scriptType, backend: meta.backend }), scannedAt: meta.scannedAt, size: json.length });
  }
  // Oldest first: drop them until the total fits
  let total = [...metas.values()].reduce((n, m) => n + m.size, 0);
  const evict = new Set<string>();
  for (const m of [...metas.values()].sort((a, b) => a.scannedAt - b.scannedAt)) {
    if (total <= MAX_TOTAL_BYTES) break;
    evict.add(m.key);
    total -= m.size;
  }
  const written = [...incoming.values()].filter(e => !evict.has(e.meta.key));
  let stale = false;
  try {
    if (IS_NATIVE) {
      await nativeWrite(evict, written.map(e => ({ meta: metas.get(e.meta.key) ?? e.meta, json: e.json })));
      return { written: written.length, skipped };
    }
    await run(["meta", "data"], "readwrite", tx => {
      // The lock changed while the records were prepared: nothing clear under a lock, nothing sealed under a key that is gone
      if (how.seal ? !isLockOn() : how.clear && isLockOn()) { stale = true; return; }
      for (const k of evict) { tx.objectStore("meta").delete(k); tx.objectStore("data").delete(k); }
      for (const e of written) {
        tx.objectStore("meta").put(metas.get(e.meta.key));
        tx.objectStore("data").put({ key: e.meta.key, json: e.json });
      }
    });
  } catch (e) {
    if (e instanceof DOMException && e.name === "QuotaExceededError") throw new SavedWalletError("quota");
    throw e;
  }
  return stale ? { written: 0, skipped: skipped + written.length } : { written: written.length, skipped };
}

/** Web: rewrite every record that `f` maps to a new json (and meta fields); returns the count rewritten. */
async function rewriteRecords(f: (key: string, json: string, meta: SavedWalletMeta | undefined) => Promise<{ json: string; meta?: SavedWalletMeta } | null>): Promise<number> {
  // Not gated on the cache setting: records stored before it was turned off are sealed or opened too
  if (IS_NATIVE || typeof indexedDB === "undefined" || indexedDB === null) return 0;
  const rows = await run<{ key: string; json: string }[]>(["data"], "readonly", tx => tx.objectStore("data").getAll());
  // Read after the data: a save in between changes the json, and the compare-and-swap below skips that record
  const metas = await run<SavedWalletMeta[]>(["meta"], "readonly", tx => tx.objectStore("meta").getAll());
  const metaOf = new Map(metas.map(m => [m.key, m]));
  const out: { key: string; was: string; json: string; meta?: SavedWalletMeta }[] = [];
  for (const r of rows) {
    const next = await f(r.key, r.json, metaOf.get(r.key));
    if (next !== null) out.push({ key: r.key, was: r.json, ...next });
  }
  if (out.length === 0) return 0;
  let written = 0;
  await run(["meta", "data"], "readwrite", tx => {
    const meta = tx.objectStore("meta");
    const data = tx.objectStore("data");
    for (const { key, was, json, meta: next } of out) {
      // Compare-and-swap: a record saved meanwhile (the transform awaited crypto) is newer, keep it
      const cur = data.get(key);
      cur.onsuccess = () => {
        if ((cur.result as { json?: string } | undefined)?.json !== was) return;
        written++;
        data.put({ key, json });
        const m = meta.get(key);
        // The meta read with the record (unchanged while its json is), else the stored one
        m.onsuccess = () => { if (m.result) meta.put({ ...(next ?? m.result as SavedWalletMeta), size: json.length }); };
      };
    }
  });
  return written;
}

/** Lock turned on: seal every clear snapshot with the data key (a sealed one is left as is). */
export function sealClearSnapshots(dek: DataKey): Promise<number> {
  return rewriteRecords(async (key, json, meta) => isSealedJson(json)
    ? null
    : { json: await seal(key, json, dek, meta ? sealedFields(meta) : {}), meta: meta && clearMeta(meta) });
}

/** Lock turned off: every snapshot sealed under this data key back to clear json. */
export function openSealedSnapshots(dek: DataKey): Promise<number> {
  return rewriteRecords(async (key, json, meta) => {
    const rec = isSealedJson(json) ? await unsealRecord(key, json, dek) : null;
    return rec && { json: rec.json, meta: meta && { ...meta, ...defined(rec.fields) } };
  });
}

/** "Forgot password": the sealed snapshots (data and meta) go, clear ones stay. */
export async function forgetSealedSnapshots(): Promise<void> {
  // Not gated on the cache setting: sealed data nobody can open always goes
  if (IS_NATIVE || typeof indexedDB === "undefined" || indexedDB === null) return;
  const rows = await run<{ key: string; json: string }[]>(["data"], "readonly", tx => tx.objectStore("data").getAll());
  const sealed = rows.filter(r => isSealedJson(r.json)).map(r => r.key);
  if (sealed.length === 0) return;
  // Other tabs (and a scan running here) learn the wallets are gone
  for (const key of sealed) announce({ type: "forget", key });
  await run(["meta", "data"], "readwrite", tx => {
    for (const k of sealed) { tx.objectStore("meta").delete(k); tx.objectStore("data").delete(k); }
  });
}

/** "Forget this wallet". */
export async function forgetWallet(key: string): Promise<void> {
  announce({ type: "forget", key });
  try {
    if (IS_NATIVE) return await nativeWrite([key], []);
    await run(["meta", "data"], "readwrite", tx => { tx.objectStore("meta").delete(key); tx.objectStore("data").delete(key); });
  } catch {
    // Nothing stored
  }
}

/** Delete every saved wallet (the whole database, no empty shell left). Rejects when another tab keeps it open. */
export async function clearSavedWallets(): Promise<void> {
  announce({ type: "clear" });
  if (IS_NATIVE) {
    await Promise.all([nativeStore.clear(META_NS), nativeStore.clear(DATA_NS)]);
    return;
  }
  if (dbPromise) {
    try { (await dbPromise).close(); } catch { /* never opened */ }
    dbPromise = null;
  }
  if (typeof indexedDB === "undefined" || indexedDB === null) return;
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    let timer: ReturnType<typeof setTimeout> | undefined;
    req.onsuccess = () => { clearTimeout(timer); resolve(); };
    req.onerror = () => { clearTimeout(timer); reject(req.error); };
    // Other tabs close on versionchange; one that does not keeps the delete pending
    req.onblocked = () => { timer = setTimeout(() => reject(new Error("blocked")), CLEAR_BLOCKED_MS); };
  });
}
