//! Electrum protocol client (roadmap 6.8): line-delimited JSON-RPC over TCP or
//! TLS, optionally through the configured SOCKS5 proxy or the built-in Tor (host names resolved by
//! the proxy, so .onion servers work and lookups never leak outside Tor).
//!
//! The TypeScript adapter (src/lib/api/electrum.ts) turns these raw calls into
//! the mempool-style responses the analysis expects; this side only moves bytes.
//!
//! TLS: a certificate valid under the bundled web roots is accepted as is. Any
//! other certificate (personal electrs/Fulcrum servers are almost always
//! self-signed) is accepted only when its SHA-256 fingerprint matches the pin
//! the user confirmed on first use; otherwise the call fails with
//! `TLS_UNTRUSTED:<fp>` (never seen) or `TLS_CHANGED:<fp>` (pin differs).
//!
//! One connection per (server, proxy, pin), kept open and reused; requests are
//! pipelined and matched to responses by id. A dropped connection is reopened
//! on the next call. Nothing is logged.

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::WebPkiServerVerifier;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{DigitallySignedStruct, SignatureScheme};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::State;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::{oneshot, Mutex};
use tokio::time::timeout;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
/// A whole batch; generous because Tor circuits and big address histories are slow.
const CALL_TIMEOUT: Duration = Duration::from_secs(120);
/// Largest single response line (a huge raw tx is ~8 MB of hex); more is a broken server.
const MAX_LINE: u64 = 32 * 1024 * 1024;

type Pending = Arc<StdMutex<HashMap<u64, oneshot::Sender<Value>>>>;
type Writer = Box<dyn AsyncWrite + Send + Unpin>;

struct Conn {
    writer: Mutex<Writer>,
    pending: Pending,
    next_id: AtomicU64,
    /// Set by the reader on EOF or error, before it fails the waiting calls.
    closed: AtomicBool,
}

#[derive(Default)]
pub struct Electrum {
    conns: Mutex<HashMap<String, Arc<Conn>>>,
}

#[derive(Debug, PartialEq)]
pub(crate) struct Server {
    tls: bool,
    host: String,
    port: u16,
}

/// `ssl://host:50002`, `tcp://host:50001`, IPv6 as `ssl://[::1]:50002`.
pub(crate) fn parse_server(url: &str) -> Result<Server, String> {
    let (tls, rest) = if let Some(r) = url.strip_prefix("ssl://") {
        (true, r)
    } else if let Some(r) = url.strip_prefix("tcp://") {
        (false, r)
    } else {
        return Err("Electrum URL must start with ssl:// or tcp://".into());
    };
    let rest = rest.trim_end_matches('/');
    let (host, port) = rest.rsplit_once(':').ok_or("Electrum URL needs a port")?;
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let port: u16 = port.parse().map_err(|_| "Invalid port".to_string())?;
    if host.is_empty() || port == 0 {
        return Err("Invalid Electrum URL".into());
    }
    Ok(Server { tls, host: host.to_ascii_lowercase(), port })
}

/// A SOCKS5 proxy: host, port, and RFC 1929 credentials when the URL has them.
#[derive(Debug, PartialEq)]
pub(crate) struct Proxy {
    host: String,
    port: u16,
    auth: Option<(String, String)>,
}

/// `socks5h://host:port` (the form the frontend stores) or `socks5h://user:pass@host:port`
/// (the built-in Tor, tor.rs `proxy_url`).
fn parse_proxy(proxy: &str) -> Result<Proxy, String> {
    let rest = proxy
        .strip_prefix("socks5h://")
        .or_else(|| proxy.strip_prefix("socks5://"))
        .ok_or("Proxy must be socks5h://")?;
    // ponytail: credentials are taken verbatim (no percent-decoding); tor.rs uses hex ones
    let (auth, rest) = match rest.rsplit_once('@') {
        Some((cred, r)) => {
            let (u, p) = cred.split_once(':').ok_or("Proxy credentials need user:password")?;
            (Some((u.to_owned(), p.to_owned())), r)
        }
        None => (None, rest),
    };
    let (host, port) = rest.rsplit_once(':').ok_or("Proxy needs a port")?;
    let port = port.parse().map_err(|_| "Invalid proxy port".to_string())?;
    Ok(Proxy { host: host.trim_start_matches('[').trim_end_matches(']').to_owned(), port, auth })
}

