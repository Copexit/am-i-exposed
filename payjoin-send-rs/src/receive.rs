//! BIP77 v2 Payjoin receiver over rust-payjoin, beside the sender in the same
//! `Engine` (separate session map). No I/O, same reply style as the sender.

use std::collections::HashMap;
use std::str::FromStr;
use std::time::Duration;

use payjoin::bitcoin::base64::engine::general_purpose::STANDARD as B64;
use payjoin::bitcoin::base64::Engine as _;
use payjoin::bitcoin::consensus::encode::serialize_hex;
use payjoin::bitcoin::hex::DisplayHex;
use payjoin::bitcoin::psbt::{Input, Psbt};
use payjoin::bitcoin::secp256k1::rand::random;
use payjoin::bitcoin::{Address, Amount, FeeRate, Script, TxIn, TxOut};
use payjoin::persist::{
    InMemoryPersister, OptionalTransitionOutcome, PersistedError, SessionPersister,
};
use payjoin::receive::v2::{
    replay_event_log, CreateRequestError, HasReplyableError, ReceiveSession, Receiver,
    ReceiverBuilder, SessionEvent, SessionOutcome,
};
use payjoin::{OhttpKeys, OhttpResponse, OutputSubstitution};
use serde::{Deserialize, Serialize};

use crate::{events, gateway_body, Engine, EngineError, HttpReq};

