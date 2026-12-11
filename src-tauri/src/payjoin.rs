//! Payjoin commands (BIP77 v2): payjoin-send-rs behind Tauri, sender and
//! receiver. Every engine command returns the same JSON string as the
//! `json_api` function of that name. `payjoin_ohttp_keys` fetches a
//! directory's OHTTP keys through a relay (CONNECT tunnel), so the directory
//! never sees the user's IP address.

use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use payjoin_send_rs::{json_api as api, Engine};
use rustls::pki_types::ServerName;
use tauri::State;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;

#[derive(Default)]
pub struct Payjoin(Mutex<Engine>);

impl Payjoin {
    fn engine(&self) -> MutexGuard<'_, Engine> {
        // A panic in one call must not brick later ones: the engine is rebuilt per session from events
        self.0.lock().unwrap_or_else(|p| p.into_inner())
    }
}

#[tauri::command]
pub fn payjoin_parse_uri(state: State<'_, Payjoin>, uri: String) -> String {
    api::parse_uri(&mut state.engine(), &uri)
}

#[tauri::command]
pub fn payjoin_check(state: State<'_, Payjoin>, psbt: String, uri: String, opts: String) -> String {
    api::check(&mut state.engine(), &psbt, &uri, &opts)
}

#[tauri::command]
pub fn payjoin_start(state: State<'_, Payjoin>, id: String, psbt: String, uri: String, opts: String) -> String {
    api::start(&mut state.engine(), &id, &psbt, &uri, &opts)
}

#[tauri::command]
pub fn payjoin_next_request(state: State<'_, Payjoin>, id: String, relay: String) -> String {
    api::next_request(&mut state.engine(), &id, &relay)
}

#[tauri::command]
pub fn payjoin_process_response(
    state: State<'_, Payjoin>,
    id: String,
    req_id: String,
    status: u16,
    body_b64: String,
) -> String {
    api::process_response(&mut state.engine(), &id, &req_id, status, &body_b64)
}

#[tauri::command]
pub fn payjoin_resume(state: State<'_, Payjoin>, id: String, events: String) -> String {
    api::resume(&mut state.engine(), &id, &events)
}

#[tauri::command]
pub fn payjoin_version() -> String {
    api::version()
}

// --- receiver ------------------------------------------------------------

#[tauri::command]
pub fn payjoin_recv_create(
    state: State<'_, Payjoin>,
    id: String,
    address: String,
    directory: String,
    ohttp_keys_b64: String,
    expiry_secs: u64,
    amount_sat: Option<u64>,
) -> String {
    api::recv_create(&mut state.engine(), &id, &address, &directory, &ohttp_keys_b64, expiry_secs, amount_sat)
}

#[tauri::command]
pub fn payjoin_recv_next_request(state: State<'_, Payjoin>, id: String, relay: String) -> String {
    api::recv_next_request(&mut state.engine(), &id, &relay)
}

#[tauri::command]
pub fn payjoin_recv_process_response(
    state: State<'_, Payjoin>,
    id: String,
    req_id: String,
    status: u16,
    body_b64: String,
) -> String {
    api::recv_process_response(&mut state.engine(), &id, &req_id, status, &body_b64)
}

#[tauri::command]
pub fn payjoin_recv_original(state: State<'_, Payjoin>, id: String) -> String {
    api::recv_original(&mut state.engine(), &id)
}

#[tauri::command]
pub fn payjoin_recv_check(state: State<'_, Payjoin>, id: String, answers: String) -> String {
    api::recv_check(&mut state.engine(), &id, &answers)
}

#[tauri::command]
pub fn payjoin_recv_contribute(state: State<'_, Payjoin>, id: String, candidates: String, max_fee_rate_sat_vb: f64) -> String {
    api::recv_contribute(&mut state.engine(), &id, &candidates, max_fee_rate_sat_vb)
}

#[tauri::command]
pub fn payjoin_recv_to_sign(state: State<'_, Payjoin>, id: String) -> String {
    api::recv_to_sign(&mut state.engine(), &id)
}

#[tauri::command]
pub fn payjoin_recv_finalize(state: State<'_, Payjoin>, id: String, signed_psbt_b64: String) -> String {
    api::recv_finalize(&mut state.engine(), &id, &signed_psbt_b64)
}

#[tauri::command]
pub fn payjoin_recv_cancel(state: State<'_, Payjoin>, id: String) -> String {
    api::recv_cancel(&mut state.engine(), &id)
}

#[tauri::command]
pub fn payjoin_recv_classify(state: State<'_, Payjoin>, id: String, tx_hex: String) -> String {
    api::recv_classify(&mut state.engine(), &id, &tx_hex)
}

