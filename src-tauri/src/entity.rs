//! Entity data for the native apps: the EIDX index and the overflow Bloom filter,
//! memory-mapped, so the 95 MB full data costs no heap and opens instantly.
//!
//! Only the data access lives here. The matching logic stays in TypeScript
//! (src/lib/analysis/entity-filter): it gets the core index bytes from
//! `entity_core` and asks `entity_lookup` for the full data in batches. The
//! readers mirror entity-index.ts and filter-loader.ts exactly; the parity
//! vectors in src/lib/analysis/entity-filter/__tests__/entity-vectors.json are
//! checked by both (tests below and entity-vectors.test.ts).
//!
//! Files: the core index ships with the app (a bundle resource on desktop, in the
//! library on Android, where resources are compressed APK assets that cannot be
//! mapped). The full data is downloaded on request into the app data folder,
//! `entity/<tag>/`, verified against the SHA-256 published next to it on the
//! website, and made current by an atomic rename of `entity/current`.

use std::fs::{self, File};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use memmap2::Mmap;
use sha2::{Digest, Sha256};
use tauri::ipc::{Channel, Response};
use tauri::{AppHandle, Manager, State};

/// Category byte -> name. Must match CATEGORY_FROM_BYTE in entity-index.ts.
const CATEGORIES: [&str; 9] = [
    "exchange", "darknet", "scam", "gambling", "payment", "mining", "mixer", "p2p", "unknown",
];
#[cfg_attr(target_os = "android", allow(dead_code))] // Android: include_bytes! literal
const CORE_INDEX: &str = "entity-index.bin";
const FULL_INDEX: &str = "entity-index-full.bin";
const FULL_BLOOM: &str = "entity-filter-full.bin";
/// The website's data folder: the same files the web app loads, plus their hashes.
const DATA_URL: &str = "https://am-i.exposed/data/";
const MANIFEST: &str = "entity-data.json";

enum Bytes {
    Map(Mmap),
    #[allow(dead_code)] // Android core data and tests
    Static(&'static [u8]),
}

impl std::ops::Deref for Bytes {
    type Target = [u8];
    fn deref(&self) -> &[u8] {
        match self {
            Bytes::Map(m) => m,
            Bytes::Static(s) => s,
        }
    }
}

fn map_file(path: &Path) -> Option<Bytes> {
    let file = File::open(path).ok()?;
    // SAFETY: data files are never written in place: downloads go to a new folder
    // and become current by rename, so a mapped file never changes while mapped.
    unsafe { Mmap::map(&file) }.ok().map(Bytes::Map)
}

fn u32_at(b: &[u8], o: usize) -> u32 {
    u32::from_le_bytes([b[o], b[o + 1], b[o + 2], b[o + 3]])
}

/// FNV-1a 32-bit over UTF-16 code units, as `fnv1a` in entity-index.ts (charCodeAt).
fn fnv1a(key: &str, seed: u32) -> u32 {
    key.encode_utf16().fold(seed, |h, c| (h ^ c as u32).wrapping_mul(16_777_619))
}

/// bech32 addresses are case-insensitive and stored lowercase (normalizeAddress).
fn normalize(address: &str) -> std::borrow::Cow<'_, str> {
    if address.starts_with("bc1") || address.starts_with("tb1") {
        address.to_lowercase().into()
    } else {
        address.into()
    }
}

/// EIDX v1/v2: header (20), name table, sorted (hash u32 LE, entity id u16 LE) records.
struct Index {
    data: Bytes,
    names: Vec<String>,
    categories: Vec<&'static str>,
    records: usize,
    count: usize,
    seed: u32,
}

