//! BIP77 v2 Payjoin sender engine over rust-payjoin. No I/O: every call takes
//! and returns plain data; the caller does the HTTP and stores the events.

use std::collections::HashMap;
use std::str::FromStr;

use payjoin::bitcoin::address::NetworkChecked;
use payjoin::bitcoin::base64::engine::general_purpose::STANDARD as B64;
use payjoin::bitcoin::base64::Engine as _;
use payjoin::bitcoin::bech32::primitives::decode::CheckedHrpstring;
use payjoin::bitcoin::bech32::NoChecksum;
use payjoin::bitcoin::hashes::{sha256, Hash};
use payjoin::bitcoin::hex::DisplayHex;
use payjoin::bitcoin::psbt::Psbt;
use payjoin::bitcoin::secp256k1::rand::random;
use payjoin::bitcoin::{Amount, FeeRate};
use payjoin::directory::ENCAPSULATED_MESSAGE_BYTES;
use payjoin::persist::{InMemoryPersister, OptionalTransitionOutcome, SessionPersister};
use payjoin::send::v2::{
    replay_event_log, CreateRequestError, PollingForProposal, SendSession, Sender, SenderBuilder,
    SessionEvent, WithReplyKey,
};
use payjoin::{OhttpResponse, OutputSubstitution, PjParam, Uri};
use serde::{Deserialize, Serialize};

pub mod json_api;
pub mod receive;
#[cfg(target_arch = "wasm32")]
mod wasm;