#[tauri::command]
pub fn payjoin_recv_close(state: State<'_, Payjoin>, id: String, tx_hex: String) -> String {
    api::recv_close(&mut state.engine(), &id, &tx_hex)
}

#[tauri::command]
pub fn payjoin_recv_resume(state: State<'_, Payjoin>, id: String, events: String) -> String {
    api::recv_resume(&mut state.engine(), &id, &events)
}

// --- OHTTP keys through a relay -----------------------------------------

/// The library's bound on a key config body (`MAX_OHTTP_KEYS_BODY_LEN`, crate-private).
const MAX_KEYS_BODY: usize = 65_602;
const KEYS_TIMEOUT: Duration = Duration::from_secs(15);
/// Longest accepted response head (status line and headers).
const MAX_HEAD: usize = 8 * 1024;

trait Io: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Io for T {}
type Stream = Box<dyn Io>;

#[derive(Debug, PartialEq)]
struct Origin {
    tls: bool,
    host: String,
    port: u16,
}

impl Origin {
    /// `host:port`, as the CONNECT target and its Host header.
    fn authority(&self) -> String {
        format!("{}:{}", self.host, self.port)
    }

    /// The Host header of a request to this origin (no default port).
    fn host_header(&self) -> String {
        if self.port == if self.tls { 443 } else { 80 } {
            self.host.clone()
        } else {
            self.authority()
        }
    }
}

/// `https://host[:443]` with no path. `http://` (any port) only for localhost
/// and only when `allow_http` (debug builds, for the local test stack). Host
/// names are `[a-z0-9.-]` only, so nothing else can reach the CONNECT line.
fn origin(url: &str, allow_http: bool) -> Result<Origin, String> {
    let invalid = || "invalid".to_string();
    let (tls, rest) = match (url.strip_prefix("https://"), url.strip_prefix("http://")) {
        (Some(r), _) => (true, r),
        (None, Some(r)) => (false, r),
        _ => return Err(invalid()),
    };
    let rest = rest.strip_suffix('/').unwrap_or(rest);
    if rest.contains(['/', '?', '#', '@', '[']) {
        return Err(invalid());
    }
    let (host, port) = match rest.rsplit_once(':') {
        Some((h, p)) => (h, p.parse::<u16>().map_err(|_| invalid())?),
        None => (rest, if tls { 443 } else { 80 }),
    };
    let host = host.to_ascii_lowercase();
    let plain_host = !host.is_empty() && host.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-');
    let local = host == "localhost" || host == "127.0.0.1";
    if !plain_host || port == 0 || (tls && port != 443) || (!tls && !(allow_http && local)) {
        return Err(invalid());
    }
    Ok(Origin { tls, host, port })
}

/// TLS under the bundled web roots (no pinning), as electrum.rs builds it.
async fn tls(stream: Stream, host: &str) -> Result<Stream, String> {
    let roots = rustls::RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let config = rustls::ClientConfig::builder_with_provider(crate::electrum::provider())
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_root_certificates(roots)
        .with_no_client_auth();
    let name = ServerName::try_from(host.to_owned()).map_err(|e| e.to_string())?;
    let s = tokio_rustls::TlsConnector::from(Arc::new(config))
        .connect(name, stream)
        .await
        .map_err(|e| format!("TLS {e}"))?;
    Ok(Box::new(s))
}

/// `read_head`'s error for a response that is not HTTP/1.x (I/O errors are
/// returned as their reason).
const MALFORMED: &str = "malformed response";

/// An HTTP/1.x response head: its status and the lowercased head. Read byte
/// by byte so nothing past it (the tunnel's first bytes) is consumed.
async fn read_head(s: &mut Stream) -> Result<(u16, String), String> {
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        if head.len() >= MAX_HEAD {
            return Err(MALFORMED.into());
        }
        let mut b = [0u8; 1];
        if s.read(&mut b).await.map_err(|e| e.to_string())? == 0 {
            return Err("connection closed".into());
        }
        head.push(b[0]);
    }
    let head = String::from_utf8_lossy(&head).to_ascii_lowercase();
    let status = head
        .strip_prefix("http/1.")
        .and_then(|r| r.split(' ').nth(1))
        .and_then(|c| c.parse().ok())
        .ok_or(MALFORMED)?;
    Ok((status, head))
}

fn header<'a>(head: &'a str, name: &str) -> Option<&'a str> {
    head.lines().find_map(|l| l.strip_prefix(name)?.strip_prefix(':').map(str::trim))
}

