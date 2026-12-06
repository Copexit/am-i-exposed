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
use std::sync::{Arc, Mutex};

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

/// The SOCKS5 URL of the built-in Tor, or why it cannot be used yet.
pub fn proxy_url() -> Result<String, String> {
    match &*STATE.lock().unwrap() {
        Some(r) if r.ready.load(Ordering::Acquire) => Ok(format!("socks5h://127.0.0.1:{}", r.port)),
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

/// Minimal SOCKS5 server (RFC 1928): no authentication, CONNECT only, by host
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
    if !methods.contains(&0) {
        s.write_all(&[5, 0xff]).await?;
        return Ok(None);
    }
    s.write_all(&[5, 0]).await?;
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
        3 => {
            let mut n = [0u8; 1];
            s.read_exact(&mut n).await?;
            let mut name = vec![0u8; n[0] as usize];
            s.read_exact(&mut name).await?;
            String::from_utf8(name).map_err(|_| bad())?
        }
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

    #[tokio::test]
    async fn socks5_connect_by_name() {
        let mut req = vec![5, 1, 0, 5, 1, 0, 3, 13];
        req.extend_from_slice(b"example.onion");
        req.extend_from_slice(&[0, 80]);
        let (r, out) = run(&req).await;
        assert_eq!(r.unwrap(), Some(("example.onion".to_string(), 80)));
        assert_eq!(out, [5, 0]);
    }

    #[tokio::test]
    async fn socks5_refuses_auth_only_and_bind() {
        let (r, out) = run(&[5, 1, 2]).await;
        assert_eq!(r.unwrap(), None);
        assert_eq!(out, [5, 0xff]);
        let (r, out) = run(&[5, 1, 0, 5, 2, 0, 1, 127, 0, 0, 1, 0, 80]).await;
        assert_eq!(r.unwrap(), None);
        assert_eq!(out, [5, 0, 5, 7, 0, 1, 0, 0, 0, 0, 0, 0]);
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
            let http = crate::http::Http::default();
            for url in [
                "http://mempoolhqx4isw62xs7abwphsq7ldayuidyx2v2oethdhhj6mlo2r6ad.onion/api/blocks/tip/height",
                "https://mempool.space/api/blocks/tip/height",
            ] {
                let t = std::time::Instant::now();
                let body = http.client(Some(BUILTIN)).unwrap().get(url).send().await.unwrap().text().await.unwrap();
                println!("{url}: {body} in {:?}", t.elapsed());
                assert!(body.parse::<u32>().unwrap() > 900_000);
            }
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