impl Index {
    /// Same checks as parseEntityIndex, except record order: checking it touches
    /// every page of the map. Downloads are hash-verified and the core ships
    /// with the app, so the order is the build script's.
    fn parse(data: Bytes) -> Option<Self> {
        let b = &data[..];
        if b.len() < 20 || &b[..4] != b"EIDX" {
            return None;
        }
        let version = u32_at(b, 4);
        if version != 1 && version != 2 {
            return None;
        }
        let count = u32_at(b, 8) as usize;
        let name_count = u16::from_le_bytes([b[12], b[13]]) as usize;
        let seed = u32_at(b, 14);
        let mut names = Vec::with_capacity(name_count);
        let mut categories = Vec::with_capacity(name_count);
        let mut off = 20;
        for _ in 0..name_count {
            let len = *b.get(off)? as usize;
            off += 1;
            names.push(String::from_utf8_lossy(b.get(off..off + len)?).into_owned());
            off += len;
            if version >= 2 {
                let cat = *b.get(off)? as usize;
                categories.push(CATEGORIES.get(cat).copied().unwrap_or("exchange"));
                off += 1;
            } else {
                categories.push("exchange");
            }
        }
        if count > (b.len() - off) / 6 {
            return None;
        }
        Some(Index { names, categories, records: off, count, seed, data })
    }

    /// The binary search of entity-index.ts step for step, so duplicate hashes
    /// resolve to the same record. Returns the entity id.
    fn search(&self, address: &str) -> Option<usize> {
        let target = fnv1a(&normalize(address), self.seed);
        let (mut lo, mut hi) = (0i64, self.count as i64 - 1);
        while lo <= hi {
            let mid = ((lo + hi) / 2) as usize;
            let o = self.records + mid * 6;
            let hash = u32_at(&self.data, o);
            if hash == target {
                return Some(u16::from_le_bytes([self.data[o + 4], self.data[o + 5]]) as usize);
            }
            if hash < target {
                lo = mid as i64 + 1;
            } else {
                hi = mid as i64 - 1;
            }
        }
        None
    }
}

/// Bloom filter binary v2: header (32) + m, k, seed1, seed2 (16) + bits.
struct Bloom {
    data: Bytes,
    m: u32,
    k: u32,
    seed1: u32,
    seed2: u32,
    address_count: u32,
    fpr: f64,
    build_date: String,
}

impl Bloom {
    fn parse(data: Bytes) -> Option<Self> {
        let b = &data[..];
        if b.len() < 48 || u32_at(b, 0) != 2 {
            return None;
        }
        let date_len = (u32_at(b, 12) as usize).min(16);
        let (m, k) = (u32_at(b, 32), u32_at(b, 36));
        if m == 0 || k == 0 {
            return None;
        }
        Some(Bloom {
            address_count: u32_at(b, 4),
            fpr: u32_at(b, 8) as f64 / 1000.0,
            build_date: String::from_utf8_lossy(&b[16..16 + date_len]).into_owned(),
            m,
            k,
            seed1: u32_at(b, 40),
            seed2: u32_at(b, 44),
            data,
        })
    }

    fn has(&self, address: &str) -> bool {
        let n = normalize(address);
        let (h1, h2) = (fnv1a(&n, self.seed1) as u64, fnv1a(&n, self.seed2) as u64);
        let bits = &self.data[48..];
        (0..self.k as u64).all(|i| {
            let pos = ((h1 + i * h2) % self.m as u64) as u32;
            // JS `pos >> 3` is a signed shift, and a bit past the end reads as unset
            let byte = usize::try_from((pos as i32) >> 3).ok().and_then(|i| bits.get(i)).copied().unwrap_or(0);
            byte & (1 << (pos & 7)) != 0
        })
    }
}

/// What filter.has + lookupEntityName + lookupEntityCategory give for a matching
/// address. No name: known only from the overflow Bloom filter ("Known Entity").
#[derive(serde::Serialize, Debug, PartialEq)]
pub struct Match {
    address: String,
    name: Option<String>,
    category: Option<String>,
}

/// The filter metadata the settings panel shows (FilterMeta without version).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Meta {
    address_count: u64,
    fpr: f64,
    build_date: String,
}

struct Db {
    index: Index,
    bloom: Option<Bloom>,
    /// Folder name under entity/ (downloads only), to compare with the website's
    tag: Option<String>,
}

impl Db {
    fn open(dir: &Path, tag: Option<String>) -> Option<Self> {
        let index = Index::parse(map_file(&dir.join(FULL_INDEX))?)?;
        // As in loadFull: a missing or invalid Bloom file leaves the index alone
        let bloom = map_file(&dir.join(FULL_BLOOM)).and_then(Bloom::parse);
        Some(Db { index, bloom, tag })
    }