/// SOCKS5 CONNECT request with a domain-name target: the proxy resolves it.
pub(crate) fn socks_connect_request(host: &str, port: u16) -> Result<Vec<u8>, String> {
    let len = u8::try_from(host.len()).map_err(|_| "Host name too long".to_string())?;
    let mut req = vec![5, 1, 0, 3, len];
    req.extend_from_slice(host.as_bytes());
    req.extend_from_slice(&port.to_be_bytes());
    Ok(req)
}

/// RFC 1929 username/password sub-negotiation request.
fn socks_auth_request(user: &str, pass: &str) -> Result<Vec<u8>, String> {
    let ul = u8::try_from(user.len()).map_err(|_| "Proxy user name too long".to_string())?;
    let pl = u8::try_from(pass.len()).map_err(|_| "Proxy password too long".to_string())?;
    let mut req = vec![1, ul];
    req.extend_from_slice(user.as_bytes());
    req.push(pl);
    req.extend_from_slice(pass.as_bytes());
    Ok(req)
}

pub(crate) async fn socks5_connect(proxy: &str, host: &str, port: u16) -> Result<TcpStream, String> {
    let p = parse_proxy(proxy)?;
    let mut s = TcpStream::connect((p.host.as_str(), p.port)).await.map_err(|e| format!("Proxy unreachable: {e}"))?;
    let io = |e: std::io::Error| format!("Proxy error: {e}");
    // Offer only the method this proxy is configured for: no-auth, or username/password
    let method = if p.auth.is_some() { 2 } else { 0 };
    s.write_all(&[5, 1, method]).await.map_err(io)?;
    let mut hello = [0u8; 2];
    s.read_exact(&mut hello).await.map_err(io)?;
    if hello != [5, method] {
        return Err("Proxy refused (authentication not supported)".into());
    }
    if let Some((u, pw)) = &p.auth {
        s.write_all(&socks_auth_request(u, pw)?).await.map_err(io)?;
        let mut ok = [0u8; 2];
        s.read_exact(&mut ok).await.map_err(io)?;
        if ok[1] != 0 {
            return Err("Proxy refused the credentials".into());
        }
    }
    s.write_all(&socks_connect_request(host, port)?).await.map_err(io)?;
    let mut head = [0u8; 4];
    s.read_exact(&mut head).await.map_err(io)?;
    if head[1] != 0 {
        return Err(format!("Proxy could not reach the server (SOCKS error {})", head[1]));
    }
    // Skip the bound address: IPv4, domain or IPv6, then the port
    let skip = match head[3] {
        1 => 4,
        4 => 16,
        3 => {
            let mut l = [0u8; 1];
            s.read_exact(&mut l).await.map_err(io)?;
            l[0] as usize
        }
        _ => return Err("Proxy sent an invalid reply".into()),
    };
    let mut rest = vec![0u8; skip + 2];
    s.read_exact(&mut rest).await.map_err(io)?;
    Ok(s)
}

pub(crate) fn fingerprint(cert: &[u8]) -> String {
    Sha256::digest(cert).iter().map(|b| format!("{b:02x}")).collect()
}

/// Web roots first; otherwise only the pinned fingerprint (trust on first use).
#[derive(Debug)]
pub(crate) struct Tofu {
    pin: Option<String>,
    webpki: Arc<WebPkiServerVerifier>,
    /// The fingerprint of a rejected certificate, for the error message.
    rejected: StdMutex<Option<String>>,
}

impl Tofu {
    pub(crate) fn new(pin: Option<String>) -> Result<Self, String> {
        let roots = rustls::RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
        let webpki = WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider())
            .build()
            .map_err(|e| e.to_string())?;
        Ok(Tofu { pin: pin.map(|p| p.to_ascii_lowercase()), webpki, rejected: StdMutex::new(None) })
    }

    /// `TLS_UNTRUSTED:<fp>` / `TLS_CHANGED:<fp>` after a rejected handshake.
    fn error(&self) -> Option<String> {
        let fp = self.rejected.lock().unwrap().clone()?;
        Some(if self.pin.is_some() { format!("TLS_CHANGED:{fp}") } else { format!("TLS_UNTRUSTED:{fp}") })
    }
}

