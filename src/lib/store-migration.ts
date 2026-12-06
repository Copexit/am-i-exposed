/**
 * One-time move of user data into the encrypted store (native apps, roadmap 6.4):
 * the localStorage keys in SECURE_LOCAL_KEYS and the saved wallets (IndexedDB
 * "aie-wallets"). The response cache ("aie-cache") is a cache: deleted, not copied.
 * The sources are cleared only after the store holds everything.
 */
import { SECURE_LOCAL_KEYS, deleteIdb, nativeStore, storage } from "@/lib/platform";

const DONE_NS = "meta";
const DONE_KEY = "migrated";

/** All rows of one object store; [] when the database or store does not exist. Rejects on read errors. */
function idbReadAll<T>(dbName: string, storeName: string): Promise<T[]> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined" || indexedDB === null) return resolve([]);
    const req = indexedDB.open(dbName);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(storeName)) {
        db.close();
        return resolve([]);
      }
      const get = db.transaction(storeName, "readonly").objectStore(storeName).getAll();
      get.onsuccess = () => { db.close(); resolve(get.result as T[]); };
      get.onerror = () => { db.close(); reject(get.error); };
    };
  });
}

/** Runs once per store (a marker in the store); safe to call at every unlock. */
export async function migrateToStore(): Promise<void> {
  if (await nativeStore.get(DONE_NS, DONE_KEY)) return;

  const local: [string, string][] = [];
  for (const k of SECURE_LOCAL_KEYS) {
    const v = localStorage.getItem(k);
    if (v !== null) local.push([k, v]);
  }
  const metas = await idbReadAll<{ key: string }>("aie-wallets", "meta");
  const data = await idbReadAll<{ key: string; json: string }>("aie-wallets", "data");

  if (local.length > 0) await nativeStore.write("local", local);
  if (metas.length > 0) await nativeStore.write("wallet-meta", metas.map((m): [string, string] => [m.key, JSON.stringify(m)]));
  if (data.length > 0) await nativeStore.write("wallet-data", data.map((d): [string, string] => [d.key, d.json]));
  await nativeStore.write(DONE_NS, [[DONE_KEY, String(Date.now())]]);

  // Everything is in the store: refresh the synchronous copy, then clear the plain copies
  for (const [k, v] of local) storage.setItem(k, v);
  for (const k of SECURE_LOCAL_KEYS) localStorage.removeItem(k);
  await Promise.all([deleteIdb("aie-wallets"), deleteIdb("aie-cache")]);
}