    fn lookup(&self, address: &str) -> Option<Match> {
        let name_and_category = match self.index.search(address) {
            Some(eid) => (
                self.index.names.get(eid).cloned(),
                self.index.categories.get(eid).map(|c| c.to_string()),
            ),
            None if self.bloom.as_ref().is_some_and(|b| b.has(address)) => (None, None),
            None => return None,
        };
        let (name, category) = name_and_category;
        Some(Match { address: address.to_owned(), name, category })
    }

    fn meta(&self) -> Meta {
        Meta {
            address_count: self.index.count as u64 + self.bloom.as_ref().map_or(0, |b| b.address_count as u64),
            fpr: self.bloom.as_ref().map_or(0.0, |b| b.fpr),
            build_date: self.bloom.as_ref().map(|b| b.build_date.clone()).unwrap_or_default(),
        }
    }
}

#[derive(Default)]
pub struct Entity {
    core: Mutex<Option<Arc<Db>>>,
    full: Mutex<Option<Arc<Db>>>,
    /// One download at a time
    downloading: tokio::sync::Mutex<()>,
}

fn entity_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("entity"))
}

#[cfg(target_os = "android")]
fn core_bytes(_app: &AppHandle) -> Option<Bytes> {
    Some(Bytes::Static(include_bytes!("../../public/data/entity-index.bin")))
}

#[cfg(not(target_os = "android"))]
fn core_bytes(app: &AppHandle) -> Option<Bytes> {
    map_file(&app.path().resource_dir().ok()?.join("data").join(CORE_INDEX))
}

fn core(app: &AppHandle, state: &Entity) -> Result<Arc<Db>, String> {
    let mut core = state.core.lock().unwrap();
    if let Some(db) = core.as_ref() {
        return Ok(db.clone());
    }
    let index = core_bytes(app).and_then(Index::parse).ok_or("core entity data missing")?;
    let db = Arc::new(Db { index, bloom: None, tag: None });
    *core = Some(db.clone());
    Ok(db)
}

/// The installed full data: the current download, else full data shipped as a
/// resource (a desktop build may bundle it). `cleanup`: also remove leftover
/// download folders (never while a download is writing one).
fn find_full(app: &AppHandle, cleanup: bool) -> Option<Db> {
    let dir = entity_dir(app).ok()?;
    let tag = fs::read_to_string(dir.join("current")).ok().map(|t| t.trim().to_owned());
    if let Some(entries) = fs::read_dir(&dir).ok().filter(|_| cleanup) {
        for e in entries.flatten() {
            if e.path().is_dir() && Some(e.file_name().to_string_lossy().as_ref()) != tag.as_deref() {
                let _ = fs::remove_dir_all(e.path());
            }
        }
    }
    if let Some(db) = tag.and_then(|t| Db::open(&dir.join(&t), Some(t))) {
        return Some(db);
    }
    Db::open(&app.path().resource_dir().ok()?.join("data"), None)
}

/// Core index bytes for the TypeScript parser (lookups on core data stay synchronous).
#[tauri::command]
pub async fn entity_core(app: AppHandle, state: State<'_, Entity>) -> Result<Response, String> {
    Ok(Response::new(core(&app, &state)?.index.data.to_vec()))
}

/// Opens the installed full data; null when there is none.
#[tauri::command]
pub async fn entity_full_open(app: AppHandle, state: State<'_, Entity>) -> Result<Option<Meta>, String> {
    let idle = state.downloading.try_lock().is_ok();
    let mut full = state.full.lock().unwrap();
    if full.is_none() {
        *full = find_full(&app, idle).map(Arc::new);
    }
    Ok(full.as_ref().map(|db| db.meta()))
}

/// Matches for a batch of addresses, from the full data when open, else the core.
#[tauri::command]
pub async fn entity_lookup(
    app: AppHandle,
    state: State<'_, Entity>,
    addresses: Vec<String>,
) -> Result<Vec<Match>, String> {
    let full = state.full.lock().unwrap().clone();
    let db = match full {
        Some(db) => db,
        None => core(&app, &state)?,
    };
    Ok(addresses.iter().filter_map(|a| db.lookup(a)).collect())
}

#[derive(serde::Deserialize)]
struct FileInfo {
    sha256: String,
    size: u64,
}