impl ServerCertVerifier for Tofu {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let fp = fingerprint(end_entity);
        if let Some(pin) = &self.pin {
            if *pin == fp {
                return Ok(ServerCertVerified::assertion());
            }
        } else if self.webpki.verify_server_cert(end_entity, intermediates, server_name, ocsp, now).is_ok() {
            return Ok(ServerCertVerified::assertion());
        }
        *self.rejected.lock().unwrap() = Some(fp);
        Err(rustls::Error::General("certificate not trusted".into()))
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.webpki.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.webpki.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.webpki.supported_verify_schemes()
    }
}

/// ring: the provider reqwest already builds (aws-lc-rs would add a C build to every target).
#[allow(deprecated)]
pub(crate) fn provider() -> Arc<rustls::crypto::CryptoProvider> {
    Arc::new(rustls::crypto::ring::default_provider())
}

async fn connect(url: &str, proxy: Option<&str>, pin: Option<&str>) -> Result<Arc<Conn>, String> {
    let server = parse_server(url)?;
    let tcp = match proxy {
        Some(p) => socks5_connect(p, &server.host, server.port).await?,
        // Direct only when no proxy is configured: a configured proxy is never bypassed
        None => TcpStream::connect((server.host.as_str(), server.port))
            .await
            .map_err(|e| format!("Connection failed: {e}"))?,
    };
    let _ = tcp.set_nodelay(true);
    let (reader, writer): (Box<dyn AsyncRead + Send + Unpin>, Writer) = if server.tls {
        let verifier = Arc::new(Tofu::new(pin.map(str::to_owned))?);
        let config = rustls::ClientConfig::builder_with_provider(provider())
            .with_safe_default_protocol_versions()
            .map_err(|e| e.to_string())?
            .dangerous()
            .with_custom_certificate_verifier(verifier.clone())
            .with_no_client_auth();
        let name = ServerName::try_from(server.host.clone()).map_err(|e| e.to_string())?;
        let tls = tokio_rustls::TlsConnector::from(Arc::new(config))
            .connect(name, tcp)
            .await
            .map_err(|e| verifier.error().unwrap_or_else(|| format!("TLS failed: {e}")))?;
        let (r, w) = tokio::io::split(tls);
        (Box::new(r), Box::new(w))
    } else {
        let (r, w) = tcp.into_split();
        (Box::new(r), Box::new(w))
    };
    let conn = Arc::new(Conn {
        writer: Mutex::new(writer),
        pending: Pending::default(),
        next_id: AtomicU64::new(1),
        closed: AtomicBool::new(false),
    });
    tokio::spawn(read_loop(reader, conn.clone()));
    // Required first message on most servers; also proves this is an Electrum server
    let hello = conn.call(&[("server.version".into(), json!(["am-i-exposed", "1.4"]))]).await?;
    if hello.first().and_then(|r| r.get("result")).is_none() {
        return Err("Not an Electrum server (no server.version answer)".into());
    }
    Ok(conn)
}

/// Dispatch responses by id. On EOF or error every waiting call fails (its sender is dropped).
async fn read_loop(reader: Box<dyn AsyncRead + Send + Unpin>, conn: Arc<Conn>) {
    let mut reader = BufReader::new(reader);
    let mut line = Vec::new();
    loop {
        line.clear();
        match (&mut reader).take(MAX_LINE).read_until(b'\n', &mut line).await {
            Ok(0) | Err(_) => break,
            Ok(_) if line.last() != Some(&b'\n') => break, // over MAX_LINE or cut off
            Ok(_) => {}
        }
        // Notifications (no id) are ignored: nothing is subscribed
        let Ok(msg) = serde_json::from_slice::<Value>(&line) else { continue };
        if let Some(id) = msg.get("id").and_then(Value::as_u64) {
            if let Some(tx) = conn.pending.lock().unwrap().remove(&id) {
                let _ = tx.send(msg);
            }
        }
    }
    conn.closed.store(true, Ordering::SeqCst);
    conn.pending.lock().unwrap().clear();
}

