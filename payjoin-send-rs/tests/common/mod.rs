//! Local Payjoin stack shared by the stack tests: two payjoin-mailroom
//! instances (directory and relay; a mailroom refuses to relay to itself)
//! started per test from `PAYJOIN_MAILROOM_BIN`, and the in-process test
//! receiver. Without `PAYJOIN_MAILROOM_BIN` `stack()` returns `None` (the
//! test is skipped with a message), or panics when `CI` is set.
#![allow(dead_code)]

#[path = "../../src/bin/pj-test-receiver.rs"]
pub mod receiver;

use std::io::Read;
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use payjoin::bitcoin::base64::engine::general_purpose::STANDARD as B64;
use payjoin::bitcoin::base64::Engine as _;
use payjoin::OhttpKeys;
use payjoin_send_rs::HttpReq;

pub const WAIT: Duration = Duration::from_secs(30);

// --- local stack ---------------------------------------------------------

pub struct Proc(Child);

impl Drop for Proc {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

pub struct Stack {
    pub directory: String,
    pub relay: String,
    pub keys: OhttpKeys,
    _procs: [Proc; 2],
}

pub fn free_port() -> u16 {
    TcpListener::bind("127.0.0.1:0")
        .expect("bind")
        .local_addr()
        .expect("addr")
        .port()
}

pub fn mailroom(bin: &str, port: u16) -> Proc {
    static N: AtomicUsize = AtomicUsize::new(0);
    let dir = PathBuf::from(env!("CARGO_TARGET_TMPDIR")).join(format!(
        "mailroom-{}-{}-{port}",
        std::process::id(),
        N.fetch_add(1, Ordering::SeqCst)
    ));
    std::fs::create_dir_all(&dir).expect("mailroom dir");
    let child = Command::new(bin)
        .current_dir(&dir)
        .env("PJ_LISTENER", format!("127.0.0.1:{port}"))
        .env("PJ_STORAGE_DIR", dir.join("data"))
        // Empty polls long-poll 30 s by default; 1 s keeps the tests short.
        // The engine itself assumes nothing about this timeout.
        .env("PJ_TIMEOUT", "1")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn payjoin-mailroom");
    let proc = Proc(child);
    let end = Instant::now() + Duration::from_secs(20);
    while TcpStream::connect(("127.0.0.1", port)).is_err() {
        assert!(Instant::now() < end, "mailroom on {port} did not start");
        std::thread::sleep(Duration::from_millis(100));
    }
    proc
}

pub fn stack() -> Option<Stack> {
    let Ok(bin) = std::env::var("PAYJOIN_MAILROOM_BIN") else {
        assert!(
            std::env::var("CI").is_err(),
            "PAYJOIN_MAILROOM_BIN must be set in CI"
        );
        eprintln!("skipped: set PAYJOIN_MAILROOM_BIN to run the Payjoin stack tests");
        return None;
    };
    let (dp, rp) = (free_port(), free_port());
    let procs = [mailroom(&bin, dp), mailroom(&bin, rp)];
    let directory = format!("http://localhost:{dp}");
    let keys = receiver::fetch_ohttp_keys(&directory);
    Some(Stack {
        directory,
        relay: format!("http://localhost:{rp}"),
        keys,
        _procs: procs,
    })
}

/// POST an engine request; status 0 on a network failure.
pub fn send(req: &HttpReq) -> (u16, String) {
    let body = B64.decode(&req.body_b64).expect("request body base64");
    let res = match ureq::post(&req.url)
        .set("Content-Type", &req.content_type)
        .send_bytes(&body)
    {
        Ok(res) => res,
        Err(ureq::Error::Status(_, res)) => res,
        Err(_) => return (0, String::new()),
    };
    let status = res.status();
    let mut out = Vec::new();
    res.into_reader()
        .read_to_end(&mut out)
        .expect("read response");
    (status, B64.encode(out))
}