/// Longest accepted session: the library panics on an expiry past u32 unix time.
const MAX_EXPIRY_SECS: u64 = 365 * 86_400;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RecvCreated {
    pub events: Vec<String>,
    pub uri: String,
    /// Unix seconds, read back from the URI.
    pub expires_at: u64,
    /// Hex SHA-256 of the receiver key, as `PjInfo.mailbox_id_hash`.
    pub mailbox_hash: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RecvProcessed {
    pub events_appended: Vec<String>,
    /// "waiting" | "original" | "posted" | "error-posted" | "fallback" |
    /// "fatal" | "transient" | "key-rejected"
    pub outcome: String,
    /// Transient because the response did not come from the gateway: the
    /// relay may be at fault, use another one.
    pub relay_suspect: bool,
    pub error: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RecvResumed {
    /// "polling" | "checking" | "contribute" | "sign" | "posting" | "monitor" |
    /// "error" | "fallback" | "closed" | "expired"
    pub state: String,
    pub fallback_tx_hex: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OrigInput {
    /// "txid:vout"
    pub outpoint: String,
    pub script_hex: String,
    pub value: u64,
    /// "p2wpkh" | "p2tr" | "p2sh-p2wpkh" | "p2sh" | "p2pkh" | "p2wsh" | "other"
    pub script_type: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OrigOutput {
    pub script_hex: String,
    pub value: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OrigParams {
    pub min_fee_rate_sat_vb: f64,
    pub max_additional_fee_sat: Option<u64>,
    pub fee_output_index: Option<usize>,
    pub output_substitution: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OriginalInfo {
    pub original_psbt_b64: String,
    pub fallback_tx_hex: String,
    pub fee_rate_sat_vb: f64,
    pub version: u8,
    pub inputs: Vec<OrigInput>,
    pub outputs: Vec<OrigOutput>,
    pub params: OrigParams,
}

/// The receiver's answers, one per Original input (`owned`, `seen`) or
/// output (`outputs`, true when it pays the receiver), in order.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CheckAnswers {
    pub broadcast_ok: bool,
    pub owned: Vec<bool>,
    pub seen: Vec<bool>,
    pub outputs: Vec<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RecvChecked {
    pub events_appended: Vec<String>,
    /// "wants-outputs" | "replyable-error"
    pub state: String,
    pub error: Option<String>,
}

/// The Original as the library stores it in its `RetrievedOriginalPayload`
/// event: the library has no accessor for it (fields private).
#[derive(Deserialize)]
enum StoredEvent {
    RetrievedOriginalPayload { original: StoredOriginal },
}

#[derive(Deserialize)]
struct StoredOriginal {
    psbt: Psbt,
    params: StoredParams,
}

#[derive(Deserialize)]
struct StoredParams {
    v: u8,
    output_substitution: OutputSubstitution,
    additional_fee_contribution: Option<(Amount, usize)>,
    min_fee_rate: FeeRate,
}

fn stored_original(events: &[String]) -> Option<StoredOriginal> {
    events.iter().find_map(|e| match serde_json::from_str(e) {
        Ok(StoredEvent::RetrievedOriginalPayload { original }) => Some(original),
        Err(_) => None,
    })
}

pub(crate) struct RecvLive {
    /// `None` once the session has expired.
    session: Option<ReceiveSession>,
    /// Set once the Original has been received.
    original: Option<StoredOriginal>,
    /// OHTTP response contexts by req_id. They cannot be persisted: after a
    /// restart a fresh request is made.
    ctxs: HashMap<String, OhttpResponse>,
}

impl RecvLive {
    fn new(session: Option<ReceiveSession>) -> Self {
        RecvLive {
            session,
            original: None,
            ctxs: HashMap::new(),
        }
    }

    fn original(&self) -> Result<&StoredOriginal, EngineError> {
        self.original
            .as_ref()
            .ok_or_else(|| EngineError::Request("no original yet".into()))
    }
}

impl Engine {
    pub fn recv_create(
        &mut self,
        id: &str,
        address: &str,
        directory: &str,
        ohttp_keys_b64: &str,
        expiry_secs: u64,
        amount_sat: Option<u64>,
    ) -> Result<RecvCreated, EngineError> {
        let address = Address::from_str(address)
            .map_err(|e| EngineError::InvalidOptions(format!("address: {e}")))?
            .assume_checked();
        let keys = B64
            .decode(ohttp_keys_b64.trim())
            .map_err(|e| e.to_string())
            .and_then(|b| OhttpKeys::decode(&b).map_err(|e| e.to_string()))
            .map_err(|e| EngineError::InvalidOptions(format!("ohttp keys: {e}")))?;
        if expiry_secs > MAX_EXPIRY_SECS {
            return Err(EngineError::InvalidOptions(format!(
                "expiry_secs {expiry_secs}"
            )));
        }
        let mut builder = ReceiverBuilder::new(address, directory, keys)
            .map_err(|e| EngineError::InvalidOptions(format!("directory: {e}")))?
            .with_expiration(Duration::from_secs(expiry_secs));
        if let Some(sat) = amount_sat {
            builder = builder.with_amount(Amount::from_sat(sat));
        }
        let persister = InMemoryPersister::default();
        let Ok(receiver) = builder.build().save(&persister);
        let uri = receiver.pj_uri().to_string();
        // Read back as a sender would: the same expiry and mailbox hash.
        let pj = self
            .parse_uri(&uri)?
            .pj
            .ok_or(EngineError::UnsupportedVersion)?;
        let unreadable =
            |what: &str| EngineError::Build(format!("{what} not readable from the URI"));
        let created = RecvCreated {
            events: events(&persister)?,
            uri,
            expires_at: pj.expires_at.ok_or_else(|| unreadable("expiry"))?,
            mailbox_hash: pj
                .mailbox_id_hash
                .ok_or_else(|| unreadable("mailbox hash"))?,
        };
        self.recv.insert(
            id.to_string(),
            RecvLive::new(Some(ReceiveSession::Initialized(receiver))),
        );
        Ok(created)
    }

    /// While waiting for the Original: the next long poll.
    pub fn recv_next_request(&mut self, id: &str, relay: &str) -> Result<HttpReq, EngineError> {
        let live = self.recv.get_mut(id).ok_or(EngineError::UnknownSession)?;
        let (req, ctx) = match &live.session {
            Some(ReceiveSession::Initialized(r)) => r.create_poll_request(relay),
            Some(ReceiveSession::Closed(_)) => return Err(EngineError::Closed),
            Some(_) => return Err(EngineError::Request("no request in this state".into())),
            None => return Err(EngineError::Expired),
        }
        .map_err(create_error)?;
        let req_id = random::<[u8; 16]>().to_lower_hex_string();
        live.ctxs.insert(req_id.clone(), ctx);
        Ok(HttpReq {
            req_id,
            url: req.url,
            body_b64: B64.encode(&req.body),
            content_type: req.content_type.to_string(),
        })
    }

    /// `status` 0 means the request failed on the network.
    pub fn recv_process_response(
        &mut self,
        id: &str,
        req_id: &str,
        status: u16,
        body_b64: &str,
    ) -> Result<RecvProcessed, EngineError> {
        let live = self.recv.get_mut(id).ok_or(EngineError::UnknownSession)?;
        let ctx = live
            .ctxs
            .remove(req_id)
            .ok_or(EngineError::UnknownRequest)?;
        // The gateway refuses a key config it no longer has, outside OHTTP
        // (RFC 9458 section 5.3): the keys must be fetched again.
        if status == 400
            && B64
                .decode(body_b64)
                .is_ok_and(|b| String::from_utf8_lossy(&b).contains("http-problem-types#ohttp-key"))
        {
            return Ok(RecvProcessed {
                error: Some("ohttp key rejected".into()),
                ..RecvProcessed::new("key-rejected", Vec::new())
            });
        }
        let body = match gateway_body(status, body_b64) {
            Ok(body) => body,
            Err((error, suspect)) => return Ok(RecvProcessed::transient(error, suspect)),
        };
        let persister = InMemoryPersister::default();
        match &live.session {
            Some(ReceiveSession::Initialized(r)) => {
                match r.clone().process_response(&body, ctx).save(&persister) {
                    Ok(OptionalTransitionOutcome::Progress(next)) => {
                        let appended = events(&persister)?;
                        live.original = stored_original(&appended);
                        live.session = Some(ReceiveSession::UncheckedOriginalPayload(next));
                        Ok(RecvProcessed::new("original", appended))
                    }
                    Ok(OptionalTransitionOutcome::Stasis(_)) => {
                        Ok(RecvProcessed::new("waiting", Vec::new()))
                    }
                    Err(e) if e.is_transient() => {
                        let message = e.to_string();
                        // ponytail: the library's decapsulation check is
                        // crate-private on the receive side, so match its message.
                        let suspect = message.contains("OHTTP Decapsulation");
                        Ok(RecvProcessed::transient(message, suspect))
                    }
                    Err(e) => {
                        live.session = Some(ReceiveSession::Closed(SessionOutcome::Aborted));
                        Ok(RecvProcessed {
                            error: Some(e.to_string()),
                            ..RecvProcessed::new("fatal", events(&persister)?)
                        })
                    }
                }
            }
            Some(ReceiveSession::Closed(_)) => Err(EngineError::Closed),
            Some(_) => Err(EngineError::UnknownRequest),
            None => Err(EngineError::Expired),
        }
    }

    /// What the Original spends and pays, for the receiver's checks.
    pub fn recv_original(&self, id: &str) -> Result<OriginalInfo, EngineError> {
        let live = self.recv.get(id).ok_or(EngineError::UnknownSession)?;
        let o = live.original()?;
        let psbt = &o.psbt;
        let tx = psbt.clone().extract_tx_unchecked_fee_rate();
        let inputs = psbt
            .unsigned_tx
            .input
            .iter()
            .zip(&psbt.inputs)
            .map(orig_input)
            .collect::<Result<_, _>>()?;
        let fee = psbt
            .fee()
            .map_err(|e| EngineError::InvalidPsbt(e.to_string()))?;
        let contribution = o.params.additional_fee_contribution;
        Ok(OriginalInfo {
            original_psbt_b64: psbt.to_string(),
            fallback_tx_hex: serialize_hex(&tx),
            fee_rate_sat_vb: fee.to_sat() as f64 / tx.vsize() as f64,
            version: o.params.v,
            inputs,
            outputs: tx
                .output
                .iter()
                .map(|out| OrigOutput {
                    script_hex: out.script_pubkey.to_hex_string(),
                    value: out.value.to_sat(),
                })
                .collect(),
            params: OrigParams {
                min_fee_rate_sat_vb: o.params.min_fee_rate.to_sat_per_kwu() as f64 / 250.0,
                max_additional_fee_sat: contribution.map(|(a, _)| a.to_sat()),
                fee_output_index: contribution.map(|(_, i)| i),
                output_substitution: o.params.output_substitution == OutputSubstitution::Enabled,
            },
        })
    }

    /// The receiver's checks on the Original, in the library's order:
    /// broadcast suitability, inputs owned, inputs seen, outputs owned. Picks
    /// up after the last check already applied (a session resumed mid-way).
    pub fn recv_check(&mut self, id: &str, a: &CheckAnswers) -> Result<RecvChecked, EngineError> {
        let live = self.recv.get_mut(id).ok_or(EngineError::UnknownSession)?;
        let o = live.original()?;
        let (n_in, n_out) = (o.psbt.inputs.len(), o.psbt.outputs.len());
        if (a.owned.len(), a.seen.len(), a.outputs.len()) != (n_in, n_in, n_out) {
            return Err(EngineError::InvalidOptions(format!(
                "answers for {n_in} inputs and {n_out} outputs expected"
            )));
        }
        let persister = InMemoryPersister::default();
        let mut error = None;
        // A failed step leaves the live session where it was, matching the
        // caller's stored events (nothing appended is returned).
        let mut session = live.session.clone().ok_or(EngineError::Expired)?;
        let state = loop {
            session = match session {
                ReceiveSession::UncheckedOriginalPayload(r) => step(
                    r.apply_broadcast_suitability(Some(FeeRate::BROADCAST_MIN), a.broadcast_ok)
                        .save(&persister),
                    ReceiveSession::MaybeInputsOwned,
                    &mut error,
                )?,
                ReceiveSession::MaybeInputsOwned(r) => {
                    let marked: Vec<_> = r
                        .inputs_owned_checklist()
                        .zip(&a.owned)
                        .map(|(item, &owned)| item.mark(owned))
                        .collect();
                    step(
                        r.apply_inputs_owned_checklist(marked).save(&persister),
                        ReceiveSession::MaybeInputsSeen,
                        &mut error,
                    )?
                }
                ReceiveSession::MaybeInputsSeen(r) => {
                    let marked: Vec<_> = r
                        .inputs_seen_checklist()
                        .zip(&a.seen)
                        .map(|(item, &seen)| item.mark(seen))
                        .collect();
                    step(
                        r.apply_inputs_seen_checklist(marked).save(&persister),
                        ReceiveSession::OutputsUnknown,
                        &mut error,
                    )?
                }
                ReceiveSession::OutputsUnknown(r) => {
                    let marked: Vec<_> = r
                        .outputs_owned_checklist()
                        .zip(&a.outputs)
                        .map(|(item, &mine)| item.mark(mine))
                        .collect();
                    step(
                        r.apply_outputs_owned_checklist(marked).save(&persister),
                        ReceiveSession::WantsOutputs,
                        &mut error,
                    )?
                }
                ReceiveSession::WantsOutputs(_) => break "wants-outputs",
                ReceiveSession::HasReplyableError(_) => break "replyable-error",
                ReceiveSession::Closed(_) => return Err(EngineError::Closed),
                _ => return Err(EngineError::Request("no checks in this state".into())),
            };
        };
        live.session = Some(session);
        Ok(RecvChecked {
            events_appended: events(&persister)?,
            state: state.into(),
            error,
        })
    }

    /// Rebuild the live session from stored events, replacing any live
    /// session with the same id.
    pub fn recv_resume(&mut self, id: &str, events: &[String]) -> Result<RecvResumed, EngineError> {
        self.recv.remove(id);
        let persister = InMemoryPersister::<SessionEvent>::default();
        for e in events {
            let event = serde_json::from_str(e).map_err(|e| EngineError::Replay(e.to_string()))?;
            let _ = persister.save_event(event);
        }
        let (session, state, fallback) = match replay_event_log(&persister) {
            Ok((session, _)) => {
                let (state, fallback) = match &session {
                    ReceiveSession::Initialized(_) => ("polling", None),
                    ReceiveSession::UncheckedOriginalPayload(_)
                    | ReceiveSession::MaybeInputsOwned(_)
                    | ReceiveSession::MaybeInputsSeen(_)
                    | ReceiveSession::OutputsUnknown(_) => ("checking", None),
                    ReceiveSession::WantsOutputs(_)
                    | ReceiveSession::WantsInputs(_)
                    | ReceiveSession::WantsFeeRange(_) => ("contribute", None),
                    ReceiveSession::ProvisionalProposal(_) => ("sign", None),
                    ReceiveSession::PayjoinProposal(_) => ("posting", None),
                    ReceiveSession::Monitor(_) => ("monitor", None),
                    ReceiveSession::HasReplyableError(_) => ("error", None),
                    ReceiveSession::PendingFallback(r) => ("fallback", Some(r.fallback_tx())),
                    ReceiveSession::Closed(_) => ("closed", None),
                };
                let fallback = fallback.map(serialize_hex);
                (Some(session), state, fallback)
            }
            Err(e) if e.is_expired() => {
                (None, "expired", e.expiry_fallback_tx().map(serialize_hex))
            }
            Err(e) => return Err(EngineError::Replay(e.to_string())),
        };
        let mut live = RecvLive::new(session);
        live.original = stored_original(events);
        self.recv.insert(id.to_string(), live);
        Ok(RecvResumed {
            state: state.into(),
            fallback_tx_hex: fallback,
        })
    }
}

impl RecvProcessed {
    fn new(outcome: &str, events_appended: Vec<String>) -> Self {
        RecvProcessed {
            events_appended,
            outcome: outcome.into(),
            relay_suspect: false,
            error: None,
        }
    }

    fn transient(error: String, relay_suspect: bool) -> Self {
        RecvProcessed {
            error: Some(error),
            relay_suspect,
            ..Self::new("transient", Vec::new())
        }
    }
}

/// One checklist transition: the next state, or the replyable-error state
/// with its message in `error`.
fn step<N, E, C>(
    saved: Result<N, PersistedError<E, std::convert::Infallible, Receiver<HasReplyableError>, C>>,
    next: fn(N) -> ReceiveSession,
    error: &mut Option<String>,
) -> Result<ReceiveSession, EngineError>
where
    E: std::error::Error,
    C: std::fmt::Debug,
{
    match saved {
        Ok(n) => Ok(next(n)),
        Err(e) => {
            let message = e.to_string();
            match e.fatal_state() {
                Some(state) => {
                    *error = Some(message);
                    Ok(ReceiveSession::HasReplyableError(state))
                }
                None => Err(EngineError::Request(message)),
            }
        }
    }
}

/// Every sender input carries its utxo (`witness_utxo` or `non_witness_utxo`).
fn orig_input((txin, input): (&TxIn, &Input)) -> Result<OrigInput, EngineError> {
    let outpoint = txin.previous_output;
    let utxo: &TxOut = input
        .witness_utxo
        .as_ref()
        .or_else(|| {
            input
                .non_witness_utxo
                .as_ref()
                .and_then(|tx| tx.output.get(outpoint.vout as usize))
        })
        .ok_or_else(|| EngineError::InvalidPsbt(format!("input {outpoint} has no utxo")))?;
    Ok(OrigInput {
        outpoint: outpoint.to_string(),
        script_hex: utxo.script_pubkey.to_hex_string(),
        value: utxo.value.to_sat(),
        script_type: script_type(&utxo.script_pubkey, input).into(),
    })
}

fn script_type(spk: &Script, input: &Input) -> &'static str {
    if spk.is_p2wpkh() {
        "p2wpkh"
    } else if spk.is_p2tr() {
        "p2tr"
    } else if spk.is_p2wsh() {
        "p2wsh"
    } else if spk.is_p2pkh() {
        "p2pkh"
    } else if spk.is_p2sh() {
        let redeem = input.redeem_script.as_deref().or_else(|| {
            input
                .final_script_sig
                .as_deref()
                .and_then(Script::redeem_script)
        });
        if redeem.is_some_and(Script::is_p2wpkh) {
            "p2sh-p2wpkh"
        } else {
            "p2sh"
        }
    } else {
        "other"
    }
}

fn create_error(e: CreateRequestError) -> EngineError {
    if e.is_expired() {
        EngineError::Expired
    } else {
        EngineError::Request(e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use payjoin::directory::ENCAPSULATED_MESSAGE_BYTES;

    const TEST_ADDR: &str = "tb1q6d3a2w975yny0asuvd9a67ner4nks58ff0q8g4";
    /// An OHTTP key config (key id 1, DHKEM(secp256k1, HKDF-SHA256),
    /// HKDF-SHA256 + ChaCha20Poly1305) whose public key is the secp256k1
    /// generator, i.e. secret key 1. Captured once; no gateway answers it.
    const TEST_KEYS_B64: &str =
        "AQAWBHm+Zn753LusVaBilc6HCwcCm/zbLc4o2VnygVsW+BeYSDradyajxGVdpPv8DhEIqP0XtEimhVQZnEfQj/sQ1LgABAABAAM=";

    fn now_secs() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
    }

    fn created() -> Engine {
        let mut e = Engine::new();
        e.recv_create(
            "s1",
            TEST_ADDR,
            "https://payjo.in",
            TEST_KEYS_B64,
            86_400,
            None,
        )
        .unwrap();
        e
    }

    fn created_events_expiring_in(secs: u64) -> Vec<String> {
        Engine::new()
            .recv_create(
                "x",
                TEST_ADDR,
                "https://payjo.in",
                TEST_KEYS_B64,
                secs,
                None,
            )
            .unwrap()
            .events
    }

    fn created_events() -> Vec<String> {
        created_events_expiring_in(86_400)
    }

    #[test]
    fn create_returns_uri_with_pjos0_and_expiry() {
        let mut e = Engine::new();
        let c = e
            .recv_create(
                "s1",
                TEST_ADDR,
                "https://payjo.in",
                TEST_KEYS_B64,
                86_400,
                Some(120_000),
            )
            .unwrap();
        assert!(c.uri.to_lowercase().contains("pjos=0"));
        assert!(c.uri.contains("amount=0.0012"));
        assert!(c.expires_at > now_secs() + 86_000);
        assert_eq!(c.events.len(), 1);
        assert_eq!(c.mailbox_hash.len(), 64);
    }

    #[test]
    fn bad_keys_are_refused() {
        assert_eq!(
            Engine::new()
                .recv_create("s", TEST_ADDR, "https://payjo.in", "AAAA", 60, None)
                .unwrap_err()
                .kind(),
            "invalid-options"
        );
    }

    #[test]
    fn poll_request_goes_to_the_relay() {
        let mut e = created();
        let r = e.recv_next_request("s1", "https://relay.example").unwrap();
        assert!(r.url.starts_with("https://relay.example/"));
        assert_eq!(
            B64.decode(&r.body_b64).unwrap().len(),
            ENCAPSULATED_MESSAGE_BYTES
        );
    }

    #[test]
    fn status_400_with_ohttp_key_problem_is_key_rejected() {
        let mut e = created();
        let r = e.recv_next_request("s1", "https://relay.example").unwrap();
        let body = B64.encode(
            br#"{"type":"https://iana.org/assignments/http-problem-types#ohttp-key","title":"key identifier unknown"}"#,
        );
        assert_eq!(
            e.recv_process_response("s1", &r.req_id, 400, &body)
                .unwrap()
                .outcome,
            "key-rejected"
        );
    }

    #[test]
    fn other_400_is_transient() {
        let mut e = created();
        let r = e.recv_next_request("s1", "https://relay.example").unwrap();
        assert_eq!(
            e.recv_process_response("s1", &r.req_id, 400, &B64.encode(b"nope"))
                .unwrap()
                .outcome,
            "transient"
        );
    }

    #[test]
    fn wrong_size_200_is_relay_suspect_and_request_is_single_use() {
        let mut e = created();
        let r = e.recv_next_request("s1", "https://relay.example").unwrap();
        let p = e
            .recv_process_response("s1", &r.req_id, 200, &B64.encode(b"short"))
            .unwrap();
        assert_eq!((p.outcome.as_str(), p.relay_suspect), ("transient", true));
        assert_eq!(
            e.recv_process_response("s1", &r.req_id, 200, "")
                .unwrap_err()
                .kind(),
            "unknown-request"
        );
    }

    #[test]
    fn full_size_200_failing_decapsulation_is_relay_suspect() {
        let mut e = created();
        let r = e.recv_next_request("s1", "https://relay.example").unwrap();
        let junk: Vec<u8> = (0..ENCAPSULATED_MESSAGE_BYTES).map(|_| random()).collect();
        let p = e
            .recv_process_response("s1", &r.req_id, 200, &B64.encode(junk))
            .unwrap();
        assert_eq!((p.outcome.as_str(), p.relay_suspect), ("transient", true));
    }

    /// Two inputs, one with only `witness_utxo` (P2WPKH), one with only
    /// `non_witness_utxo` (P2TR); output 0 pays the receiver. Fee 1000 sat.
    fn original_event() -> String {
        use payjoin::bitcoin::hashes::Hash;
        use payjoin::bitcoin::{
            absolute::LockTime, transaction::Version, OutPoint, ScriptBuf, Sequence, Transaction,
            TxIn, TxOut, Txid, Witness,
        };
        let script = |h: &str| ScriptBuf::from_hex(h).unwrap();
        let p2wpkh = |b: &str| script(&format!("0014{}", b.repeat(20)));
        let p2tr = script(&format!("5120{}", "33".repeat(32)));
        let txin = |previous_output| TxIn {
            previous_output,
            script_sig: ScriptBuf::new(),
            sequence: Sequence::MAX,
            witness: Witness::new(),
        };
        let txout = |sat, script_pubkey| TxOut {
            value: Amount::from_sat(sat),
            script_pubkey,
        };
        let tx = |input, output| Transaction {
            version: Version::TWO,
            lock_time: LockTime::ZERO,
            input,
            output,
        };
        let prev = tx(
            vec![txin(OutPoint::new(Txid::from_byte_array([9; 32]), 0))],
            vec![txout(50_000, p2tr)],
        );
        let unsigned = tx(
            vec![
                txin(OutPoint::new(Txid::from_byte_array([7; 32]), 0)),
                txin(OutPoint::new(prev.compute_txid(), 0)),
            ],
            vec![txout(60_000, p2wpkh("aa")), txout(39_000, p2wpkh("bb"))],
        );
        let mut psbt = Psbt::from_unsigned_tx(unsigned).unwrap();
        psbt.inputs[0].witness_utxo = Some(txout(50_000, p2wpkh("cc")));
        psbt.inputs[1].non_witness_utxo = Some(prev);
        serde_json::json!({"RetrievedOriginalPayload": {
            "original": {"psbt": psbt, "params": {
                "v": 2,
                "output_substitution": "Disabled",
                "additional_fee_contribution": null,
                "min_fee_rate": 250,
            }},
            "reply_key": null,
        }})
        .to_string()
    }

    fn original_events() -> Vec<String> {
        let mut events = created_events();
        events.push(original_event());
        events
    }

    fn with_original() -> Engine {
        let mut e = Engine::new();
        assert_eq!(
            e.recv_resume("s1", &original_events()).unwrap().state,
            "checking"
        );
        e
    }

    #[test]
    fn original_reports_script_type_from_either_utxo_field() {
        let e = with_original();
        let o = e.recv_original("s1").unwrap();
        assert_eq!(
            o.inputs
                .iter()
                .map(|i| i.script_type.as_str())
                .collect::<Vec<_>>(),
            ["p2wpkh", "p2tr"]
        );
        assert!(o
            .inputs
            .iter()
            .all(|i| !i.script_hex.is_empty() && i.value > 0));
        assert_eq!(o.outputs.len(), 2);
        assert_eq!(o.version, 2);
        assert!(!o.params.output_substitution);
        assert_eq!(o.params.min_fee_rate_sat_vb, 1.0);
        assert!(o.fee_rate_sat_vb > 1.0);
        assert!(!o.fallback_tx_hex.is_empty());
    }

    #[test]
    fn checks_pass_to_wants_outputs() {
        let mut e = with_original();
        let r = e
            .recv_check(
                "s1",
                &CheckAnswers {
                    broadcast_ok: true,
                    owned: vec![false, false],
                    seen: vec![false, false],
                    outputs: vec![true, false],
                },
            )
            .unwrap();
        assert_eq!(r.state, "wants-outputs");
        // The appended events replay to the same place.
        let mut events = original_events();
        events.extend(r.events_appended);
        assert_eq!(
            Engine::new().recv_resume("s2", &events).unwrap().state,
            "contribute"
        );
    }

    #[test]
    fn owned_input_is_replyable_error() {
        let mut e = with_original();
        let r = e
            .recv_check(
                "s1",
                &CheckAnswers {
                    broadcast_ok: true,
                    owned: vec![true, false],
                    seen: vec![false, false],
                    outputs: vec![true, false],
                },
            )
            .unwrap();
        assert_eq!(r.state, "replyable-error");
        assert!(r.error.is_some());
    }

    #[test]
    fn wrong_answer_length_is_refused() {
        let mut e = with_original();
        assert_eq!(
            e.recv_check(
                "s1",
                &CheckAnswers {
                    broadcast_ok: true,
                    owned: vec![false],
                    seen: vec![false, false],
                    outputs: vec![true, false],
                },
            )
            .unwrap_err()
            .kind(),
            "invalid-options"
        );
    }

    #[test]
    fn resume_after_create_is_polling_and_expired_after_expiry() {
        let c = created_events();
        let mut e = Engine::new();
        assert_eq!(e.recv_resume("s1", &c).unwrap().state, "polling");
        assert_eq!(
            e.recv_resume("s2", &created_events_expiring_in(0))
                .unwrap()
                .state,
            "expired"
        );
        assert_eq!(
            e.recv_next_request("s2", "https://relay.example")
                .unwrap_err()
                .kind(),
            "expired"
        );
    }
}