/// GET `/.well-known/ohttp-gateway` of `directory` inside a CONNECT tunnel
/// through `relay` (spec section 4, relay bootstrap): the body bytes.
async fn tunnel_keys(relay: &str, directory: &str, proxy: Option<&str>, allow_http: bool) -> Result<Vec<u8>, String> {
    let (r, d) = (origin(relay, allow_http)?, origin(directory, allow_http)?);
    let relay_err = |e: String| format!("relay:{e}");
    let dir_err = |e: String| format!("directory:{e}");
    let tcp = match proxy {
        Some(p) => crate::electrum::socks5_connect(p, &r.host, r.port).await,
        // Direct only when no proxy is configured: a configured proxy is never bypassed
        None => TcpStream::connect((r.host.as_str(), r.port)).await.map_err(|e| e.to_string()),
    }
    .map_err(relay_err)?;
    let mut s: Stream = Box::new(tcp);
    if r.tls {
        s = tls(s, &r.host).await.map_err(relay_err)?;
    }
    let target = d.authority();
    s.write_all(format!("CONNECT {target} HTTP/1.1\r\nHost: {target}\r\n\r\n").as_bytes())
        .await
        .map_err(|e| relay_err(e.to_string()))?;
    let (status, _) = read_head(&mut s).await.map_err(relay_err)?;
    if !(200..300).contains(&status) {
        return Err(relay_err(format!("CONNECT {status}")));
    }
    if d.tls {
        s = tls(s, &d.host).await.map_err(dir_err)?;
    }
    let get = format!(
        "GET /.well-known/ohttp-gateway HTTP/1.1\r\nHost: {}\r\nAccept: application/ohttp-keys\r\nConnection: close\r\n\r\n",
        d.host_header()
    );
    s.write_all(get.as_bytes()).await.map_err(|e| dir_err(e.to_string()))?;
    let (status, head) = read_head(&mut s)
        .await
        .map_err(|e| if e == MALFORMED { "invalid".to_string() } else { dir_err(e) })?;
    // No redirects: anything but 200 is the directory's answer, not keys
    if status != 200 {
        return Err(dir_err(status.to_string()));
    }
    // ponytail: no chunked decoding (a key config is a small fixed body); a
    // chunked answer is refused and the next key source is used.
    if header(&head, "transfer-encoding").is_some_and(|v| v != "identity") {
        return Err("invalid".into());
    }
    let mut body = Vec::new();
    match header(&head, "content-length") {
        Some(len) => {
            let len: usize = len.parse().map_err(|_| "invalid".to_string())?;
            if len > MAX_KEYS_BODY {
                return Err("too-large".into());
            }
            body.resize(len, 0);
            s.read_exact(&mut body).await.map_err(|e| dir_err(e.to_string()))?;
        }
        None => {
            s.take(MAX_KEYS_BODY as u64 + 1).read_to_end(&mut body).await.map_err(|e| dir_err(e.to_string()))?;
            if body.len() > MAX_KEYS_BODY {
                return Err("too-large".into());
            }
        }
    }
    if body.is_empty() {
        return Err("invalid".into());
    }
    Ok(body)
}

async fn ohttp_keys(relay: &str, directory: &str, proxy: Option<&str>, allow_http: bool, limit: Duration) -> Result<String, String> {
    let body = tokio::time::timeout(limit, tunnel_keys(relay, directory, proxy, allow_http))
        .await
        .map_err(|_| "timeout".to_string())??;
    Ok(B64.encode(body))
}

