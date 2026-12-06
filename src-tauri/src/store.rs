//! Encrypted store (roadmap 6.4): one SQLCipher database in the app data folder,
//! key-value rows per namespace. The frontend keeps its storage interface
//! (src/lib/platform.ts `storage`); only native builds use this.
//!
//! The key is 32 random bytes, used raw (no PBKDF2 inside SQLCipher). It comes from:
//! - Android: the frontend, which gets it from the Kotlin plugin (wrapped by an Android
//!   Keystore key, behind BiometricPrompt when the app lock is on)
//! - desktop: the OS keychain, or with a passphrase (app lock on, or Linux without
//!   Secret Service) Argon2id(passphrase, salt), the salt stored next to the database.
//!   A salt file means passphrase mode.
//!
//! Errors reach the frontend as short codes: "passphrase", "no-keyring",
//! "keyring-unavailable", "keyring-missing", "wrong-key", "locked".

use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

use rusqlite::{params, Connection, OptionalExtension};
use tauri::{AppHandle, Manager, State};

const DB_FILE: &str = "store.db";
const SALT_FILE: &str = "store.salt";
#[cfg(desktop)]
const KEYRING_SERVICE: &str = "am-i-exposed";
#[cfg(desktop)]
const KEYRING_USER: &str = "store-key";

type Key = [u8; 32];

struct Open {
    conn: Connection,
    key: Key,
}

#[derive(Default)]
pub struct Store(Mutex<Option<Open>>);

fn err(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

fn unhex(s: &str) -> Option<Key> {
    if s.len() != 64 {
        return None;
    }
    let mut k = [0u8; 32];
    for (i, byte) in k.iter_mut().enumerate() {
        *byte = u8::from_str_radix(s.get(i * 2..i * 2 + 2)?, 16).ok()?;
    }
    Some(k)
}

fn random<const N: usize>() -> Result<[u8; N], String> {
    let mut b = [0u8; N];
    getrandom::fill(&mut b).map_err(err)?;
    Ok(b)
}

fn derive(passphrase: &str, salt: &[u8]) -> Result<Key, String> {
    use argon2::{Algorithm, Argon2, Params, Version};
    // 64 MiB, 3 passes: about half a second on a laptop, once per unlock
    let params = Params::new(64 * 1024, 3, 1, Some(32)).map_err(err)?;
    let mut key = [0u8; 32];
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(passphrase.as_bytes(), salt, &mut key)
        .map_err(err)?;
    Ok(key)
}

/// Opens (or creates) the database with `key`; "wrong-key" when it does not decrypt.
fn open_db(path: &Path, key: &Key) -> Result<Connection, String> {
    let conn = Connection::open(path).map_err(err)?;
    // No SQLCipher messages in stderr / logcat (a wrong key logs HMAC errors)
    conn.execute_batch("PRAGMA cipher_log_level = NONE;").map_err(err)?;
    conn.execute_batch(&format!("PRAGMA key = \"x'{}'\";", hex(key))).map_err(err)?;
    // A wrong key shows only on the first read
    conn.query_row("SELECT count(*) FROM sqlite_master", [], |_| Ok(()))
        .map_err(|_| "wrong-key".to_string())?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS kv (ns TEXT NOT NULL, k TEXT NOT NULL, v TEXT NOT NULL, PRIMARY KEY (ns, k));",
    )
    .map_err(err)?;
    Ok(conn)
}

fn rekey(conn: &Connection, key: &Key) -> Result<(), String> {
    conn.execute_batch(&format!("PRAGMA rekey = \"x'{}'\";", hex(key))).map_err(err)
}

fn get(conn: &Connection, ns: &str, k: &str) -> Result<Option<String>, String> {
    conn.query_row("SELECT v FROM kv WHERE ns = ?1 AND k = ?2", params![ns, k], |r| r.get(0))
        .optional()
        .map_err(err)
}

fn get_all(conn: &Connection, ns: &str) -> Result<Vec<(String, String)>, String> {
    let mut st = conn.prepare("SELECT k, v FROM kv WHERE ns = ?1 ORDER BY rowid").map_err(err)?;
    let rows = st.query_map(params![ns], |r| Ok((r.get(0)?, r.get(1)?))).map_err(err)?;
    rows.collect::<Result<_, _>>().map_err(err)
}

