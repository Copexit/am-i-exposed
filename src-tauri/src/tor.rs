//! Built-in Tor (Arti), roadmap 6.5.
//!
//! Arti runs inside the app and serves a SOCKS5 port on 127.0.0.1 (random port),
//! so every existing proxy path works unchanged: the reqwest clients in http.rs
//! (and entity downloads through them), the desktop updater and the Android APK
//! download. The webview passes the sentinel proxy `builtin-tor`; http.rs swaps it
//! for this port, and refuses the request while Tor is off or still connecting.
//! There is never a fallback to a direct connection.
//!
//! State (consensus cache, guards) lives in `<app data>/tor`, deleted by Wipe all data.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use arti_client::config::TorClientConfigBuilder;
use arti_client::TorClient;
use tauri::async_runtime::JoinHandle;
use tauri::{AppHandle, Manager};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tor_rtcompat::PreferredRuntime;

/// Proxy value the webview sends for "use built-in Tor" (src/lib/platform.ts BUILTIN_TOR_PROXY).
pub const BUILTIN: &str = "builtin-tor";

type Client = Arc<TorClient<PreferredRuntime>>;

struct Running {
    client: Client,
    port: u16,
    ready: Arc<AtomicBool>,
    error: Arc<Mutex<Option<String>>>,
    tasks: Vec<JoinHandle<()>>,
}

impl Drop for Running {
    fn drop(&mut self) {
        self.tasks.iter().for_each(JoinHandle::abort);
    }
}

static STATE: Mutex<Option<Running>> = Mutex::new(None);

/// SOCKS5 username and password (RFC 1929), random per app run, so other local
/// apps cannot use the app's Tor. Only the app's own clients get the URL.
fn creds() -> &'static (String, String) {
    static C: OnceLock<(String, String)> = OnceLock::new();
    C.get_or_init(|| {
        let mut b = [0u8; 32];
        getrandom::fill(&mut b).expect("OS random source");
        let hex = |x: &[u8]| x.iter().map(|v| format!("{v:02x}")).collect::<String>();
        (hex(&b[..16]), hex(&b[16..]))
    })
}

/// The SOCKS5 URL of the built-in Tor, or why it cannot be used yet.
pub fn proxy_url() -> Result<String, String> {
    match &*STATE.lock().unwrap() {
        Some(r) if r.ready.load(Ordering::Acquire) => {
            let (u, p) = creds();
            Ok(format!("socks5h://{u}:{p}@127.0.0.1:{}", r.port))
        }
        Some(_) => Err("Built-in Tor is still connecting".into()),
        None => Err("Built-in Tor is off".into()),
    }
}

fn dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(|e| e.to_string())?.join("tor"))
}

fn spawn_bootstrap(client: Client, ready: Arc<AtomicBool>, error: Arc<Mutex<Option<String>>>) -> JoinHandle<()> {
    tauri::async_runtime::spawn(async move {
        match client.bootstrap().await {
            Ok(()) => ready.store(true, Ordering::Release),
            Err(e) => *error.lock().unwrap() = Some(e.to_string()),
        }
    })
}

/// Starts Arti (or retries a failed bootstrap). Returns at once; poll `tor_status`.
#[tauri::command]
pub async fn tor_start(app: AppHandle) -> Result<(), String> {
    start(dir(&app)?)
}

/// Needs a Tokio runtime context (Arti picks up the current one).
fn start(d: PathBuf) -> Result<(), String> {
    let mut state = STATE.lock().unwrap();
    if let Some(r) = state.as_mut() {
        if r.error.lock().unwrap().take().is_some() {
            r.tasks.push(spawn_bootstrap(r.client.clone(), r.ready.clone(), r.error.clone()));
        }
        return Ok(());
    }
    #[allow(unused_mut)]
    let mut cfg = TorClientConfigBuilder::from_directories(d.join("state"), d.join("cache"));
    // The app sandbox already protects the data folder; Arti's ownership checks of
    // its parents fail there (owned by the system)
    #[cfg(target_os = "android")]
    cfg.storage().permissions().dangerously_trust_everyone();
    let cfg = cfg.build().map_err(|e| e.to_string())?;
    let client = TorClient::builder().config(cfg).create_unbootstrapped().map_err(|e| e.to_string())?;

    let std_listener = std::net::TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    std_listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let port = std_listener.local_addr().map_err(|e| e.to_string())?.port();
    let listener = tokio::net::TcpListener::from_std(std_listener).map_err(|e| e.to_string())?;
    let c = client.clone();
    let accept = tauri::async_runtime::spawn(async move {
        while let Ok((s, _)) = listener.accept().await {
            let c = c.clone();
            tauri::async_runtime::spawn(async move {
                let _ = serve(c, s).await;
            });
        }
    });
    let ready = Arc::new(AtomicBool::new(false));
    let error = Arc::new(Mutex::new(None));
    let boot = spawn_bootstrap(client.clone(), ready.clone(), error.clone());
    *state = Some(Running { client, port, ready, error, tasks: vec![accept, boot] });
    Ok(())
}