/// A directory's OHTTP key config (base64) fetched through `relay`. Errors:
/// `relay:<reason>`, `directory:<status>`, `timeout`, `too-large`, `invalid`.
/// `proxy`: the configured SOCKS5 proxy or `builtin-tor` (never bypassed).
#[tauri::command]
pub async fn payjoin_ohttp_keys(relay: String, directory: String, proxy: Option<String>) -> Result<String, String> {
    // Built-in Tor: its local SOCKS port, or an error while it is off or connecting
    let proxy = match proxy.as_deref() {
        Some(crate::tor::BUILTIN) => Some(crate::tor::proxy_url().map_err(|e| format!("relay:{e}"))?),
        _ => proxy,
    };
    ohttp_keys(&relay, &directory, proxy.as_deref(), cfg!(debug_assertions), KEYS_TIMEOUT).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn payjoin_commands_roundtrip_parse_uri() {
        let state = Payjoin::default();
        // Same helper the wasm export uses, through the managed engine
        let out = api::parse_uri(&mut state.engine(), "bitcoin:not-an-address");
        let v: serde_json::Value = serde_json::from_str(&out).unwrap();
        assert!(v.get("error").is_some() || v.get("ok").is_some(), "{out}");
        let ver: serde_json::Value = serde_json::from_str(&payjoin_version()).unwrap();
        assert_eq!(ver["ok"], payjoin_send_rs::ENGINE_VERSION);
        let bad: serde_json::Value = serde_json::from_str(&api::check(&mut state.engine(), "", "", "{")).unwrap();
        assert_eq!(bad["error"]["kind"], "invalid-options");
        let recv: serde_json::Value =
            serde_json::from_str(&api::recv_check(&mut state.engine(), "none", "{")).unwrap();
        assert_eq!(recv["error"]["kind"], "invalid-options");
    }

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};

    const DIR: &str = "http://localhost:3501";
    const OK_HELLO: &[u8] = b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello";
    const CONNECTED: &str = "HTTP/1.1 200 Connection established\r\n\r\n";

    async fn head(s: &mut TcpStream) -> String {
        let mut h = Vec::new();
        while !h.ends_with(b"\r\n\r\n") {
            h.push(s.read_u8().await.unwrap());
        }
        String::from_utf8(h).unwrap()
    }

    /// A relay that answers CONNECT with `connect` and then plays the
    /// directory itself, answering the GET with `get`; optionally behind a
    /// SOCKS5 handshake. Returns its port and the requests it saw.
    async fn stub(socks: bool, connect: &'static str, get: Vec<u8>) -> (u16, tokio::task::JoinHandle<String>) {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        let task = tokio::spawn(async move {
            let (mut s, _) = l.accept().await.unwrap();
            if socks {
                let mut hello = [0u8; 3];
                s.read_exact(&mut hello).await.unwrap();
                assert_eq!(hello, [5, 1, 0]);
                s.write_all(&[5, 0]).await.unwrap();
                let mut req = [0u8; 5];
                s.read_exact(&mut req).await.unwrap();
                assert_eq!(req[..4], [5, 1, 0, 3], "CONNECT to a domain name");
                let mut target = vec![0u8; req[4] as usize + 2];
                s.read_exact(&mut target).await.unwrap();
                let (host, port) = target.split_at(req[4] as usize);
                assert_eq!((host, port), (&b"localhost"[..], &9u16.to_be_bytes()[..]), "SOCKS target is the relay");
                s.write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0]).await.unwrap();
            }
            let mut seen = head(&mut s).await;
            s.write_all(connect.as_bytes()).await.unwrap();
            if connect.starts_with("HTTP/1.1 2") {
                seen += &head(&mut s).await;
                s.write_all(&get).await.unwrap();
            }
            seen
        });
        (port, task)
    }

    async fn keys(relay: String, proxy: Option<String>) -> Result<String, String> {
        ohttp_keys(&relay, DIR, proxy.as_deref(), true, Duration::from_secs(5)).await
    }

    #[tokio::test]
    async fn ohttp_keys_through_a_plain_connect_relay() {
        let (port, seen) = stub(false, CONNECTED, OK_HELLO.to_vec()).await;
        assert_eq!(keys(format!("http://127.0.0.1:{port}"), None).await, Ok(B64.encode("hello")));
        let seen = seen.await.unwrap();
        assert!(seen.starts_with("CONNECT localhost:3501 HTTP/1.1\r\nHost: localhost:3501\r\n"), "{seen}");
        assert!(seen.contains("GET /.well-known/ohttp-gateway HTTP/1.1\r\nHost: localhost:3501\r\n"), "{seen}");
        assert!(seen.contains("Accept: application/ohttp-keys\r\n") && seen.contains("Connection: close\r\n"), "{seen}");
    }

    #[tokio::test]
    async fn ohttp_keys_through_socks() {
        let (port, seen) = stub(true, CONNECTED, OK_HELLO.to_vec()).await;
        let got = keys("http://localhost:9".into(), Some(format!("socks5h://127.0.0.1:{port}"))).await;
        assert_eq!(got, Ok(B64.encode("hello")));
        assert!(seen.await.unwrap().starts_with("CONNECT localhost:3501 "));
    }

    #[tokio::test]
    async fn ohttp_keys_body_until_close_without_content_length() {
        let (port, _) = stub(false, CONNECTED, b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nhello".to_vec()).await;
        assert_eq!(keys(format!("http://127.0.0.1:{port}"), None).await, Ok(B64.encode("hello")));
    }

    #[tokio::test]
    async fn ohttp_keys_non_2xx_connect_names_the_relay() {
        let (port, _) = stub(false, "HTTP/1.1 502 Bad Gateway\r\n\r\n", Vec::new()).await;
        assert_eq!(keys(format!("http://127.0.0.1:{port}"), None).await, Err("relay:CONNECT 502".into()));
    }

    #[tokio::test]
    async fn ohttp_keys_redirect_is_not_followed() {
        let moved = b"HTTP/1.1 301 Moved\r\nLocation: http://localhost:3502/\r\nContent-Length: 0\r\n\r\n";
        let (port, _) = stub(false, CONNECTED, moved.to_vec()).await;
        assert_eq!(keys(format!("http://127.0.0.1:{port}"), None).await, Err("directory:301".into()));
    }

    #[tokio::test]
    async fn ohttp_keys_oversize_body_is_too_large() {
        let declared = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n", MAX_KEYS_BODY + 1);
        let (port, _) = stub(false, CONNECTED, declared.into_bytes()).await;
        assert_eq!(keys(format!("http://127.0.0.1:{port}"), None).await, Err("too-large".into()));
        let mut streamed = b"HTTP/1.1 200 OK\r\n\r\n".to_vec();
        streamed.resize(streamed.len() + MAX_KEYS_BODY + 1, 7);
        let (port, _) = stub(false, CONNECTED, streamed).await;
        assert_eq!(keys(format!("http://127.0.0.1:{port}"), None).await, Err("too-large".into()));
    }

    #[tokio::test]
    async fn ohttp_keys_timeout() {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        // Accepts, then never answers the CONNECT
        let _hold = tokio::spawn(async move {
            let conn = l.accept().await;
            tokio::time::sleep(Duration::from_secs(10)).await;
            drop(conn);
        });
        let got = ohttp_keys(&format!("http://127.0.0.1:{port}"), DIR, None, true, Duration::from_millis(300)).await;
        assert_eq!(got, Err("timeout".into()));
    }

    #[tokio::test]
    async fn ohttp_keys_directory_closing_before_its_answer_is_a_directory_error() {
        let (port, _) = stub(false, CONNECTED, Vec::new()).await;
        assert_eq!(keys(format!("http://127.0.0.1:{port}"), None).await, Err("directory:connection closed".into()));
        let (port, _) = stub(false, CONNECTED, b"SSH-2.0-x\r\n\r\n".to_vec()).await;
        assert_eq!(keys(format!("http://127.0.0.1:{port}"), None).await, Err("invalid".into()));
    }

    #[tokio::test]
    async fn builtin_tor_off_is_a_relay_error_and_never_connects_directly() {
        crate::tor::tor_stop();
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let relay = format!("http://127.0.0.1:{}", l.local_addr().unwrap().port());
        let got = payjoin_ohttp_keys(relay, DIR.into(), Some(crate::tor::BUILTIN.into())).await;
        assert!(got.as_ref().is_err_and(|e| e.starts_with("relay:")), "{got:?}");
        // Nothing reached the relay address: no direct connection behind Tor's back
        assert!(tokio::time::timeout(Duration::from_millis(200), l.accept()).await.is_err());
    }

    #[test]
    fn hosts_are_plain_names_and_https_is_port_443_only() {
        for bad in [
            "https://pj.example.org\r\nX-Injected: 1",
            "https://pj example.org",
            "https://pj_example.org",
            "https://pj.example.org%0d%0a",
            "http://localhost\r\n:3501",
        ] {
            assert_eq!(origin(bad, true), Err("invalid".into()), "{bad:?}");
        }
        assert_eq!(origin("https://pj.example.org:443", false).map(|o| o.port), Ok(443));
        assert_eq!(origin("https://pj.example.org:8443", false), Err("invalid".into()));
        assert_eq!(origin("http://localhost:3501", true).map(|o| o.port), Ok(3501));
    }

    #[test]
    fn release_builds_refuse_http_and_http_is_local_only() {
        assert_eq!(origin("http://localhost:3501", false), Err("invalid".into()));
        assert_eq!(origin("http://127.0.0.1:3502", true).map(|o| o.port), Ok(3502));
        assert_eq!(origin("http://example.com", true), Err("invalid".into()));
        assert_eq!(
            origin("https://Pj.Example.org/", false),
            Ok(Origin { tls: true, host: "pj.example.org".into(), port: 443 })
        );
        for bad in ["https://pj.example.org/path", "https://user@pj.example.org", "ftp://pj.example.org", "https://"] {
            assert_eq!(origin(bad, false), Err("invalid".into()), "{bad}");
        }
    }
}