/// Sets (Some) or deletes (None) keys in one transaction. A replaced row gets a new
/// rowid, so rowid order is write order (what `evict` relies on).
fn write(conn: &mut Connection, ns: &str, entries: &[(String, Option<String>)]) -> Result<(), String> {
    let tx = conn.transaction().map_err(err)?;
    for (k, v) in entries {
        match v {
            Some(v) => tx.execute("INSERT OR REPLACE INTO kv (ns, k, v) VALUES (?1, ?2, ?3)", params![ns, k, v]),
            None => tx.execute("DELETE FROM kv WHERE ns = ?1 AND k = ?2", params![ns, k]),
        }
        .map_err(err)?;
    }
    tx.commit().map_err(err)
}

fn count(conn: &Connection, ns: &str) -> Result<u32, String> {
    conn.query_row("SELECT count(*) FROM kv WHERE ns = ?1", params![ns], |r| r.get(0)).map_err(err)
}

/// Deletes the oldest-written rows of `ns` beyond `max`; returns how many.
fn evict(conn: &Connection, ns: &str, max: u32) -> Result<u32, String> {
    let n = count(conn, ns)?;
    if n <= max {
        return Ok(0);
    }
    conn.execute(
        "DELETE FROM kv WHERE rowid IN (SELECT rowid FROM kv WHERE ns = ?1 ORDER BY rowid LIMIT ?2)",
        params![ns, n - max],
    )
    .map_err(err)?;
    Ok(n - max)
}

fn wipe_files(dir: &Path) {
    for f in [DB_FILE, "store.db-journal", "store.db-wal", "store.db-shm", SALT_FILE] {
        let _ = fs::remove_file(dir.join(f));
    }
}

fn dir(app: &AppHandle) -> Result<PathBuf, String> {
    let d = app.path().app_data_dir().map_err(err)?;
    fs::create_dir_all(&d).map_err(err)?;
    Ok(d)
}

#[cfg(desktop)]
fn keyring_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYRING_SERVICE, KEYRING_USER).map_err(err)
}

/// Which key opens the store, and the mode it is in ("key", "passphrase", "keyring").
fn resolve_key(dir: &Path, key: Option<String>, passphrase: Option<String>) -> Result<(Key, &'static str), String> {
    if let Some(k) = key {
        return unhex(&k).map(|k| (k, "key")).ok_or_else(|| "bad-key".to_string());
    }
    let db_exists = dir.join(DB_FILE).exists();
    let salt_path = dir.join(SALT_FILE);
    match (fs::read(&salt_path).ok(), passphrase) {
        (Some(salt), Some(p)) => return Ok((derive(&p, &salt)?, "passphrase")),
        (Some(_), None) => return Err("passphrase".into()),
        // First run without a keychain: the passphrase creates the store
        (None, Some(p)) if !db_exists => {
            let salt = random::<16>()?;
            fs::write(&salt_path, salt).map_err(err)?;
            return Ok((derive(&p, &salt)?, "passphrase"));
        }
        _ => {}
    }
    #[cfg(desktop)]
    {
        let entry = keyring_entry()?;
        match entry.get_password() {
            Ok(h) => unhex(&h).map(|k| (k, "keyring")).ok_or_else(|| "keyring-missing".to_string()),
            // The key is gone: the existing data cannot be decrypted
            Err(keyring::Error::NoEntry) if db_exists => Err("keyring-missing".into()),
            Err(keyring::Error::NoEntry) => {
                let k = random::<32>()?;
                entry.set_password(&hex(&k)).map_err(|_| "no-keyring".to_string())?;
                Ok((k, "keyring"))
            }
            Err(_) if db_exists => Err("keyring-unavailable".into()),
            Err(_) => Err("no-keyring".into()),
        }
    }
    #[cfg(not(desktop))]
    Err("no-key".into())
}

fn with<T>(store: &State<'_, Store>, f: impl FnOnce(&mut Open) -> Result<T, String>) -> Result<T, String> {
    let mut g = store.0.lock().map_err(err)?;
    f(g.as_mut().ok_or_else(|| "locked".to_string())?)
}