/// Stops Arti: the SOCKS port closes and requests through it fail.
#[tauri::command]
pub fn tor_stop() {
    STATE.lock().unwrap().take();
}

#[derive(serde::Serialize, Default, Debug, PartialEq)]
pub struct Status {
    on: bool,
    ready: bool,
    /// 0-100
    progress: u8,
    error: Option<String>,
}

#[tauri::command]
pub fn tor_status() -> Status {
    match &*STATE.lock().unwrap() {
        None => Status::default(),
        Some(r) => {
            let ready = r.ready.load(Ordering::Acquire);
            let boot = r.client.bootstrap_status();
            let progress = if ready { 100 } else { (boot.as_frac() * 100.0).clamp(0.0, 99.0) as u8 };
            let error = r.error.lock().unwrap().clone().or_else(|| boot.blocked().map(|b| b.to_string()));
            Status { on: true, ready, progress, error }
        }
    }
}

/// The SOCKS5 URL for requests made outside http.rs (desktop updater, Android APK download).
#[tauri::command]
pub fn tor_proxy() -> Result<String, String> {
    proxy_url()
}

/// Wipe all data: stops Arti and deletes its state and cache.
#[tauri::command]
pub fn tor_wipe(app: AppHandle) -> Result<(), String> {
    tor_stop();
    match std::fs::remove_dir_all(dir(&app)?) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

/// Minimal SOCKS5 server (RFC 1928): username/password only (RFC 1929), CONNECT only, by host
/// name (socks5h) or IP. Every stream leaves through Tor.
async fn serve(client: Client, mut s: TcpStream) -> std::io::Result<()> {
    let target = handshake(&mut s).await?;
    let Some((host, port)) = target else { return Ok(()) };
    match client.connect((host.as_str(), port)).await {
        Ok(mut tor) => {
            s.write_all(&reply(0)).await?;
            tokio::io::copy_bidirectional(&mut s, &mut tor).await?;
        }
        // 1: general failure (the Tor error text is not part of SOCKS)
        Err(_) => s.write_all(&reply(1)).await?,
    }
    Ok(())
}

/// One length-prefixed field (host name, user name, password).
async fn read_field<S: AsyncReadExt + Unpin>(s: &mut S) -> std::io::Result<Vec<u8>> {
    let mut n = [0u8; 1];
    s.read_exact(&mut n).await?;
    let mut v = vec![0u8; n[0] as usize];
    s.read_exact(&mut v).await?;
    Ok(v)
}

fn reply(code: u8) -> [u8; 10] {
    [5, code, 0, 1, 0, 0, 0, 0, 0, 0]
}

/// Reads the greeting and CONNECT request; None after refusing an unsupported one.
async fn handshake<S: AsyncReadExt + AsyncWriteExt + Unpin>(s: &mut S) -> std::io::Result<Option<(String, u16)>> {
    let bad = || std::io::Error::new(std::io::ErrorKind::InvalidData, "not SOCKS5");
    let mut h = [0u8; 2];
    s.read_exact(&mut h).await?;
    if h[0] != 5 {
        return Err(bad());
    }
    let mut methods = vec![0u8; h[1] as usize];
    s.read_exact(&mut methods).await?;
    if !methods.contains(&2) {
        s.write_all(&[5, 0xff]).await?;
        return Ok(None);
    }
    s.write_all(&[5, 2]).await?;
    // RFC 1929: VER=1, ULEN, UNAME, PLEN, PASSWD
    let mut v = [0u8; 1];
    s.read_exact(&mut v).await?;
    let user = read_field(s).await?;
    let pass = read_field(s).await?;
    let (u, p) = creds();
    if v[0] != 1 || user != u.as_bytes() || pass != p.as_bytes() {
        s.write_all(&[1, 1]).await?;
        return Ok(None);
    }
    s.write_all(&[1, 0]).await?;
    let mut r = [0u8; 4];
    s.read_exact(&mut r).await?;
    if r[0] != 5 {
        return Err(bad());
    }
    let host = match r[3] {
        1 => {
            let mut a = [0u8; 4];
            s.read_exact(&mut a).await?;
            std::net::Ipv4Addr::from(a).to_string()
        }
        3 => String::from_utf8(read_field(s).await?).map_err(|_| bad())?,
        4 => {
            let mut a = [0u8; 16];
            s.read_exact(&mut a).await?;
            std::net::Ipv6Addr::from(a).to_string()
        }
        _ => {
            s.write_all(&reply(8)).await?;
            return Ok(None);
        }
    };
    let mut p = [0u8; 2];
    s.read_exact(&mut p).await?;
    if r[1] != 1 {
        // 7: command not supported (BIND, UDP ASSOCIATE)
        s.write_all(&reply(7)).await?;
        return Ok(None);
    }
    Ok(Some((host, u16::from_be_bytes(p))))
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn run(input: &[u8]) -> (std::io::Result<Option<(String, u16)>>, Vec<u8>) {
        let (mut a, mut b) = tokio::io::duplex(1024);
        a.write_all(input).await.unwrap();
        let r = handshake(&mut b).await;
        drop(b);
        let mut out = Vec::new();
        a.read_to_end(&mut out).await.unwrap();
        (r, out)
    }

    /// Greeting offering no-auth and user/pass (as Java and reqwest do), then RFC 1929 auth.
    fn auth(user: &str, pass: &str) -> Vec<u8> {
        let mut v = vec![5, 2, 0, 2, 1, user.len() as u8];
        v.extend_from_slice(user.as_bytes());
        v.push(pass.len() as u8);
        v.extend_from_slice(pass.as_bytes());
        v
    }

    #[tokio::test]
    async fn socks5_connect_by_name() {
        let (u, p) = creds();
        let mut req = auth(u, p);
        req.extend_from_slice(&[5, 1, 0, 3, 13]);
        req.extend_from_slice(b"example.onion");
        req.extend_from_slice(&[0, 80]);
        let (r, out) = run(&req).await;
        assert_eq!(r.unwrap(), Some(("example.onion".to_string(), 80)));
        assert_eq!(out, [5, 2, 1, 0]);
    }

    #[tokio::test]
    async fn socks5_refuses_no_auth_wrong_password_and_bind() {
        // No-auth only (another local app without the credentials)
        let (r, out) = run(&[5, 1, 0]).await;
        assert_eq!(r.unwrap(), None);
        assert_eq!(out, [5, 0xff]);
        let (u, _) = creds();
        let (r, out) = run(&auth(u, "wrong")).await;
        assert_eq!(r.unwrap(), None);
        assert_eq!(out, [5, 2, 1, 1]);
        let (u, p) = creds();
        let mut req = auth(u, p);
        req.extend_from_slice(&[5, 2, 0, 1, 127, 0, 0, 1, 0, 80]);
        let (r, out) = run(&req).await;
        assert_eq!(r.unwrap(), None);
        assert_eq!(out, [5, 2, 1, 0, 5, 7, 0, 1, 0, 0, 0, 0, 0, 0]);
    }

    /// Spike numbers, needs the network: cargo test --release tor -- --ignored --nocapture
    /// Run twice for warm (the second run reuses the state dir).
    #[test]
    #[ignore]
    fn live_bootstrap_and_onion_fetch() {
        let d = std::env::temp_dir().join("ami-arti-spike");
        tauri::async_runtime::block_on(async {
            let t = std::time::Instant::now();
            start(d).unwrap();
            while !tor_status().ready {
                assert!(t.elapsed().as_secs() < 180, "{:?}", tor_status());
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            }
            println!("bootstrap: {:?}", t.elapsed());
            let client = crate::http::Http::default().client(Some(BUILTIN)).unwrap();
            let get = |url: &'static str| {
                let c = client.clone();
                async move {
                    let t = std::time::Instant::now();
                    let r = async { c.get(url).send().await?.text().await }.await;
                    println!("{url}: {r:?} in {:?}", t.elapsed());
                    r
                }
            };
            let tip = get("http://mempoolhqx4isw62xs7abwphsq7ldayuidyx2v2oethdhhj6mlo2r6ad.onion/api/blocks/tip/height").await;
            assert!(tip.unwrap().parse::<u32>().unwrap() > 900_000);
            // Clearnet through an exit; the API reports whether the request came from Tor
            assert!(get("https://check.torproject.org/api/ip").await.unwrap().contains("\"IsTor\":true"));
            // Informational: mempool.space clearnet through exits (timed out here, see roadmap 6.5)
            let _ = get("https://mempool.space/api/blocks/tip/height").await;
        });
        tor_stop();
    }

    #[test]
    fn off_means_no_proxy_and_no_direct_fallback() {
        tor_stop();
        assert_eq!(tor_status(), Status::default());
        assert!(proxy_url().is_err());
        // The http.rs client for the sentinel fails instead of connecting directly
        assert!(crate::http::Http::default().client(Some(BUILTIN)).is_err());
    }
}