impl Conn {
    /// Pipelined calls; each answer is the server's response object ({result} or {error}).
    async fn call(&self, calls: &[(String, Value)]) -> Result<Vec<Value>, String> {
        let mut out = String::new();
        let mut rxs = Vec::with_capacity(calls.len());
        for (method, params) in calls {
            let id = self.next_id.fetch_add(1, Ordering::Relaxed);
            let (tx, rx) = oneshot::channel();
            self.pending.lock().unwrap().insert(id, tx);
            rxs.push(rx);
            out.push_str(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }).to_string());
            out.push('\n');
        }
        // Closed before our ids were registered: the reader will never fail them
        if self.closed.load(Ordering::SeqCst) {
            return Err(CLOSED.into());
        }
        {
            let mut w = self.writer.lock().await;
            w.write_all(out.as_bytes()).await.map_err(|_| CLOSED.to_string())?;
            w.flush().await.map_err(|_| CLOSED.to_string())?;
        }
        let all = async {
            let mut res = Vec::with_capacity(rxs.len());
            for rx in rxs {
                res.push(rx.await.map_err(|_| CLOSED.to_string())?);
            }
            Ok::<_, String>(res)
        };
        timeout(CALL_TIMEOUT, all).await.map_err(|_| "Electrum server timed out".to_string())?
    }
}

const CLOSED: &str = "Electrum connection closed";

#[derive(serde::Deserialize)]
pub struct Call {
    method: String,
    params: Value,
}

impl Electrum {
    async fn conn(&self, key: &str, url: &str, proxy: Option<&str>, pin: Option<&str>) -> Result<Arc<Conn>, String> {
        let mut conns = self.conns.lock().await;
        if let Some(c) = conns.get(key).filter(|c| !c.closed.load(Ordering::SeqCst)) {
            return Ok(c.clone());
        }
        let c = timeout(CONNECT_TIMEOUT, connect(url, proxy, pin))
            .await
            .map_err(|_| "Connection timed out".to_string())??;
        conns.insert(key.to_owned(), c.clone());
        Ok(c)
    }

    pub(crate) async fn call(
        &self,
        url: &str,
        proxy: Option<&str>,
        pin: Option<&str>,
        calls: &[(String, Value)],
    ) -> Result<Vec<Value>, String> {
        // Built-in Tor: its local SOCKS port, or an error while it is off or connecting
        // (never a direct connection). Keyed by the resolved URL: a restarted Tor gets new connections.
        let tor;
        let proxy = if proxy == Some(crate::tor::BUILTIN) {
            tor = crate::tor::proxy_url()?;
            Some(tor.as_str())
        } else {
            proxy
        };
        let key = format!("{url}|{}|{}", proxy.unwrap_or_default(), pin.unwrap_or_default());
        // A pooled connection the server closed while idle: reopen once and resend
        for attempt in 0..2 {
            let conn = self.conn(&key, url, proxy, pin).await?;
            match conn.call(calls).await {
                Err(e) if e == CLOSED && attempt == 0 => {
                    self.conns.lock().await.remove(&key);
                }
                Err(e) => {
                    self.conns.lock().await.remove(&key);
                    return Err(e);
                }
                ok => return ok,
            }
        }
        Err(CLOSED.into())
    }
}