/// Opens the store. `key` (hex, Android) or `passphrase`; neither: the OS keychain.
/// Returns the mode: "key", "passphrase" or "keyring".
#[tauri::command]
pub async fn store_open(
    app: AppHandle,
    store: State<'_, Store>,
    key: Option<String>,
    passphrase: Option<String>,
) -> Result<&'static str, String> {
    let d = dir(&app)?;
    let (key, mode) = resolve_key(&d, key, passphrase)?;
    let conn = open_db(&d.join(DB_FILE), &key)?;
    *store.0.lock().map_err(err)? = Some(Open { conn, key });
    Ok(mode)
}

/// App lock (desktop): does this passphrase open the store?
#[tauri::command]
pub async fn store_verify(app: AppHandle, store: State<'_, Store>, passphrase: String) -> Result<bool, String> {
    let salt = fs::read(dir(&app)?.join(SALT_FILE)).map_err(|_| "no-passphrase".to_string())?;
    let k = derive(&passphrase, &salt)?;
    with(&store, |o| Ok(o.key == k))
}

/// Desktop: Some = protect the store with this passphrase (app lock on, keychain entry
/// removed); None = back to a random key in the OS keychain.
// ponytail: a crash between the rekey and the salt file change leaves the store
// unopenable (wipe recovers); a two-phase switch if it ever happens
#[tauri::command]
pub async fn store_set_passphrase(app: AppHandle, store: State<'_, Store>, passphrase: Option<String>) -> Result<(), String> {
    let d = dir(&app)?;
    let salt_path = d.join(SALT_FILE);
    with(&store, |o| {
        match passphrase {
            Some(p) => {
                let salt = random::<16>()?;
                let k = derive(&p, &salt)?;
                rekey(&o.conn, &k)?;
                fs::write(&salt_path, salt).map_err(err)?;
                o.key = k;
                #[cfg(desktop)]
                let _ = keyring_entry()?.delete_credential();
            }
            None => {
                #[cfg(desktop)]
                {
                    let k = random::<32>()?;
                    keyring_entry()?.set_password(&hex(&k)).map_err(|_| "no-keyring".to_string())?;
                    rekey(&o.conn, &k)?;
                    let _ = fs::remove_file(&salt_path);
                    o.key = k;
                }
                #[cfg(not(desktop))]
                return Err("no-keyring".into());
            }
        }
        Ok(())
    })
}

#[tauri::command]
pub async fn store_get(store: State<'_, Store>, ns: String, k: String) -> Result<Option<String>, String> {
    with(&store, |o| get(&o.conn, &ns, &k))
}

#[tauri::command]
pub async fn store_get_all(store: State<'_, Store>, ns: String) -> Result<Vec<(String, String)>, String> {
    with(&store, |o| get_all(&o.conn, &ns))
}

#[tauri::command]
pub async fn store_write(store: State<'_, Store>, ns: String, entries: Vec<(String, Option<String>)>) -> Result<(), String> {
    with(&store, |o| write(&mut o.conn, &ns, &entries))
}

#[tauri::command]
pub async fn store_clear(store: State<'_, Store>, ns: String) -> Result<(), String> {
    with(&store, |o| o.conn.execute("DELETE FROM kv WHERE ns = ?1", params![ns]).map(|_| ()).map_err(err))
}

#[tauri::command]
pub async fn store_count(store: State<'_, Store>, ns: String) -> Result<u32, String> {
    with(&store, |o| count(&o.conn, &ns))
}

#[tauri::command]
pub async fn store_evict(store: State<'_, Store>, ns: String, max: u32) -> Result<u32, String> {
    with(&store, |o| evict(&o.conn, &ns, max))
}