#[derive(serde::Deserialize)]
struct Manifest {
    files: std::collections::HashMap<String, FileInfo>,
}

impl Manifest {
    fn file(&self, name: &str) -> Result<&FileInfo, String> {
        let f = self.files.get(name).ok_or_else(|| format!("{name} missing from the manifest"))?;
        if f.sha256.len() != 64 || !f.sha256.bytes().all(|c| c.is_ascii_hexdigit()) {
            return Err(format!("bad hash for {name}"));
        }
        Ok(f)
    }

    /// Folder name for this data set: changes whenever either file does.
    fn tag(&self) -> Result<String, String> {
        Ok(format!("{}-{}", &self.file(FULL_INDEX)?.sha256[..16], &self.file(FULL_BLOOM)?.sha256[..16]).to_lowercase())
    }
}

async fn manifest(client: &reqwest::Client) -> Result<Manifest, String> {
    let res = client.get(format!("{DATA_URL}{MANIFEST}")).send().await.map_err(|e| e.to_string())?;
    res.error_for_status().map_err(|e| e.to_string())?.json().await.map_err(|e| e.to_string())
}

/// True when the website has other full data than the downloaded set.
#[tauri::command]
pub async fn entity_full_check(
    state: State<'_, Entity>,
    http: State<'_, crate::http::Http>,
    proxy: Option<String>,
) -> Result<bool, String> {
    let Some(tag) = state.full.lock().unwrap().as_ref().and_then(|db| db.tag.clone()) else {
        return Ok(false);
    };
    let client = http.client(proxy.as_deref())?;
    Ok(manifest(&client).await?.tag()? != tag)
}

/// Downloads `name` into `dir`, checking size and SHA-256 before it gets its name.
async fn download(
    client: &reqwest::Client,
    dir: &Path,
    name: &str,
    info: &FileInfo,
    done: &mut u64,
    total: u64,
    progress: &Channel<(u64, u64)>,
) -> Result<(), String> {
    let mut res = client
        .get(format!("{DATA_URL}{name}"))
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| e.to_string())?;
    let part = dir.join(format!("{name}.part"));
    let mut file = File::create(&part).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut size = 0u64;
    while let Some(chunk) = res.chunk().await.map_err(|e| e.to_string())? {
        file.write_all(&chunk).map_err(|e| e.to_string())?;
        hash.update(&chunk);
        size += chunk.len() as u64;
        *done += chunk.len() as u64;
        let _ = progress.send((*done, total));
    }
    file.sync_all().map_err(|e| e.to_string())?;
    let digest: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
    if size != info.size || !digest.eq_ignore_ascii_case(&info.sha256) {
        let _ = fs::remove_file(&part);
        return Err(format!("{name}: checksum mismatch"));
    }
    fs::rename(&part, dir.join(name)).map_err(|e| e.to_string())
}