/// Raw Electrum calls for the TypeScript adapter. `proxy`: the configured SOCKS5 proxy or
/// `builtin-tor` (never bypassed); `pin`: the confirmed certificate fingerprint for ssl:// servers.
#[tauri::command]
pub async fn electrum_call(
    state: State<'_, Electrum>,
    url: String,
    proxy: Option<String>,
    pin: Option<String>,
    calls: Vec<Call>,
) -> Result<Vec<Value>, String> {
    let calls: Vec<(String, Value)> = calls.into_iter().map(|c| (c.method, c.params)).collect();
    state.call(&url, proxy.as_deref(), pin.as_deref(), &calls).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    #[test]
    fn parses_server_urls() {
        assert_eq!(parse_server("ssl://Host.example:50002").unwrap(), Server { tls: true, host: "host.example".into(), port: 50002 });
        assert_eq!(parse_server("tcp://10.0.0.2:50001/").unwrap(), Server { tls: false, host: "10.0.0.2".into(), port: 50001 });
        assert_eq!(parse_server("ssl://[::1]:50002").unwrap(), Server { tls: true, host: "::1".into(), port: 50002 });
        assert!(parse_server("http://host:50001").is_err());
        assert!(parse_server("ssl://host").is_err());
        assert!(parse_server("ssl://:50002").is_err());
        assert!(parse_server("ssl://host:0").is_err());
    }

    #[test]
    fn socks_request_carries_the_host_name() {
        let r = socks_connect_request("abc.onion", 50001).unwrap();
        assert_eq!(&r[..5], &[5, 1, 0, 3, 9]);
        assert_eq!(&r[5..14], b"abc.onion");
        assert_eq!(&r[14..], &50001u16.to_be_bytes());
        assert!(socks_connect_request(&"a".repeat(256), 1).is_err());
        assert_eq!(parse_proxy("socks5h://127.0.0.1:9050").unwrap(), Proxy { host: "127.0.0.1".into(), port: 9050, auth: None });
        assert_eq!(
            parse_proxy("socks5h://ab:cd@127.0.0.1:9150").unwrap(),
            Proxy { host: "127.0.0.1".into(), port: 9150, auth: Some(("ab".into(), "cd".into())) }
        );
        assert!(parse_proxy("socks5h://nopass@127.0.0.1:9150").is_err());
    }

    /// A fake SOCKS5 proxy that requires user "u" / password "p" (RFC 1929), then
    /// answers the CONNECT and sends "hi" as the target. Returns the proxy URL base.
    async fn fake_socks() -> (String, tokio::task::JoinHandle<Vec<u8>>) {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        let h = tokio::spawn(async move {
            let (mut s, _) = l.accept().await.unwrap();
            let mut greet = [0u8; 3];
            s.read_exact(&mut greet).await.unwrap();
            if greet != [5, 1, 2] {
                s.write_all(&[5, 0xff]).await.unwrap();
                return greet.to_vec();
            }
            s.write_all(&[5, 2]).await.unwrap();
            let mut auth = vec![0u8; 2];
            s.read_exact(&mut auth).await.unwrap();
            let mut u = vec![0u8; auth[1] as usize];
            s.read_exact(&mut u).await.unwrap();
            let mut pl = [0u8; 1];
            s.read_exact(&mut pl).await.unwrap();
            let mut p = vec![0u8; pl[0] as usize];
            s.read_exact(&mut p).await.unwrap();
            if auth[0] != 1 || u != b"u" || p != b"p" {
                s.write_all(&[1, 1]).await.unwrap();
                return p;
            }
            s.write_all(&[1, 0]).await.unwrap();
            let mut req = vec![0u8; 5];
            s.read_exact(&mut req).await.unwrap();
            let mut rest = vec![0u8; req[4] as usize + 2];
            s.read_exact(&mut rest).await.unwrap();
            s.write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0]).await.unwrap();
            s.write_all(b"hi").await.unwrap();
            rest
        });
        (addr.to_string(), h)
    }

    #[tokio::test]
    async fn socks5_username_password_auth() {
        let (addr, h) = fake_socks().await;
        let mut s = socks5_connect(&format!("socks5h://u:p@{addr}"), "abc.onion", 50001).await.unwrap();
        let mut hi = [0u8; 2];
        s.read_exact(&mut hi).await.unwrap();
        assert_eq!(&hi, b"hi");
        let target = h.await.unwrap();
        assert_eq!(&target[..9], b"abc.onion");
        // Wrong password: refused, no stream
        let (addr, h) = fake_socks().await;
        let err = socks5_connect(&format!("socks5h://u:x@{addr}"), "abc.onion", 50001).await.unwrap_err();
        assert!(err.contains("credentials"), "{err}");
        h.await.unwrap();
        // No credentials configured, proxy demands them: refused
        let (addr, h) = fake_socks().await;
        assert!(socks5_connect(&format!("socks5h://{addr}"), "abc.onion", 50001).await.is_err());
        assert_eq!(h.await.unwrap(), vec![5, 1, 0]);
    }

    #[tokio::test]
    async fn builtin_tor_off_fails_without_connecting() {
        crate::tor::tor_stop();
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("tcp://{}", l.local_addr().unwrap());
        let err = Electrum::default()
            .call(&url, Some(crate::tor::BUILTIN), None, &[("a".to_string(), json!([]))])
            .await
            .unwrap_err();
        assert!(err.contains("Tor"), "{err}");
        // Nothing reached the server directly
        assert!(timeout(Duration::from_millis(100), l.accept()).await.is_err());
    }

    #[test]
    fn tofu_pins_and_reports_fingerprints() {
        let cert = CertificateDer::from(vec![1u8, 2, 3]);
        let fp = fingerprint(&cert);
        assert_eq!(fp.len(), 64);
        let name = ServerName::try_from("node.local").unwrap();
        // Not a valid certificate under web roots, no pin: rejected with its fingerprint
        let t = Tofu::new(None).unwrap();
        assert!(t.verify_server_cert(&cert, &[], &name, &[], UnixTime::now()).is_err());
        assert_eq!(t.error(), Some(format!("TLS_UNTRUSTED:{fp}")));
        // Pinned: accepted
        let t = Tofu::new(Some(fp.to_uppercase())).unwrap();
        assert!(t.verify_server_cert(&cert, &[], &name, &[], UnixTime::now()).is_ok());
        assert_eq!(t.error(), None);
        // Pin differs: rejected as changed
        let t = Tofu::new(Some("00".repeat(32))).unwrap();
        assert!(t.verify_server_cert(&cert, &[], &name, &[], UnixTime::now()).is_err());
        assert_eq!(t.error(), Some(format!("TLS_CHANGED:{fp}")));
    }

    /// A fake Electrum server: answers each request line with {"id", "result": [method, params]},
    /// out of order within a batch, and closes after `close_after` requests.
    async fn fake_server(close_after: usize) -> (String, tokio::task::JoinHandle<()>) {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("tcp://{}", l.local_addr().unwrap());
        let h = tokio::spawn(async move {
            loop {
                let (s, _) = l.accept().await.unwrap();
                let (r, mut w) = s.into_split();
                let mut lines = BufReader::new(r).lines();
                let mut held: Option<String> = None;
                let mut n = 0;
                while let Ok(Some(line)) = lines.next_line().await {
                    let req: Value = serde_json::from_str(&line).unwrap();
                    let res = json!({ "jsonrpc": "2.0", "id": req["id"], "result": [req["method"], req["params"]] }).to_string() + "\n";
                    // Swap pairs of answers to prove responses are matched by id
                    match held.take() {
                        None if req["method"] == "hold" => held = Some(res),
                        None => w.write_all(res.as_bytes()).await.unwrap(),
                        Some(prev) => w.write_all((res + &prev).as_bytes()).await.unwrap(),
                    }
                    n += 1;
                    if n == close_after {
                        break;
                    }
                }
            }
        });
        (url, h)
    }

    /// Manual: `ELECTRUM_SMOKE=ssl://host:50002 cargo test --lib electrum -- --ignored --nocapture`.
    /// Uses a public example txid from docs/testing-reference.md; prints sizes only.
    #[tokio::test]
    #[ignore]
    async fn smoke_real_server() {
        let url = std::env::var("ELECTRUM_SMOKE").unwrap_or_else(|_| "ssl://electrum.blockstream.info:50002".into());
        let pin = std::env::var("ELECTRUM_PIN").ok();
        let e = Electrum::default();
        let txid = "323df21f0b0756f98336437aa3d2fb87e02b59f1946b714a7b09df04d429dec2";
        let calls = vec![
            ("blockchain.headers.subscribe".to_string(), json!([])),
            ("blockchain.block.header".to_string(), json!([0])),
            ("blockchain.transaction.get".to_string(), json!([txid])),
            ("blockchain.estimatefee".to_string(), json!([6])),
        ];
        match e.call(&url, None, pin.as_deref(), &calls).await {
            Ok(r) => {
                println!("tip: {}", r[0]["result"]["height"]);
                println!("genesis header: {} hex chars", r[1]["result"].as_str().map_or(0, str::len));
                println!("tx: {} hex chars", r[2]["result"].as_str().map_or(0, str::len));
                println!("estimatefee(6): {}", r[3]["result"]);
                assert!(r[2]["result"].as_str().is_some_and(|h| h.len() > 100));
            }
            Err(err) => panic!("{err}"),
        }
    }

    #[tokio::test]
    async fn pipelines_matches_by_id_and_reconnects() {
        // 1 server.version + 2 calls, then the server drops the connection
        let (url, h) = fake_server(3).await;
        let e = Electrum::default();
        let calls = vec![("hold".to_string(), json!([1])), ("b".to_string(), json!(["x"]))];
        let res = e.call(&url, None, None, &calls).await.unwrap();
        assert_eq!(res[0]["result"], json!(["hold", [1]]));
        assert_eq!(res[1]["result"], json!(["b", ["x"]]));
        // The pooled connection is closed now: the call reopens it and succeeds
        tokio::time::sleep(Duration::from_millis(50)).await;
        let res = e.call(&url, None, None, &[("c".to_string(), json!([]))]).await.unwrap();
        assert_eq!(res[0]["result"], json!(["c", []]));
        h.abort();
    }
}