/// Wipe all data: closes the store, deletes its files and the keychain entry.
#[tauri::command]
pub async fn store_wipe(app: AppHandle, store: State<'_, Store>) -> Result<(), String> {
    store.0.lock().map_err(err)?.take();
    wipe_files(&dir(&app)?);
    #[cfg(desktop)]
    if let Ok(e) = keyring_entry() {
        let _ = e.delete_credential();
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ami-store-test-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn open_write_read_reopen() {
        let d = tmp("open");
        let key = random::<32>().unwrap();
        let mut c = open_db(&d.join(DB_FILE), &key).unwrap();
        write(&mut c, "local", &[("a".into(), Some("1".into())), ("b".into(), Some("2".into()))]).unwrap();
        write(&mut c, "local", &[("a".into(), None)]).unwrap();
        write(&mut c, "cache", &[("a".into(), Some("x".into()))]).unwrap();
        drop(c);
        let c = open_db(&d.join(DB_FILE), &key).unwrap();
        assert_eq!(get(&c, "local", "a").unwrap(), None);
        assert_eq!(get_all(&c, "local").unwrap(), vec![("b".to_string(), "2".to_string())]);
        assert_eq!(get(&c, "cache", "a").unwrap().as_deref(), Some("x"));
        // Encrypted on disk: no plaintext SQLite header
        assert!(!fs::read(d.join(DB_FILE)).unwrap().starts_with(b"SQLite format 3"));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn wrong_key_fails() {
        let d = tmp("wrong");
        let mut c = open_db(&d.join(DB_FILE), &[1; 32]).unwrap();
        write(&mut c, "local", &[("a".into(), Some("1".into()))]).unwrap();
        drop(c);
        assert_eq!(open_db(&d.join(DB_FILE), &[2; 32]).err().as_deref(), Some("wrong-key"));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn migrate_key_to_passphrase() {
        let d = tmp("rekey");
        let mut c = open_db(&d.join(DB_FILE), &[1; 32]).unwrap();
        write(&mut c, "local", &[("a".into(), Some("1".into()))]).unwrap();
        let salt = random::<16>().unwrap();
        let k = derive("correct horse", &salt).unwrap();
        assert_eq!(k, derive("correct horse", &salt).unwrap());
        assert_ne!(k, derive("wrong horse", &salt).unwrap());
        rekey(&c, &k).unwrap();
        drop(c);
        assert!(open_db(&d.join(DB_FILE), &[1; 32]).is_err());
        let c = open_db(&d.join(DB_FILE), &k).unwrap();
        assert_eq!(get(&c, "local", "a").unwrap().as_deref(), Some("1"));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn passphrase_mode_first_run_and_resolve() {
        let d = tmp("resolve");
        // Hex key (Android)
        let (k, mode) = resolve_key(&d, Some(hex(&[7; 32])), None).unwrap();
        assert_eq!((k, mode), ([7; 32], "key"));
        assert_eq!(resolve_key(&d, Some("zz".into()), None).err().as_deref(), Some("bad-key"));
        // First run with a passphrase writes the salt; later runs ask for it
        let (k1, mode) = resolve_key(&d, None, Some("pw".into())).unwrap();
        assert_eq!(mode, "passphrase");
        open_db(&d.join(DB_FILE), &k1).unwrap();
        assert_eq!(resolve_key(&d, None, None).err().as_deref(), Some("passphrase"));
        let (k2, _) = resolve_key(&d, None, Some("pw".into())).unwrap();
        assert_eq!(k1, k2);
        let (k3, _) = resolve_key(&d, None, Some("nope".into())).unwrap();
        assert_eq!(open_db(&d.join(DB_FILE), &k3).err().as_deref(), Some("wrong-key"));
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn evict_oldest_and_wipe() {
        let d = tmp("wipe");
        let mut c = open_db(&d.join(DB_FILE), &[3; 32]).unwrap();
        let rows: Vec<_> = (0..10).map(|i| (format!("k{i}"), Some(i.to_string()))).collect();
        write(&mut c, "cache", &rows).unwrap();
        // Rewriting k0 makes it the newest
        write(&mut c, "cache", &[("k0".into(), Some("new".into()))]).unwrap();
        assert_eq!(evict(&c, "cache", 4).unwrap(), 6);
        let left: Vec<String> = get_all(&c, "cache").unwrap().into_iter().map(|(k, _)| k).collect();
        assert_eq!(left, ["k7", "k8", "k9", "k0"]);
        assert_eq!(evict(&c, "cache", 4).unwrap(), 0);
        drop(c);
        fs::write(d.join(SALT_FILE), b"salt").unwrap();
        wipe_files(&d);
        assert!(!d.join(DB_FILE).exists() && !d.join(SALT_FILE).exists());
        let _ = fs::remove_dir_all(&d);
    }
}