/// `<crate version>+<rust-payjoin rev short>`. Stored with each session's
/// events: event JSON has no stability guarantee across library versions.
pub const ENGINE_VERSION: &str = concat!(env!("CARGO_PKG_VERSION"), "+4cb8471");

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PjInfo {
    /// "v2" or "v1".
    pub version: String,
    /// Unix seconds (v2 only).
    pub expires_at: Option<u64>,
    /// Hex SHA-256 of the receiver key (v2 only), for reuse checks.
    pub mailbox_id_hash: Option<String>,
    pub output_substitution: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ParsedUri {
    pub address: String,
    pub amount_sat: Option<u64>,
    pub label: Option<String>,
    pub message: Option<String>,
    pub pj: Option<PjInfo>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SendOptions {
    pub fee_contribution_sat: u64,
    pub change_index: Option<usize>,
    pub min_fee_rate_sat_vb: f64,
    pub lock_output: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HttpReq {
    pub req_id: String,
    pub url: String,
    pub body_b64: String,
    pub content_type: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Processed {
    pub events_appended: Vec<String>,
    /// "posted" | "waiting" | "proposal" | "fatal" | "transient"
    pub outcome: String,
    pub proposal_psbt_b64: Option<String>,
    pub error: Option<String>,
    /// Transient because the response failed OHTTP decapsulation: the relay
    /// may be at fault, switch to another one.
    pub relay_suspect: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ResumeState {
    Posting,
    Polling,
    Closed,
    Expired,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EngineError {
    InvalidUri(String),
    /// No v2 `pj` (v1-only or none): pay normally.
    UnsupportedVersion,
    Expired,
    InvalidPsbt(String),
    InvalidOptions(String),
    /// A builder check failed (payee output, amount, change, fee).
    Build(String),
    /// The Original does not fit in message A.
    TooLarge(String),
    Request(String),
    UnknownSession,
    UnknownRequest,
    /// The library session is closed (proposal received, fatal error or expired).
    Closed,
    /// The stored events cannot be replayed by this engine version.
    Replay(String),
    /// Receive: this Original gets no Payjoin (the reason), broadcast it.
    NoPayjoin(String),
}

impl EngineError {
    pub fn kind(&self) -> &'static str {
        match self {
            EngineError::InvalidUri(_) => "invalid-uri",
            EngineError::UnsupportedVersion => "unsupported-version",
            EngineError::Expired => "expired",
            EngineError::InvalidPsbt(_) => "invalid-psbt",
            EngineError::InvalidOptions(_) => "invalid-options",
            EngineError::Build(_) => "build",
            EngineError::TooLarge(_) => "too-large",
            EngineError::Request(_) => "request",
            EngineError::UnknownSession => "unknown-session",
            EngineError::UnknownRequest => "unknown-request",
            EngineError::Closed => "closed",
            EngineError::Replay(_) => "replay",
            EngineError::NoPayjoin(_) => "no-payjoin",
        }
    }

    pub fn message(&self) -> String {
        match self {
            EngineError::InvalidUri(m)
            | EngineError::InvalidPsbt(m)
            | EngineError::InvalidOptions(m)
            | EngineError::Build(m)
            | EngineError::TooLarge(m)
            | EngineError::Request(m)
            | EngineError::Replay(m)
            | EngineError::NoPayjoin(m) => m.clone(),
            other => other.kind().to_string(),
        }
    }
}

enum State {
    Posting(Sender<WithReplyKey>),
    Polling(Sender<PollingForProposal>),
    Closed,
    Expired,
}

struct Live {
    state: State,
    /// OHTTP response contexts by req_id; `true` for the Original's POST.
    /// They cannot be persisted: after a restart a fresh request is made.
    ctxs: HashMap<String, (bool, OhttpResponse)>,
}

#[derive(Default)]
pub struct Engine {
    sessions: HashMap<String, Live>,
    recv: HashMap<String, receive::RecvLive>,
}

impl Engine {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn parse_uri(&self, uri: &str) -> Result<ParsedUri, EngineError> {
        let parsed = match Uri::try_from(uri) {
            Ok(u) => u.assume_checked(),
            // With only the `v2` feature a v1 `pj` fails the whole parse:
            // reparse without it so the address and amount still show.
            Err(e) if is_not_v2(&e.to_string()) => {
                let u = Uri::try_from(strip_pj(uri).as_str())
                    .map_err(|e| EngineError::InvalidUri(e.to_string()))?
                    .assume_checked();
                let mut out = fields(&u);
                out.pj = Some(PjInfo {
                    version: "v1".into(),
                    expires_at: None,
                    mailbox_id_hash: None,
                    output_substitution: query_param(uri, "pjos").as_deref() != Some("0"),
                });
                return Ok(out);
            }
            Err(e) => return Err(EngineError::InvalidUri(e.to_string())),
        };
        let mut out = fields(&parsed);
        if let Ok(pj_uri) = parsed.check_pj_supported() {
            let extras = pj_uri.extras();
            #[allow(unreachable_patterns)]
            if let PjParam::V2(param) = extras.pj_param() {
                out.pj = Some(PjInfo {
                    version: "v2".into(),
                    expires_at: fragment_expiry(&extras.endpoint()),
                    mailbox_id_hash: Some(
                        sha256::Hash::hash(&param.receiver_pubkey().to_compressed_bytes())
                            .to_string(),
                    ),
                    output_substitution: extras.output_substitution()
                        == OutputSubstitution::Enabled,
                });
            }
        }
        Ok(out)
    }

    /// Dry run at Review: the builder checks and the message A size.
    pub fn check(
        &self,
        original_psbt_b64: &str,
        uri: &str,
        opts: &SendOptions,
    ) -> Result<(), EngineError> {
        build(original_psbt_b64, uri, opts).map(drop)
    }

    pub fn start(
        &mut self,
        session_id: &str,
        original_psbt_b64: &str,
        uri: &str,
        opts: &SendOptions,
    ) -> Result<Vec<String>, EngineError> {
        let (sender, events) = build(original_psbt_b64, uri, opts)?;
        self.sessions.insert(
            session_id.to_string(),
            Live {
                state: State::Posting(sender),
                ctxs: HashMap::new(),
            },
        );
        Ok(events)
    }

    /// The Original's POST until it is posted, then polls.
    pub fn next_request(
        &mut self,
        session_id: &str,
        relay_url: &str,
    ) -> Result<HttpReq, EngineError> {
        let live = self
            .sessions
            .get_mut(session_id)
            .ok_or(EngineError::UnknownSession)?;
        let (made, is_post) = match &live.state {
            State::Posting(s) => (s.create_v2_post_request(relay_url), true),
            State::Polling(s) => (s.create_poll_request(relay_url), false),
            State::Closed => return Err(EngineError::Closed),
            State::Expired => return Err(EngineError::Expired),
        };
        let (req, ctx) = made.map_err(create_error)?;
        let req_id = random::<[u8; 16]>().to_lower_hex_string();
        live.ctxs.insert(req_id.clone(), (is_post, ctx));
        Ok(HttpReq {
            req_id,
            url: req.url,
            body_b64: B64.encode(&req.body),
            content_type: req.content_type.to_string(),
        })
    }

    /// `status` 0 means the request failed on the network.
    pub fn process_response(
        &mut self,
        session_id: &str,
        req_id: &str,
        status: u16,
        body_b64: &str,
    ) -> Result<Processed, EngineError> {
        let live = self
            .sessions
            .get_mut(session_id)
            .ok_or(EngineError::UnknownSession)?;
        let (is_post, ctx) = live
            .ctxs
            .remove(req_id)
            .ok_or(EngineError::UnknownRequest)?;
        let body = match gateway_body(status, body_b64) {
            Ok(body) => body,
            Err((error, suspect)) => return Ok(Processed::transient(error, suspect)),
        };
        let persister = InMemoryPersister::default();
        match (&live.state, is_post) {
            (State::Posting(s), true) => {
                match s.clone().process_response(&body, ctx).save(&persister) {
                    Ok(next) => {
                        live.state = State::Polling(next);
                        Ok(Processed::new("posted", events(&persister)?))
                    }
                    Err(e) if e.is_transient() => {
                        let suspect = e
                            .api_error_ref()
                            .is_some_and(|a| a.is_ohttp_decapsulation_failure());
                        Ok(Processed::transient(e.to_string(), suspect))
                    }
                    Err(e) => {
                        live.state = State::Closed;
                        Ok(Processed::fatal(e.to_string(), events(&persister)?))
                    }
                }
            }
            // A second POST answer after the first moved the session on: the
            // mailbox is write-once, nothing to do.
            (State::Polling(_), true) => Ok(Processed::new("posted", Vec::new())),
            (State::Polling(s), false) => {
                match s.clone().process_response(&body, ctx).save(&persister) {
                    Ok(OptionalTransitionOutcome::Progress(psbt)) => {
                        live.state = State::Closed;
                        let mut p = Processed::new("proposal", events(&persister)?);
                        p.proposal_psbt_b64 = Some(psbt.to_string());
                        Ok(p)
                    }
                    Ok(OptionalTransitionOutcome::Stasis(_)) => {
                        Ok(Processed::new("waiting", Vec::new()))
                    }
                    Err(e) if e.is_transient() => {
                        let suspect = e
                            .api_error_ref()
                            .is_some_and(|a| a.is_ohttp_decapsulation_failure());
                        Ok(Processed::transient(e.to_string(), suspect))
                    }
                    Err(e) => {
                        live.state = State::Closed;
                        Ok(Processed::fatal(e.to_string(), events(&persister)?))
                    }
                }
            }
            (State::Expired, _) => Err(EngineError::Expired),
            (State::Closed, _) => Err(EngineError::Closed),
            (State::Posting(_), false) => Err(EngineError::UnknownRequest),
        }
    }

    /// Rebuild the live session from stored events, replacing any live
    /// session with the same id.
    pub fn resume(
        &mut self,
        session_id: &str,
        events: &[String],
    ) -> Result<ResumeState, EngineError> {
        self.sessions.remove(session_id);
        let persister = InMemoryPersister::<SessionEvent>::default();
        for e in events {
            let event = serde_json::from_str(e).map_err(|e| EngineError::Replay(e.to_string()))?;
            let _ = persister.save_event(event);
        }
        let (state, resumed) = match replay_event_log(&persister) {
            Ok((SendSession::WithReplyKey(s), _)) => (State::Posting(s), ResumeState::Posting),
            Ok((SendSession::PollingForProposal(s), _)) => {
                (State::Polling(s), ResumeState::Polling)
            }
            Ok(_) => (State::Closed, ResumeState::Closed),
            Err(e) if e.is_expired() => (State::Expired, ResumeState::Expired),
            Err(e) => return Err(EngineError::Replay(e.to_string())),
        };
        self.sessions.insert(
            session_id.to_string(),
            Live {
                state,
                ctxs: HashMap::new(),
            },
        );
        Ok(resumed)
    }
}

impl Processed {
    fn new(outcome: &str, events_appended: Vec<String>) -> Self {
        Processed {
            events_appended,
            outcome: outcome.into(),
            proposal_psbt_b64: None,
            error: None,
            relay_suspect: false,
        }
    }

    fn transient(error: String, relay_suspect: bool) -> Self {
        Processed {
            error: Some(error),
            relay_suspect,
            ..Self::new("transient", Vec::new())
        }
    }

    fn fatal(error: String, events_appended: Vec<String>) -> Self {
        Processed {
            error: Some(error),
            ..Self::new("fatal", events_appended)
        }
    }
}

/// Build the sender (and its `Created` event) after a dry-run POST request,
/// which enforces the message A size and the URI expiry.
fn build(
    original_psbt_b64: &str,
    uri: &str,
    opts: &SendOptions,
) -> Result<(Sender<WithReplyKey>, Vec<String>), EngineError> {
    let mut psbt = Psbt::from_str(original_psbt_b64.trim())
        .map_err(|e| EngineError::InvalidPsbt(e.to_string()))?;
    strip_identifying_fields(&mut psbt);
    let pj_uri = match Uri::try_from(uri) {
        Ok(u) => u
            .assume_checked()
            .check_pj_supported()
            .map_err(|_| EngineError::UnsupportedVersion)?,
        Err(e) if is_not_v2(&e.to_string()) => return Err(EngineError::UnsupportedVersion),
        Err(e) => return Err(EngineError::InvalidUri(e.to_string())),
    };
    let PjParam::V2(param) = pj_uri.extras().pj_param() else {
        return Err(EngineError::UnsupportedVersion);
    };
    let rate = opts.min_fee_rate_sat_vb;
    if !rate.is_finite() || !(0.0..=100_000.0).contains(&rate) {
        return Err(EngineError::InvalidOptions(format!(
            "min_fee_rate_sat_vb {rate}"
        )));
    }
    let rate = FeeRate::from_sat_per_kwu((rate * 250.0).round() as u64);
    let mut builder = SenderBuilder::from_parts(psbt, param, pj_uri.address(), pj_uri.amount());
    // `from_parts` ignores the URI's `pjos=0`: honour the receiver's promise too.
    if opts.lock_output || pj_uri.extras().output_substitution() == OutputSubstitution::Disabled {
        builder = builder.always_disable_output_substitution();
    }
    let transition = if opts.fee_contribution_sat == 0 {
        builder.build_non_incentivizing(rate)
    } else {
        builder.build_with_additional_fee(
            Amount::from_sat(opts.fee_contribution_sat),
            opts.change_index,
            rate,
            false,
        )
    }
    .map_err(|e| EngineError::Build(e.to_string()))?;
    let persister = InMemoryPersister::default();
    let Ok(sender) = transition.save(&persister);
    sender
        .create_v2_post_request("https://relay.invalid")
        .map_err(create_error)?;
    Ok((sender, events(&persister)?))
}

/// What the library leaves in the Original (`non_witness_utxo`, output
/// scripts) or keeps in the stored `Created` event (everything): no xpub,
/// derivation, proprietary or unknown field, no output `redeem_script`,
/// `witness_script` or `tap_tree`, and no `non_witness_utxo` on a finalized
/// segwit input (its `witness_utxo` is derived from it when missing).
fn strip_identifying_fields(psbt: &mut Psbt) {
    psbt.xpub.clear();
    psbt.proprietary.clear();
    psbt.unknown.clear();
    for (txin, input) in psbt.unsigned_tx.input.iter().zip(psbt.inputs.iter_mut()) {
        input.bip32_derivation.clear();
        input.tap_key_origins.clear();
        input.tap_internal_key = None;
        input.tap_merkle_root = None;
        input.proprietary.clear();
        input.unknown.clear();
        let segwit = input
            .final_script_witness
            .as_ref()
            .is_some_and(|w| !w.is_empty());
        let matches =
            |tx: &payjoin::bitcoin::Transaction| tx.compute_txid() == txin.previous_output.txid;
        if segwit && input.non_witness_utxo.as_ref().is_some_and(matches) {
            let tx = input.non_witness_utxo.take().expect("checked above");
            if input.witness_utxo.is_none() {
                input.witness_utxo = tx.output.get(txin.previous_output.vout as usize).cloned();
            }
        }
    }
    for output in psbt.outputs.iter_mut() {
        output.bip32_derivation.clear();
        output.tap_key_origins.clear();
        output.tap_internal_key = None;
        // These mark the change output; the app restores them for signing.
        output.redeem_script = None;
        output.witness_script = None;
        output.tap_tree = None;
        output.proprietary.clear();
        output.unknown.clear();
    }
}

/// Only the directory's gateway can end a session, and only through a
/// response that passes OHTTP decapsulation. Anything the relay or the
/// network can produce on its own is transient: `Err((error, relay_suspect))`.
pub(crate) fn gateway_body(status: u16, body_b64: &str) -> Result<Vec<u8>, (String, bool)> {
    if status != 200 {
        return Err((format!("relay answered HTTP {status}"), false));
    }
    let body = B64
        .decode(body_b64)
        .map_err(|_| ("malformed response body".to_string(), false))?;
    // A 200 that is not the size of an OHTTP response did not come from
    // the gateway (the library counts it as a decapsulation failure).
    if body.len() != ENCAPSULATED_MESSAGE_BYTES {
        return Err((format!("unexpected response size {}", body.len()), true));
    }
    Ok(body)
}

fn create_error(e: CreateRequestError) -> EngineError {
    let message = e.to_string();
    if e.is_expired() {
        EngineError::Expired
    } else if message.contains("too large") {
        EngineError::TooLarge(message)
    } else {
        EngineError::Request(message)
    }
}

fn events<E: Serialize + Clone + 'static>(
    persister: &InMemoryPersister<E>,
) -> Result<Vec<String>, EngineError> {
    let Ok(events) = persister.load();
    events
        .map(|e| serde_json::to_string(&e).map_err(|e| EngineError::Request(e.to_string())))
        .collect()
}

fn is_not_v2(error: &str) -> bool {
    error.contains("NotV2")
}

fn fields(u: &Uri<NetworkChecked>) -> ParsedUri {
    ParsedUri {
        address: u.address().to_string(),
        amount_sat: u.amount().map(|a| a.to_sat()),
        label: u.label(),
        message: u.message(),
        pj: None,
    }
}

fn query_param(uri: &str, key: &str) -> Option<String> {
    let query = uri.split_once('?')?.1;
    query.split('&').find_map(|kv| {
        let (k, v) = kv.split_once('=').unwrap_or((kv, ""));
        k.eq_ignore_ascii_case(key).then(|| v.to_string())
    })
}

/// The URI without `pj`, `pjos` and their `req-` forms.
fn strip_pj(uri: &str) -> String {
    let Some((base, query)) = uri.split_once('?') else {
        return uri.to_string();
    };
    let kept: Vec<&str> = query
        .split('&')
        .filter(|kv| {
            let key = kv.split('=').next().unwrap_or("").to_ascii_lowercase();
            !matches!(key.as_str(), "pj" | "pjos" | "req-pj" | "req-pjos")
        })
        .collect();
    if kept.is_empty() {
        base.to_string()
    } else {
        format!("{base}?{}", kept.join("&"))
    }
}

/// `EX1` from the `pj` fragment: a no-checksum bech32 u32 (little endian),
/// unix seconds. `PjParam::expiration()` is `pub(crate)` at the pinned rev.
fn fragment_expiry(endpoint: &str) -> Option<u64> {
    let fragment = endpoint.split_once('#')?.1;
    let delim = if fragment.contains('-') { '-' } else { '+' };
    let param = fragment.split(delim).find(|p| p.starts_with("EX1"))?;
    let decoded = CheckedHrpstring::new::<NoChecksum>(param).ok()?;
    let bytes: [u8; 4] = decoded.byte_iter().collect::<Vec<u8>>().try_into().ok()?;
    Some(u32::from_le_bytes(bytes) as u64)
}
