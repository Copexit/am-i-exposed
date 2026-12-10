//! BIP77 v2 Payjoin receiver over rust-payjoin, beside the sender in the same
//! `Engine` (separate session map). No I/O, same reply style as the sender.

use std::collections::HashMap;
use std::str::FromStr;
use std::time::Duration;

use payjoin::bitcoin::base64::engine::general_purpose::STANDARD as B64;
use payjoin::bitcoin::base64::Engine as _;
use payjoin::bitcoin::consensus::encode::serialize_hex;
use payjoin::bitcoin::hex::DisplayHex;
use payjoin::bitcoin::secp256k1::rand::random;
use payjoin::bitcoin::{Address, Amount};
use payjoin::directory::ENCAPSULATED_MESSAGE_BYTES;
use payjoin::persist::{InMemoryPersister, OptionalTransitionOutcome, SessionPersister};
use payjoin::receive::v2::{
    replay_event_log, CreateRequestError, ReceiveSession, ReceiverBuilder, SessionEvent,
    SessionOutcome,
};
use payjoin::{OhttpKeys, OhttpResponse};
use serde::{Deserialize, Serialize};

use crate::{events, Engine, EngineError, HttpReq};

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

pub(crate) struct RecvLive {
    /// `None` once the session has expired.
    session: Option<ReceiveSession>,
    /// OHTTP response contexts by req_id. They cannot be persisted: after a
    /// restart a fresh request is made.
    ctxs: HashMap<String, OhttpResponse>,
}

impl RecvLive {
    fn new(session: Option<ReceiveSession>) -> Self {
        RecvLive {
            session,
            ctxs: HashMap::new(),
        }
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
        let created = RecvCreated {
            events: events(&persister)?,
            uri,
            expires_at: pj.expires_at.unwrap_or_default(),
            mailbox_hash: pj.mailbox_id_hash.unwrap_or_default(),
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
        let body = B64.decode(body_b64);
        // The gateway refuses a key config it no longer has, outside OHTTP
        // (RFC 9458 section 5.3): the keys must be fetched again.
        if status == 400
            && body
                .as_ref()
                .is_ok_and(|b| String::from_utf8_lossy(b).contains("http-problem-types#ohttp-key"))
        {
            return Ok(RecvProcessed {
                error: Some("ohttp key rejected".into()),
                ..RecvProcessed::new("key-rejected", Vec::new())
            });
        }
        // As for the sender: only a response that passes OHTTP decapsulation
        // can end a session, anything else is transient.
        if status != 200 {
            return Ok(RecvProcessed::transient(
                format!("relay answered HTTP {status}"),
                false,
            ));
        }
        let Ok(body) = body else {
            return Ok(RecvProcessed::transient(
                "malformed response body".into(),
                false,
            ));
        };
        if body.len() != ENCAPSULATED_MESSAGE_BYTES {
            return Ok(RecvProcessed::transient(
                format!("unexpected response size {}", body.len()),
                true,
            ));
        }
        let persister = InMemoryPersister::default();
        match &live.session {
            Some(ReceiveSession::Initialized(r)) => {
                match r.clone().process_response(&body, ctx).save(&persister) {
                    Ok(OptionalTransitionOutcome::Progress(next)) => {
                        live.session = Some(ReceiveSession::UncheckedOriginalPayload(next));
                        Ok(RecvProcessed::new("original", events(&persister)?))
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
        self.recv.insert(id.to_string(), RecvLive::new(session));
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
