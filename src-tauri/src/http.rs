//! External HTTP for the webview (src/lib/platform.ts routes every external
//! request here once a backend is chosen).
//!
//! One reqwest client per proxy setting, kept for the app's lifetime, so
//! connections are reused (keep-alive, HTTP/2 when the server offers it): no
//! new TCP, SOCKS and TLS handshake per request, which matters most over Tor.
//! The whole response goes back in one binary IPC message, gzip-compressed on
//! the wire. No cookie jar, no Origin header.

use std::collections::HashMap;
use std::sync::Mutex;

use tauri::ipc::Response;
use tauri::State;
use tokio::sync::oneshot;

#[derive(Default)]
pub struct Http {
    /// Key: the SOCKS5 proxy URL (built-in Tor resolved to its port), "" for direct.
    clients: Mutex<HashMap<String, reqwest::Client>>,
    /// Dropping a sender cancels its request.
    inflight: Mutex<HashMap<u32, oneshot::Sender<()>>>,
}

#[derive(serde::Deserialize)]
pub struct Req {
    id: u32,
    url: String,
    method: String,
    headers: Vec<(String, String)>,
    body: Option<String>,
    /// A configured proxy is never bypassed: if it is down, the request fails.
    proxy: Option<String>,
}

impl Http {
    pub(crate) fn client(&self, proxy: Option<&str>) -> Result<reqwest::Client, String> {
        // Built-in Tor: its local SOCKS port, or an error while it is off or connecting
        let tor;
        let proxy = if proxy == Some(crate::tor::BUILTIN) {
            tor = crate::tor::proxy_url()?;
            Some(tor.as_str())
        } else {
            proxy
        };
        let key = proxy.unwrap_or_default();
        let mut clients = self.clients.lock().unwrap();
        if let Some(c) = clients.get(key) {
            return Ok(c.clone());
        }
        let mut builder = reqwest::Client::builder();
        if let Some(p) = proxy {
            builder = builder.proxy(reqwest::Proxy::all(p).map_err(|e| e.to_string())?);
        }
        let client = builder.build().map_err(|e| e.to_string())?;
        clients.insert(key.to_owned(), client.clone());
        Ok(client)
    }
}

/// Response wire format: [u32 BE meta length][meta JSON: [status, url, headers]][body].
async fn send(client: reqwest::Client, req: Req) -> Result<Response, String> {
    let method = reqwest::Method::from_bytes(req.method.as_bytes()).map_err(|e| e.to_string())?;
    let mut rb = client.request(method, &req.url);
    for (k, v) in &req.headers {
        rb = rb.header(k, v);
    }
    if let Some(body) = req.body {
        rb = rb.body(body);
    }
    let res = rb.send().await.map_err(|e| e.to_string())?;
    let status = res.status().as_u16();
    let url = res.url().to_string();
    // Header values as ISO-8859-1, so any byte survives as a ByteString for `new Headers()`
    let headers: Vec<(&str, String)> = res
        .headers()
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_bytes().iter().map(|&b| b as char).collect()))
        .collect();
    let meta = serde_json::to_vec(&(status, url, headers)).map_err(|e| e.to_string())?;
    let body = res.bytes().await.map_err(|e| e.to_string())?;
    let mut out = Vec::with_capacity(4 + meta.len() + body.len());
    out.extend_from_slice(&(meta.len() as u32).to_be_bytes());
    out.extend_from_slice(&meta);
    out.extend_from_slice(&body);
    Ok(Response::new(out))
}

#[tauri::command]
pub async fn http_fetch(state: State<'_, Http>, req: Req) -> Result<Response, String> {
    let client = state.client(req.proxy.as_deref())?;
    let id = req.id;
    let (tx, rx) = oneshot::channel();
    state.inflight.lock().unwrap().insert(id, tx);
    let result = tokio::select! {
        r = send(client, req) => r,
        _ = rx => Err("Request cancelled".into()),
    };
    state.inflight.lock().unwrap().remove(&id);
    result
}

#[tauri::command]
pub fn http_cancel(state: State<'_, Http>, id: u32) {
    state.inflight.lock().unwrap().remove(&id);
}