/// Downloads the website's full data (through the configured proxy), verifies it
/// and swaps it in. Already current: no download.
#[tauri::command]
pub async fn entity_full_download(
    app: AppHandle,
    state: State<'_, Entity>,
    http: State<'_, crate::http::Http>,
    proxy: Option<String>,
    on_progress: Channel<(u64, u64)>,
) -> Result<Meta, String> {
    let _one = state.downloading.lock().await;
    let client = http.client(proxy.as_deref())?;
    let manifest = manifest(&client).await?;
    let tag = manifest.tag()?;
    if let Some(db) = state.full.lock().unwrap().as_ref().filter(|db| db.tag.as_deref() == Some(&tag)) {
        return Ok(db.meta());
    }
    let root = entity_dir(&app)?;
    let dir = root.join(&tag);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let (index, bloom) = (manifest.file(FULL_INDEX)?, manifest.file(FULL_BLOOM)?);
    let (total, mut done) = (index.size + bloom.size, 0);
    for (name, info) in [(FULL_INDEX, index), (FULL_BLOOM, bloom)] {
        if let Err(e) = download(&client, &dir, name, info, &mut done, total, &on_progress).await {
            let _ = fs::remove_dir_all(&dir);
            return Err(e);
        }
    }
    let db = Db::open(&dir, Some(tag.clone())).ok_or("downloaded entity data is invalid")?;
    let meta = db.meta();
    // Atomic switch: `current` names the folder in use
    let tmp = root.join("current.tmp");
    fs::write(&tmp, &tag).map_err(|e| e.to_string())?;
    fs::rename(&tmp, root.join("current")).map_err(|e| e.to_string())?;
    let old = state.full.lock().unwrap().replace(Arc::new(db));
    // Unmap the old set before deleting it (Windows cannot delete mapped files);
    // a lookup still holding it keeps it alive and the folder goes on next launch.
    if let Some(old) = old.and_then(|db| Arc::try_unwrap(db).ok()) {
        let old_tag = old.tag.clone();
        drop(old);
        if let Some(t) = old_tag {
            let _ = fs::remove_dir_all(root.join(t));
        }
    }
    Ok(meta)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;
    use std::time::Instant;

    #[derive(serde::Deserialize)]
    struct Expected {
        name: Option<String>,
        category: Option<String>,
    }

    fn data(name: &str) -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../public/data").join(name)
    }

    fn core_db() -> Db {
        Db { index: Index::parse(map_file(&data(CORE_INDEX)).unwrap()).unwrap(), bloom: None, tag: None }
    }

    fn full_db() -> Db {
        Db::open(&data(""), None).unwrap()
    }

    /// Same vectors as entity-vectors.test.ts (TypeScript readers).
    #[test]
    fn parity_vectors() {
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../src/lib/analysis/entity-filter/__tests__/entity-vectors.json");
        let vectors: BTreeMap<String, serde_json::Value> =
            serde_json::from_str(&fs::read_to_string(path).unwrap()).unwrap();
        for (level, db) in [("core", core_db()), ("full", full_db())] {
            let cases: BTreeMap<String, Option<Expected>> = serde_json::from_value(vectors[level].clone()).unwrap();
            assert!(cases.values().any(|c| c.is_some()) && cases.values().any(|c| c.is_none()));
            for (address, want) in cases {
                let got = db.lookup(&address);
                let want = want.map(|w| Match { address: address.clone(), name: w.name, category: w.category });
                assert_eq!(got, want, "{level} {address}");
            }
        }
    }

    #[test]
    fn rejects_bad_headers() {
        assert!(Index::parse(Bytes::Static(b"EIDX")).is_none());
        assert!(Index::parse(Bytes::Static(&[0; 32])).is_none());
        // Claims one record but has none
        let mut h = b"EIDX".to_vec();
        h.extend([2, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
        assert!(Index::parse(Bytes::Static(h.leak())).is_none());
        // Degenerate Bloom (m = 0) would match everything
        let mut b = vec![0u8; 48];
        b[0] = 2;
        assert!(Bloom::parse(Bytes::Static(b.leak())).is_none());
    }

    fn rss_kb() -> u64 {
        let s = fs::read_to_string("/proc/self/status").unwrap_or_default();
        s.lines().find(|l| l.starts_with("VmRSS:")).and_then(|l| l.split_whitespace().nth(1)?.parse().ok()).unwrap_or(0)
    }

    /// Numbers for docs: `cargo test --release bench -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn bench_full() {
        let rss0 = rss_kb();
        let t = Instant::now();
        let db = full_db();
        let open = t.elapsed();
        let rss_open = rss_kb();
        let t = Instant::now();
        let first = db.lookup("bc1qm34lsc65zpw79lxes69zkqmk6ee3ewf0j77s3h");
        let first_t = t.elapsed();
        let addrs: Vec<String> = (0..1000).map(|i| format!("bc1qbenchmarkaddress{i:020}")).collect();
        let t = Instant::now();
        let hits = addrs.iter().filter_map(|a| db.lookup(a)).count();
        let batch = t.elapsed();
        let rss_batch = rss_kb();
        let t = Instant::now();
        addrs.iter().filter_map(|a| db.lookup(a)).count();
        let again = t.elapsed();
        println!(
            "open {open:?} (RSS +{} KB), first lookup {first_t:?} ({}), 1000 batch {batch:?} ({hits} hits, RSS +{} KB), same batch again {again:?}",
            rss_open - rss0,
            first.is_some(),
            rss_batch - rss0
        );
    }
}
