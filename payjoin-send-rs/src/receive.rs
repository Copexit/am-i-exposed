//! BIP77 v2 Payjoin receiver over rust-payjoin, beside the sender in the same
//! `Engine` (separate session map). No I/O, same reply style as the sender.

use std::collections::HashMap;
use std::str::FromStr;
use std::time::Duration;

use payjoin::bitcoin::base64::engine::general_purpose::STANDARD as B64;
use payjoin::bitcoin::base64::Engine as _;
use payjoin::bitcoin::consensus::encode::{deserialize_hex, serialize_hex};
use payjoin::bitcoin::hex::DisplayHex;
use payjoin::bitcoin::psbt::{Input, Psbt};
use payjoin::bitcoin::secp256k1::rand::random;
use payjoin::bitcoin::{
    Address, Amount, FeeRate, OutPoint, Script, ScriptBuf, Transaction, TxIn, TxOut, Txid,
};
use payjoin::persist::{
    InMemoryPersister, OptionalTransitionOutcome, PersistedError, SessionPersister,
};
use payjoin::receive::v2::{
    replay_event_log, CreateRequestError, HasFallbackTx, HasReplyableError, ReceiveSession,
    Receiver, ReceiverBuilder, ResolvedBy, SessionEvent, SessionOutcome,
};
use payjoin::receive::InputPair;
use payjoin::{OhttpKeys, OhttpResponse, OutputSubstitution};
use serde::{Deserialize, Serialize};

use crate::{events, gateway_body, Engine, EngineError, HttpReq};

/// Longest accepted session: the library panics on an expiry past u32 unix time.
const MAX_EXPIRY_SECS: u64 = 365 * 86_400;
/// Largest proposal the library can send: message B is 7168 bytes padded,
/// less the ellswift key (64) and the Poly1305 tag (16).
const MAX_PROPOSAL_BYTES: usize = 7168 - 64 - 16;
/// ponytail: room for the receiver's own signature, added after this check
/// (a P2WPKH witness with its PSBT key is about 110 bytes). The signed size is
/// only known later, where a `TooLarge` ends in the fallback.
const OWN_WITNESS_MARGIN: usize = 128;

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

/// One spendable receiver coin.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Candidate {
    /// "txid:vout"
    pub outpoint: String,
    pub value: u64,
    pub script_hex: String,
    /// "p2wpkh" | "p2tr" | "p2sh-p2wpkh"
    pub kind: String,
    /// The P2WPKH redeem script, for "p2sh-p2wpkh" only.
    pub redeem_script_hex: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Contributed {
    pub events_appended: Vec<String>,
    pub to_sign_b64: String,
    /// The contributed coin, "txid:vout".
    pub chosen: String,
    /// Added fee taken from the receiver's output.
    pub receiver_fee_sat: u64,
    /// Added fee taken from the sender's fee output (its contribution).
    pub sender_fee_sat: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Appended {
    pub events_appended: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RecvCancelled {
    pub events_appended: Vec<String>,
    /// The Original to broadcast, once the checks let it be one.
    pub fallback_tx_hex: Option<String>,
}

/// What the library stores in its events and has no accessor for (fields
/// private): the Original, and the receiver's outputs from the checklist.
#[derive(Deserialize)]
#[allow(clippy::large_enum_variant)] // parsed once, never stored
enum StoredEvent {
    RetrievedOriginalPayload { original: StoredOriginal },
    IdentifiedReceiverOutputs(Vec<usize>),
    FinalizedProposal(Psbt),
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
        _ => None,
    })
}

fn stored_payjoin_txid(events: &[String]) -> Option<Txid> {
    events.iter().find_map(|e| match serde_json::from_str(e) {
        Ok(StoredEvent::FinalizedProposal(psbt)) => Some(psbt.unsigned_tx.compute_txid()),
        _ => None,
    })
}

/// The proposal's size as the library sends it: v1 as base64 text, v2 as
/// PSBT bytes in message B.
fn proposal_size(p: &Psbt, v: u8) -> usize {
    if v == 1 {
        p.to_string().len()
    } else {
        p.serialize().len()
    }
}

fn stored_owned_vouts(events: &[String]) -> Option<Vec<usize>> {
    events.iter().find_map(|e| match serde_json::from_str(e) {
        Ok(StoredEvent::IdentifiedReceiverOutputs(vouts)) => Some(vouts),
        _ => None,
    })
}

pub(crate) struct RecvLive {
    /// `None` once the session has expired.
    session: Option<ReceiveSession>,
    /// Set once the Original has been received.
    original: Option<StoredOriginal>,
    /// The Original's outputs paying the receiver, set once checked.
    owned_vouts: Vec<usize>,
    /// The signed proposal's unsigned txid, once finalized: still a
    /// "payjoin" after a cancel (the library keeps only the fallback).
    payjoin_txid: Option<Txid>,
    /// OHTTP response contexts by req_id. They cannot be persisted: after a
    /// restart a fresh request is made.
    ctxs: HashMap<String, OhttpResponse>,
}

impl RecvLive {
    fn new(session: Option<ReceiveSession>) -> Self {
        RecvLive {
            session,
            original: None,
            owned_vouts: Vec::new(),
            payjoin_txid: None,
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

    /// The next request: the long poll while waiting for the Original, the
    /// signed proposal, or the error reply. A proposal too large to send
    /// (known only once signed) is `no-payjoin` "too-large": cancel and
    /// broadcast the Original, as for the same error from `recv_contribute`.
    pub fn recv_next_request(&mut self, id: &str, relay: &str) -> Result<HttpReq, EngineError> {
        let live = self.recv.get_mut(id).ok_or(EngineError::UnknownSession)?;
        let (req, ctx) = match &live.session {
            Some(ReceiveSession::Initialized(r)) => r.create_poll_request(relay),
            Some(ReceiveSession::PayjoinProposal(r)) => r.create_post_request(relay),
            Some(ReceiveSession::HasReplyableError(r)) => r.create_error_request(relay),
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
        let (session, outcome, error) = match live.session.clone() {
            Some(ReceiveSession::Initialized(r)) => {
                match r.process_response(&body, ctx).save(&persister) {
                    Ok(OptionalTransitionOutcome::Progress(next)) => (
                        ReceiveSession::UncheckedOriginalPayload(next),
                        "original",
                        None,
                    ),
                    Ok(OptionalTransitionOutcome::Stasis(r)) => {
                        (ReceiveSession::Initialized(r), "waiting", None)
                    }
                    Err(e) if e.is_transient() => return Ok(RecvProcessed::transient_from(&e)),
                    Err(e) => (
                        ReceiveSession::Closed(SessionOutcome::Aborted),
                        "fatal",
                        Some(e.to_string()),
                    ),
                }
            }
            Some(ReceiveSession::PayjoinProposal(r)) => {
                match r.process_response(&body, ctx).save(&persister) {
                    Ok(next) => (ReceiveSession::Monitor(next), "posted", None),
                    Err(e) if e.is_transient() => return Ok(RecvProcessed::transient_from(&e)),
                    Err(e) => {
                        let message = e.to_string();
                        // A fatal post always carries the fallback state.
                        let pending = e
                            .fatal_state()
                            .ok_or_else(|| EngineError::Request(message.clone()))?;
                        (
                            ReceiveSession::PendingFallback(pending),
                            "fallback",
                            Some(message),
                        )
                    }
                }
            }
            Some(ReceiveSession::HasReplyableError(r)) => {
                match r.process_error_response(&body, ctx).save(&persister) {
                    Ok(Some(pending)) => (
                        ReceiveSession::PendingFallback(pending),
                        "error-posted",
                        None,
                    ),
                    Ok(None) => (
                        ReceiveSession::Closed(SessionOutcome::Aborted),
                        "error-posted",
                        None,
                    ),
                    Err(e) if e.is_transient() => return Ok(RecvProcessed::transient_from(&e)),
                    Err(e) => {
                        let message = Some(e.to_string());
                        match e.fatal_state() {
                            Some(pending) => (
                                ReceiveSession::PendingFallback(pending),
                                "fallback",
                                message,
                            ),
                            None => (
                                ReceiveSession::Closed(SessionOutcome::Aborted),
                                "fatal",
                                message,
                            ),
                        }
                    }
                }
            }
            Some(ReceiveSession::Closed(_)) => return Err(EngineError::Closed),
            Some(_) => return Err(EngineError::UnknownRequest),
            None => return Err(EngineError::Expired),
        };
        let appended = events(&persister)?;
        if outcome == "original" {
            live.original = stored_original(&appended);
        }
        live.session = Some(session);
        Ok(RecvProcessed {
            error,
            ..RecvProcessed::new(outcome, appended)
        })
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
        let appended = events(&persister)?;
        if let Some(vouts) = stored_owned_vouts(&appended) {
            live.owned_vouts = vouts;
        }
        Ok(RecvChecked {
            events_appended: appended,
            state: state.into(),
            error,
        })
    }

    /// Add one receiver coin (the UIH2-safe candidate, else the first) and
    /// apply the fees, the receiver paying at most `max_fee_rate_sat_vb` for
    /// it. The live session moves only on success.
    pub fn recv_contribute(
        &mut self,
        id: &str,
        candidates: &[Candidate],
        max_fee_rate_sat_vb: f64,
    ) -> Result<Contributed, EngineError> {
        if !(1.0..=50.0).contains(&max_fee_rate_sat_vb) {
            return Err(EngineError::InvalidOptions(format!(
                "max_fee_rate_sat_vb {max_fee_rate_sat_vb}"
            )));
        }
        let max_fee_rate = FeeRate::from_sat_per_kwu((max_fee_rate_sat_vb * 250.0).round() as u64);
        let pairs = candidates
            .iter()
            .map(input_pair)
            .collect::<Result<Vec<_>, _>>()?;
        let live = self.recv.get_mut(id).ok_or(EngineError::UnknownSession)?;
        let (orig, v) = {
            let o = live.original()?;
            (o.psbt.clone(), o.params.v)
        };
        let owned_scripts: Vec<ScriptBuf> = live
            .owned_vouts
            .iter()
            .filter_map(|&i| orig.unsigned_tx.output.get(i))
            .map(|out| out.script_pubkey.clone())
            .collect();
        let no_payjoin = |why: &str| EngineError::NoPayjoin(why.into());
        let persister = InMemoryPersister::default();
        let mut session = live.session.clone().ok_or(EngineError::Expired)?;
        let proposal = loop {
            session = match session {
                ReceiveSession::WantsOutputs(r) => {
                    let Ok(next) = r.commit_outputs().save(&persister);
                    ReceiveSession::WantsInputs(next)
                }
                ReceiveSession::WantsInputs(r) => {
                    let coin = r
                        .try_preserving_privacy(pairs.clone())
                        .map_err(|_| no_payjoin("no-coin"))?;
                    let r = r
                        .contribute_inputs([coin])
                        .map_err(|e| EngineError::InvalidOptions(e.to_string()))?;
                    let Ok(next) = r.commit_inputs().save(&persister);
                    ReceiveSession::WantsFeeRange(next)
                }
                ReceiveSession::WantsFeeRange(r) => {
                    // Its only error is a fee above the ceiling.
                    match r.apply_fee_range(None, Some(max_fee_rate)).save(&persister) {
                        Ok(next) => break next,
                        Err(e) if e.is_transient() => return Err(no_payjoin("fee-limit")),
                        Err(e) => return Err(EngineError::Request(e.to_string())),
                    }
                }
                ReceiveSession::Closed(_) => return Err(EngineError::Closed),
                _ => return Err(EngineError::Request("no contribution in this state".into())),
            };
        };
        let to_sign = proposal.psbt_to_sign();
        if proposal_size(&to_sign, v) + OWN_WITNESS_MARGIN > MAX_PROPOSAL_BYTES {
            return Err(no_payjoin("too-large"));
        }
        let chosen = to_sign
            .unsigned_tx
            .input
            .iter()
            .map(|txin| txin.previous_output)
            .find(|op| {
                !orig
                    .unsigned_tx
                    .input
                    .iter()
                    .any(|t| t.previous_output == *op)
            })
            .ok_or_else(|| EngineError::Build("no receiver input".into()))?;
        let fee = |p: &Psbt| p.fee().map_err(|e| EngineError::InvalidPsbt(e.to_string()));
        let added_fee = fee(&to_sign)?.to_sat().saturating_sub(fee(&orig)?.to_sat());
        // The receiver's share, from the receiver's side: its coin less what
        // its outputs gained. Counted by script on both sides, so a sender
        // output sharing a receiver script can only overstate it.
        // Every contributed kind carries its witness_utxo.
        let coin = to_sign
            .unsigned_tx
            .input
            .iter()
            .zip(&to_sign.inputs)
            .find(|(txin, _)| txin.previous_output == chosen)
            .and_then(|(_, input)| input.witness_utxo.as_ref())
            .ok_or_else(|| EngineError::Build("receiver input has no utxo".into()))?
            .value
            .to_sat();
        let to_receiver = |outs: &[TxOut]| -> u64 {
            outs.iter()
                .filter(|o| owned_scripts.contains(&o.script_pubkey))
                .map(|o| o.value.to_sat())
                .sum()
        };
        let gained = to_receiver(&to_sign.unsigned_tx.output)
            .saturating_sub(to_receiver(&orig.unsigned_tx.output));
        let receiver_fee_sat = coin.saturating_sub(gained).min(added_fee);
        live.session = Some(ReceiveSession::ProvisionalProposal(proposal));
        Ok(Contributed {
            events_appended: events(&persister)?,
            to_sign_b64: to_sign.to_string(),
            chosen: chosen.to_string(),
            receiver_fee_sat,
            sender_fee_sat: added_fee - receiver_fee_sat,
        })
    }

    /// The proposal for the receiver's wallet to sign: sender inputs bare.
    pub fn recv_to_sign(&self, id: &str) -> Result<String, EngineError> {
        match &self
            .recv
            .get(id)
            .ok_or(EngineError::UnknownSession)?
            .session
        {
            Some(ReceiveSession::ProvisionalProposal(r)) => Ok(r.psbt_to_sign().to_string()),
            Some(ReceiveSession::Closed(_)) => Err(EngineError::Closed),
            Some(_) => Err(EngineError::Request("nothing to sign in this state".into())),
            None => Err(EngineError::Expired),
        }
    }

    /// Hand in the receiver's signed copy: its own input finalized, every
    /// sender input bare. Refused (session unchanged) on an own input not
    /// finalized, a changed ntxid, any signature material on a sender input,
    /// or a signed proposal too large to send (`no-payjoin` "too-large":
    /// cancel and broadcast the Original).
    pub fn recv_finalize(&mut self, id: &str, signed_b64: &str) -> Result<Appended, EngineError> {
        let signed = Psbt::from_str(signed_b64.trim())
            .map_err(|e| EngineError::InvalidPsbt(e.to_string()))?;
        let live = self.recv.get_mut(id).ok_or(EngineError::UnknownSession)?;
        let r = match &live.session {
            Some(ReceiveSession::ProvisionalProposal(r)) => r.clone(),
            Some(ReceiveSession::Closed(_)) => return Err(EngineError::Closed),
            Some(_) => return Err(EngineError::Request("nothing to sign in this state".into())),
            None => return Err(EngineError::Expired),
        };
        let o = live.original()?;
        let unfinalized = signed
            .unsigned_tx
            .input
            .iter()
            .zip(&signed.inputs)
            .filter(|(txin, _)| {
                !o.psbt
                    .unsigned_tx
                    .input
                    .iter()
                    .any(|t| t.previous_output == txin.previous_output)
            })
            .any(|(_, i)| i.final_script_witness.is_none() && i.final_script_sig.is_none());
        if unfinalized {
            return Err(EngineError::InvalidPsbt("own input not finalized".into()));
        }
        let v = o.params.v;
        let persister = InMemoryPersister::default();
        let next = r
            .finalize_signed_proposal(&signed)
            .save(&persister)
            .map_err(|e| EngineError::InvalidPsbt(e.to_string()))?;
        if proposal_size(next.psbt(), v) > MAX_PROPOSAL_BYTES {
            return Err(EngineError::NoPayjoin("too-large".into()));
        }
        live.payjoin_txid = Some(next.psbt().unsigned_tx.compute_txid());
        live.session = Some(ReceiveSession::PayjoinProposal(next));
        Ok(Appended {
            events_appended: events(&persister)?,
        })
    }

    /// Stop the session: the Original to broadcast once the broadcast check
    /// passed, else closed. Again in the fallback state: its Original, nothing
    /// appended.
    pub fn recv_cancel(&mut self, id: &str) -> Result<RecvCancelled, EngineError> {
        fn pending<S: HasFallbackTx>(
            r: Receiver<S>,
            p: &InMemoryPersister<SessionEvent>,
        ) -> ReceiveSession {
            let Ok(next) = r.cancel().save(p);
            ReceiveSession::PendingFallback(next)
        }
        let live = self.recv.get_mut(id).ok_or(EngineError::UnknownSession)?;
        let p = InMemoryPersister::default();
        let aborted = ReceiveSession::Closed(SessionOutcome::Aborted);
        let session = match live.session.clone().ok_or(EngineError::Expired)? {
            ReceiveSession::Initialized(r) => {
                let Ok(()) = r.cancel().save(&p);
                aborted
            }
            ReceiveSession::UncheckedOriginalPayload(r) => {
                let Ok(()) = r.cancel().save(&p);
                aborted
            }
            ReceiveSession::MaybeInputsOwned(r) => pending(r, &p),
            ReceiveSession::MaybeInputsSeen(r) => pending(r, &p),
            ReceiveSession::OutputsUnknown(r) => pending(r, &p),
            ReceiveSession::WantsOutputs(r) => pending(r, &p),
            ReceiveSession::WantsInputs(r) => pending(r, &p),
            ReceiveSession::WantsFeeRange(r) => pending(r, &p),
            ReceiveSession::ProvisionalProposal(r) => pending(r, &p),
            ReceiveSession::PayjoinProposal(r) => pending(r, &p),
            ReceiveSession::Monitor(r) => pending(r, &p),
            ReceiveSession::HasReplyableError(r) => {
                let Ok(next) = r.cancel().save(&p);
                next.map_or(aborted, ReceiveSession::PendingFallback)
            }
            s @ ReceiveSession::PendingFallback(_) => s,
            ReceiveSession::Closed(_) => return Err(EngineError::Closed),
        };
        let fallback_tx_hex = match &session {
            ReceiveSession::PendingFallback(r) => Some(serialize_hex(r.fallback_tx())),
            _ => None,
        };
        live.session = Some(session);
        Ok(RecvCancelled {
            events_appended: events(&p)?,
            fallback_tx_hex,
        })
    }

    /// "payjoin" | "fallback" | "unrecognized" for a transaction spending a
    /// sender input; `None` when it spends none, or in a state without the
    /// Original's checks passed.
    pub fn recv_classify(&self, id: &str, tx_hex: &str) -> Result<Option<String>, EngineError> {
        let live = self.recv.get(id).ok_or(EngineError::UnknownSession)?;
        let tx = parse_tx(tx_hex)?;
        let class = match live.session.as_ref().ok_or(EngineError::Expired)? {
            // The library does not classify here (it keeps only the
            // fallback): the Payjoin is recognized by its stored txid.
            ReceiveSession::PendingFallback(r) => {
                let fallback = r.fallback_tx();
                let spends_sender = tx.input.iter().any(|i| {
                    fallback
                        .input
                        .iter()
                        .any(|f| f.previous_output == i.previous_output)
                });
                spends_sender.then(|| {
                    let txid = unsigned_txid(&tx);
                    if txid == unsigned_txid(fallback) {
                        "fallback"
                    } else if Some(txid) == live.payjoin_txid {
                        "payjoin"
                    } else {
                        "unrecognized"
                    }
                })
            }
            session => session.classify_tx(&tx).map(|r| match r.resolved_by() {
                ResolvedBy::Payjoin => "payjoin",
                ResolvedBy::Fallback => "fallback",
                _ => "unrecognized",
            }),
        };
        Ok(class.map(String::from))
    }

    /// Close the session on the transaction that settled it (classified
    /// again by the library). In the fallback state it closes on any tx
    /// spending a sender input, recorded by the library as aborted.
    pub fn recv_close(&mut self, id: &str, tx_hex: &str) -> Result<Appended, EngineError> {
        let tx = parse_tx(tx_hex)?;
        let classified = self.recv_classify(id, tx_hex)?.is_some();
        let live = self.recv.get_mut(id).ok_or(EngineError::UnknownSession)?;
        let p = InMemoryPersister::default();
        match live.session.clone().ok_or(EngineError::Expired)? {
            ReceiveSession::Closed(_) => return Err(EngineError::Closed),
            ReceiveSession::PendingFallback(_) if !classified => return Err(no_sender_input()),
            ReceiveSession::PendingFallback(r) => {
                let Ok(()) = r.close().save(&p);
            }
            session => {
                let resolution = session.classify_tx(&tx).ok_or_else(no_sender_input)?;
                session
                    .close(resolution)
                    .save(&p)
                    .map_err(|e| EngineError::Request(e.to_string()))?;
            }
        }
        let Ok(mut saved) = p.load();
        let outcome = saved
            .find_map(|e| match e {
                SessionEvent::Closed(o) => Some(o),
                _ => None,
            })
            .unwrap_or(SessionOutcome::Aborted);
        live.session = Some(ReceiveSession::Closed(outcome));
        Ok(Appended {
            events_appended: events(&p)?,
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
        live.owned_vouts = stored_owned_vouts(events).unwrap_or_default();
        live.payjoin_txid = stored_payjoin_txid(events);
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

    fn transient_from(e: &impl std::fmt::Display) -> Self {
        let message = e.to_string();
        // ponytail: the library's decapsulation check is crate-private on
        // the receive side, so match its message.
        let suspect = message.contains("OHTTP Decapsulation");
        Self::transient(message, suspect)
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

fn input_pair(c: &Candidate) -> Result<InputPair, EngineError> {
    let bad = |e: String| EngineError::InvalidOptions(format!("candidate {}: {e}", c.outpoint));
    let outpoint = OutPoint::from_str(&c.outpoint).map_err(|e| bad(e.to_string()))?;
    let script = |hex: &str| ScriptBuf::from_hex(hex).map_err(|e| bad(e.to_string()));
    let txout = TxOut {
        value: Amount::from_sat(c.value),
        script_pubkey: script(&c.script_hex)?,
    };
    match (c.kind.as_str(), c.redeem_script_hex.as_deref()) {
        ("p2wpkh", None) => InputPair::new_p2wpkh(txout, outpoint),
        ("p2tr", None) => InputPair::new_p2tr_keyspend(txout, outpoint),
        ("p2sh-p2wpkh", Some(hex)) => {
            let redeem = script(hex)?;
            if !redeem.is_p2wpkh()
                || txout.script_pubkey != ScriptBuf::new_p2sh(&redeem.script_hash())
            {
                return Err(bad("redeem script does not match".into()));
            }
            let psbtin = Input {
                witness_utxo: Some(txout),
                redeem_script: Some(redeem),
                ..Input::default()
            };
            let txin = TxIn {
                previous_output: outpoint,
                ..TxIn::default()
            };
            InputPair::new(txin, psbtin, None)
        }
        (kind, _) => return Err(bad(format!("kind {kind}"))),
    }
    .map_err(|e| bad(e.to_string()))
}

fn create_error(e: CreateRequestError) -> EngineError {
    let message = e.to_string();
    if e.is_expired() {
        EngineError::Expired
    } else if message.contains("too large") || message.contains("failed to write whole buffer") {
        // Only the signed proposal can outgrow message B (v2: HPKE "too
        // large") or the padded request (v1: the BHTTP write runs out of
        // buffer). ponytail: matched by message, the errors are crate-private.
        EngineError::NoPayjoin("too-large".into())
    } else {
        EngineError::Request(message)
    }
}

fn no_sender_input() -> EngineError {
    EngineError::Request("transaction spends no sender input".into())
}

fn parse_tx(hex: &str) -> Result<Transaction, EngineError> {
    deserialize_hex(hex.trim()).map_err(|e| EngineError::InvalidOptions(format!("tx: {e}")))
}

/// The txid without script_sigs, as the library compares them.
fn unsigned_txid(tx: &Transaction) -> Txid {
    let mut tx = tx.clone();
    for txin in &mut tx.input {
        txin.script_sig = ScriptBuf::new();
    }
    tx.compute_txid()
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

    /// Two signed inputs, one with only `witness_utxo` (P2WPKH), one with only
    /// `non_witness_utxo` (P2TR); output 0 pays the receiver, output 1 is the
    /// sender's change. Fee 1000 sat. `extra_outputs` more 1000-sat outputs
    /// come out of the change; `prev_padding` outputs pad the P2TR parent.
    fn original_psbt_with(extra_outputs: usize, prev_padding: usize) -> Psbt {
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
        let mut prev_outputs = vec![txout(50_000, p2tr)];
        prev_outputs.extend((0..prev_padding).map(|_| txout(1_000, p2wpkh("dd"))));
        let prev = tx(
            vec![txin(OutPoint::new(Txid::from_byte_array([9; 32]), 0))],
            prev_outputs,
        );
        let change = 39_000 - 1_000 * extra_outputs as u64;
        let mut outputs = vec![txout(60_000, p2wpkh("aa")), txout(change, p2wpkh("bb"))];
        outputs.extend((0..extra_outputs).map(|_| txout(1_000, p2wpkh("ee"))));
        let unsigned = tx(
            vec![
                txin(OutPoint::new(Txid::from_byte_array([7; 32]), 0)),
                txin(OutPoint::new(prev.compute_txid(), 0)),
            ],
            outputs,
        );
        let mut psbt = Psbt::from_unsigned_tx(unsigned).unwrap();
        psbt.inputs[0].witness_utxo = Some(txout(50_000, p2wpkh("cc")));
        psbt.inputs[0].final_script_witness =
            Some(Witness::from_slice(&[vec![1u8; 72], vec![2u8; 33]]));
        psbt.inputs[1].non_witness_utxo = Some(prev);
        psbt.inputs[1].final_script_witness = Some(Witness::from_slice(&[vec![3u8; 64]]));
        psbt
    }

    fn original_psbt() -> Psbt {
        original_psbt_with(0, 0)
    }

    fn minfeerate(sat_vb: f64) -> FeeRate {
        FeeRate::from_sat_per_kwu((sat_vb * 250.0) as u64)
    }

    /// The sender pays up to `sat` of added fee out of its change (output 1).
    fn contribution(sat: u64) -> Option<(Amount, usize)> {
        Some((Amount::from_sat(sat), 1))
    }

    fn no_contribution() -> Option<(Amount, usize)> {
        None
    }

    fn event_for(psbt: &Psbt, min_fee_rate: FeeRate, fee: Option<(Amount, usize)>) -> String {
        serde_json::json!({"RetrievedOriginalPayload": {
            "original": {"psbt": psbt, "params": {
                "v": 2,
                "output_substitution": "Disabled",
                "additional_fee_contribution": fee,
                "min_fee_rate": min_fee_rate,
            }},
            "reply_key": null,
        }})
        .to_string()
    }

    fn original_event() -> String {
        event_for(&original_psbt(), minfeerate(1.0), no_contribution())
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
        let mut events = original_events();
        events.extend(r.events_appended);
        assert_eq!(
            Engine::new().recv_resume("s2", &events).unwrap().state,
            "error"
        );
    }

    #[test]
    fn input_without_utxo_is_invalid_psbt() {
        let mut psbt = original_psbt();
        psbt.inputs[0].witness_utxo = None;
        let mut events = created_events();
        events.push(event_for(&psbt, minfeerate(1.0), no_contribution()));
        let mut e = Engine::new();
        e.recv_resume("s1", &events).unwrap();
        assert_eq!(e.recv_original("s1").unwrap_err().kind(), "invalid-psbt");
    }

    #[test]
    fn p2sh_p2wpkh_detected_from_final_script_sig() {
        let spk = ScriptBuf::from_hex(&format!("a914{}87", "11".repeat(20))).unwrap();
        let input = Input {
            final_script_sig: Some(
                ScriptBuf::from_hex(&format!("160014{}", "22".repeat(20))).unwrap(),
            ),
            ..Input::default()
        };
        assert_eq!(script_type(&spk, &input), "p2sh-p2wpkh");
        assert_eq!(script_type(&spk, &Input::default()), "p2sh");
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

    /// A session at WantsOutputs: checks passed, output 0 is the receiver's.
    fn checked_from(psbt: &Psbt, min_fee_rate: FeeRate, fee: Option<(Amount, usize)>) -> Engine {
        let mut events = created_events();
        events.push(event_for(psbt, min_fee_rate, fee));
        let mut e = Engine::new();
        e.recv_resume("s1", &events).unwrap();
        let (n_in, n_out) = (psbt.inputs.len(), psbt.outputs.len());
        let mut outputs = vec![false; n_out];
        outputs[0] = true;
        let r = e
            .recv_check(
                "s1",
                &CheckAnswers {
                    broadcast_ok: true,
                    owned: vec![false; n_in],
                    seen: vec![false; n_in],
                    outputs,
                },
            )
            .unwrap();
        assert_eq!(r.state, "wants-outputs");
        e
    }

    fn checked_with(min_fee_rate: FeeRate, fee: Option<(Amount, usize)>) -> Engine {
        checked_from(&original_psbt(), min_fee_rate, fee)
    }

    fn checked() -> Engine {
        checked_with(minfeerate(1.0), no_contribution())
    }

    /// A P2WPKH coin (68 vB to spend), its txid made from its value.
    fn p2wpkh_candidate(value: u64) -> Candidate {
        Candidate {
            outpoint: format!("{value:064x}:1"),
            value,
            script_hex: format!("0014{}", "ab".repeat(20)),
            kind: "p2wpkh".into(),
            redeem_script_hex: None,
        }
    }

    fn sender_indexes(p: &Psbt) -> impl Iterator<Item = usize> + '_ {
        let orig = original_psbt();
        (0..p.inputs.len()).filter(move |&i| {
            orig.unsigned_tx
                .input
                .iter()
                .any(|t| t.previous_output == p.unsigned_tx.input[i].previous_output)
        })
    }

    #[test]
    fn own_sender_covering_full_fee_at_20_succeeds() {
        let mut e = checked_with(minfeerate(20.0), contribution(1_360));
        let c = e
            .recv_contribute("s1", &[p2wpkh_candidate(300_000)], 50.0)
            .unwrap();
        assert_eq!((c.receiver_fee_sat, c.sender_fee_sat), (0, 1_360));
        assert_eq!(c.chosen, p2wpkh_candidate(300_000).outpoint);
    }

    #[test]
    fn contributed_events_replay_to_sign() {
        let mut e = with_original();
        let checked = e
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
        let c = e
            .recv_contribute("s1", &[p2wpkh_candidate(300_000)], 50.0)
            .unwrap();
        let mut events = original_events();
        events.extend(checked.events_appended);
        events.extend(c.events_appended);
        let mut r = Engine::new();
        assert_eq!(r.recv_resume("s2", &events).unwrap().state, "sign");
        assert_eq!(r.recv_to_sign("s2").unwrap(), c.to_sign_b64);
    }

    #[test]
    fn receiver_pays_the_rest_at_the_minimum_rate() {
        let c = checked()
            .recv_contribute("s1", &[p2wpkh_candidate(300_000)], 50.0)
            .unwrap();
        assert_eq!((c.receiver_fee_sat, c.sender_fee_sat), (68, 0));
    }

    #[test]
    fn minfeerate_60_without_coverage_is_fee_limit() {
        let mut e = checked_with(minfeerate(60.0), no_contribution());
        let err = e
            .recv_contribute("s1", &[p2wpkh_candidate(300_000)], 50.0)
            .unwrap_err();
        assert_eq!(
            (err.kind(), err.message().as_str()),
            ("no-payjoin", "fee-limit")
        );
        // The session stays where it was: a retry is possible.
        assert_eq!(e.recv_to_sign("s1").unwrap_err().kind(), "request");
    }

    #[test]
    fn empty_candidates_is_no_coin() {
        assert_eq!(
            checked()
                .recv_contribute("s1", &[], 50.0)
                .unwrap_err()
                .message(),
            "no-coin"
        );
    }

    #[test]
    fn fee_ceiling_outside_1_to_50_is_refused() {
        for bad in [0.5, 50.5, f64::NAN] {
            assert_eq!(
                checked()
                    .recv_contribute("s1", &[p2wpkh_candidate(300_000)], bad)
                    .unwrap_err()
                    .kind(),
                "invalid-options"
            );
        }
    }

    #[test]
    fn uih2_safe_candidate_preferred_else_first() {
        // Two outputs (60_000, 39_000), inputs 50_000 each: only a coin above
        // 39_000 keeps the smallest input above the smallest output.
        let coins = [p2wpkh_candidate(10_000), p2wpkh_candidate(300_000)];
        let c = checked().recv_contribute("s1", &coins, 50.0).unwrap();
        assert_eq!(c.chosen, coins[1].outpoint);
        let mut e = checked_from(
            &original_psbt_with(1, 0),
            minfeerate(1.0),
            no_contribution(),
        );
        let c = e.recv_contribute("s1", &coins, 50.0).unwrap();
        assert_eq!(c.chosen, coins[0].outpoint);
    }

    #[test]
    fn nested_p2wpkh_candidate_builds() {
        let redeem = ScriptBuf::from_hex(&format!("0014{}", "cd".repeat(20))).unwrap();
        let coin = Candidate {
            outpoint: format!("{}:0", "12".repeat(32)),
            value: 300_000,
            script_hex: ScriptBuf::new_p2sh(&redeem.script_hash()).to_hex_string(),
            kind: "p2sh-p2wpkh".into(),
            redeem_script_hex: Some(redeem.to_hex_string()),
        };
        let mut e = checked();
        let c = e
            .recv_contribute("s1", std::slice::from_ref(&coin), 50.0)
            .unwrap();
        // NESTED_P2WPKH_MAX: 91 vB at 1 sat/vB.
        assert_eq!(c.receiver_fee_sat, 91);
        let p = Psbt::from_str(&c.to_sign_b64).unwrap();
        let i = p
            .unsigned_tx
            .input
            .iter()
            .position(|t| t.previous_output.to_string() == coin.outpoint)
            .unwrap();
        assert_eq!(p.inputs[i].redeem_script.as_ref(), Some(&redeem));
        // A redeem script for another address is refused.
        let wrong = Candidate {
            redeem_script_hex: Some(format!("0014{}", "ef".repeat(20))),
            ..coin
        };
        assert_eq!(
            checked()
                .recv_contribute("s1", &[wrong], 50.0)
                .unwrap_err()
                .kind(),
            "invalid-options"
        );
    }

    #[test]
    fn to_sign_has_bare_sender_inputs() {
        let mut e = checked();
        e.recv_contribute("s1", &[p2wpkh_candidate(300_000)], 50.0)
            .unwrap();
        let p = Psbt::from_str(&e.recv_to_sign("s1").unwrap()).unwrap();
        assert_eq!(sender_indexes(&p).count(), 2);
        assert!(
            sender_indexes(&p).all(|i| p.inputs[i].final_script_witness.is_none()
                && (p.inputs[i].witness_utxo.is_some() || p.inputs[i].non_witness_utxo.is_some()))
        );
    }

    #[test]
    fn oversized_proposal_is_too_large() {
        // A P2TR parent with ~250 more outputs pushes the unsigned proposal
        // past message B.
        let mut e = checked_from(
            &original_psbt_with(0, 250),
            minfeerate(1.0),
            no_contribution(),
        );
        let err = e
            .recv_contribute("s1", &[p2wpkh_candidate(300_000)], 50.0)
            .unwrap_err();
        assert_eq!(
            (err.kind(), err.message().as_str()),
            ("no-payjoin", "too-large")
        );
    }

    #[test]
    fn partial_sender_contribution_brings_receiver_under_the_ceiling() {
        // 68 vB at 60 sat/vB = 4,080: the sender pays 1,360, the receiver
        // 2,720, under 68 x 50 = 3,400.
        let mut e = checked_with(minfeerate(60.0), contribution(1_360));
        let c = e
            .recv_contribute("s1", &[p2wpkh_candidate(300_000)], 50.0)
            .unwrap();
        assert_eq!((c.receiver_fee_sat, c.sender_fee_sat), (2_720, 1_360));
    }

    #[test]
    fn fee_output_with_a_receiver_script_is_not_attributed_to_the_sender() {
        // A hostile sender pays the receiver twice (10,000 and 51,000 to the
        // same script) and names the larger output as its fee output. Both are
        // the receiver's, so the library ignores the contribution and the
        // receiver pays the whole 68; matched by script, the 51,000 would
        // show as a 31,000+ "sender" fee and hide the receiver's share.
        let mut psbt = original_psbt_with(1, 0);
        psbt.unsigned_tx.output[0].value = Amount::from_sat(10_000);
        psbt.unsigned_tx.output[2] = TxOut {
            value: Amount::from_sat(51_000),
            script_pubkey: psbt.unsigned_tx.output[0].script_pubkey.clone(),
        };
        let mut events = created_events();
        events.push(event_for(
            &psbt,
            minfeerate(1.0),
            Some((Amount::from_sat(1_360), 2)),
        ));
        let mut e = Engine::new();
        e.recv_resume("s1", &events).unwrap();
        let checked = e
            .recv_check(
                "s1",
                &CheckAnswers {
                    broadcast_ok: true,
                    owned: vec![false, false],
                    seen: vec![false, false],
                    outputs: vec![true, false, true],
                },
            )
            .unwrap();
        let coin = [p2wpkh_candidate(10_000)];
        let c = e.recv_contribute("s1", &coin, 50.0).unwrap();
        assert_eq!((c.receiver_fee_sat, c.sender_fee_sat), (68, 0));
        // The same after a resume: the receiver outputs come from the events.
        events.extend(checked.events_appended);
        let mut r = Engine::new();
        r.recv_resume("s1", &events).unwrap();
        let c = r.recv_contribute("s1", &coin, 50.0).unwrap();
        assert_eq!((c.receiver_fee_sat, c.sender_fee_sat), (68, 0));
    }

    /// Checks and contribution applied: (engine, all events so far).
    fn contributed_from(original: String) -> (Engine, Vec<String>) {
        let mut events = created_events();
        events.push(original);
        let mut e = Engine::new();
        e.recv_resume("s1", &events).unwrap();
        let checked = e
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
        let c = e
            .recv_contribute("s1", &[p2wpkh_candidate(300_000)], 50.0)
            .unwrap();
        events.extend(checked.events_appended);
        events.extend(c.events_appended);
        (e, events)
    }

    fn contributed() -> Engine {
        contributed_from(original_event()).0
    }

    /// The receiver's input in a proposal (the one not in the Original).
    fn own_index(p: &Psbt) -> usize {
        (0..p.inputs.len())
            .find(|i| !sender_indexes(p).any(|s| s == *i))
            .unwrap()
    }

    /// The proposal with the receiver's own input finalized.
    fn signed_own(e: &Engine) -> Psbt {
        use payjoin::bitcoin::Witness;
        let mut p = Psbt::from_str(&e.recv_to_sign("s1").unwrap()).unwrap();
        let i = own_index(&p);
        p.inputs[i].final_script_witness =
            Some(Witness::from_slice(&[vec![4u8; 72], vec![5u8; 33]]));
        p
    }

    fn put_placeholder_finals_on_sender_inputs(p: &mut Psbt) {
        use payjoin::bitcoin::Witness;
        let senders: Vec<usize> = sender_indexes(p).collect();
        for i in senders {
            p.inputs[i].final_script_witness = Some(Witness::from_slice(&[vec![6u8; 64]]));
        }
    }

    fn tamper_output(p: &Psbt) -> Psbt {
        let mut p = p.clone();
        p.unsigned_tx.output[0].value =
            Amount::from_sat(p.unsigned_tx.output[0].value.to_sat() - 1);
        p
    }

    #[test]
    fn finalize_refuses_signed_sender_input() {
        let mut e = contributed();
        let mut p = signed_own(&e);
        put_placeholder_finals_on_sender_inputs(&mut p);
        assert!(e.recv_finalize("s1", &p.to_string()).is_err());
        // Partial and taproot signatures too.
        let mut p = signed_own(&e);
        let s = sender_indexes(&p).next().unwrap();
        p.inputs[s].tap_key_sig =
            Some(payjoin::bitcoin::taproot::Signature::from_slice(&[7u8; 64]).unwrap());
        assert_eq!(
            e.recv_finalize("s1", &p.to_string()).unwrap_err().kind(),
            "invalid-psbt"
        );
        // Still signable after a refusal.
        assert!(e.recv_to_sign("s1").is_ok());
    }

    #[test]
    fn finalize_accepts_stripped_copy_and_refuses_changed_ntxid() {
        let mut e = contributed();
        assert!(e
            .recv_finalize("s1", &tamper_output(&signed_own(&e)).to_string())
            .is_err());
        assert_eq!(
            e.recv_finalize("s1", &signed_own(&e).to_string())
                .unwrap()
                .events_appended
                .len(),
            1
        );
    }

    #[test]
    fn cancel_after_checks_returns_fallback_and_before_original_closes() {
        let mut e = contributed();
        let c = e.recv_cancel("s1").unwrap();
        assert_eq!(c.fallback_tx_hex.as_deref(), Some(fallback_hex().as_str()));
        assert_eq!(c.events_appended.len(), 1);
        // Again: the same Original, nothing appended.
        let again = e.recv_cancel("s1").unwrap();
        assert_eq!(
            (again.events_appended.len(), again.fallback_tx_hex),
            (0, c.fallback_tx_hex)
        );
        let mut e = created();
        let c = e.recv_cancel("s1").unwrap();
        assert!(c.fallback_tx_hex.is_none());
        assert_eq!(e.recv_cancel("s1").unwrap_err().kind(), "closed");
        let mut events = created_events();
        events.extend(c.events_appended);
        assert_eq!(
            Engine::new().recv_resume("s2", &events).unwrap().state,
            "closed"
        );
    }

    #[test]
    fn cancelled_replyable_error_has_the_fallback() {
        let mut e = with_owned_input_error();
        assert!(e.recv_cancel("s1").unwrap().fallback_tx_hex.is_some());
    }

    fn fallback_hex() -> String {
        serialize_hex(&original_psbt().extract_tx_unchecked_fee_rate())
    }

    fn unrelated_hex() -> String {
        use payjoin::bitcoin::hashes::Hash;
        let mut tx = original_psbt().extract_tx_unchecked_fee_rate();
        for (n, txin) in tx.input.iter_mut().enumerate() {
            txin.previous_output = OutPoint::new(Txid::from_byte_array([0x42; 32]), n as u32);
        }
        serialize_hex(&tx)
    }

    /// The proposal posted (Monitor): (engine, the Payjoin as broadcast).
    fn posted() -> (Engine, String) {
        let (mut e, mut events) = contributed_from(original_event());
        let signed = signed_own(&e);
        events.extend(
            e.recv_finalize("s1", &signed.to_string())
                .unwrap()
                .events_appended,
        );
        // The post's success, as the library records it.
        events.push(serde_json::to_string(&SessionEvent::PostedPayjoinProposal()).unwrap());
        let mut e = Engine::new();
        assert_eq!(e.recv_resume("s1", &events).unwrap().state, "monitor");
        // The sender's signatures are witnesses: the txid stays.
        let senders: Vec<usize> = sender_indexes(&signed).collect();
        let mut tx = signed.extract_tx_unchecked_fee_rate();
        for i in senders {
            tx.input[i].witness = payjoin::bitcoin::Witness::from_slice(&[vec![8u8; 64]]);
        }
        (e, serialize_hex(&tx))
    }

    #[test]
    fn classify_and_close() {
        let (mut e, payjoin_tx_hex) = posted();
        assert_eq!(
            e.recv_classify("s1", &payjoin_tx_hex).unwrap().as_deref(),
            Some("payjoin")
        );
        assert_eq!(
            e.recv_classify("s1", &fallback_hex()).unwrap().as_deref(),
            Some("fallback")
        );
        // A double spend of one sender input.
        let mut other = original_psbt().extract_tx_unchecked_fee_rate();
        other.output[0].value = Amount::from_sat(1_000);
        assert_eq!(
            e.recv_classify("s1", &serialize_hex(&other))
                .unwrap()
                .as_deref(),
            Some("unrecognized")
        );
        assert_eq!(e.recv_classify("s1", &unrelated_hex()).unwrap(), None);
        assert!(e.recv_close("s1", &unrelated_hex()).is_err());
        let closed = e.recv_close("s1", &payjoin_tx_hex).unwrap();
        assert_eq!(closed.events_appended.len(), 1);
        assert!(closed.events_appended[0].contains("PayjoinProposalSent"));
        assert_eq!(
            e.recv_close("s1", &payjoin_tx_hex).unwrap_err().kind(),
            "closed"
        );
    }

    #[test]
    fn classify_and_close_in_the_fallback_state() {
        let mut e = contributed();
        e.recv_cancel("s1").unwrap();
        assert_eq!(
            e.recv_classify("s1", &fallback_hex()).unwrap().as_deref(),
            Some("fallback")
        );
        assert_eq!(e.recv_classify("s1", &unrelated_hex()).unwrap(), None);
        assert_eq!(
            e.recv_close("s1", &fallback_hex())
                .unwrap()
                .events_appended
                .len(),
            1
        );
    }

    fn with_owned_input_error() -> Engine {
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
        e
    }

    #[test]
    fn replyable_error_gets_an_error_request() {
        let mut e = with_owned_input_error();
        let r = e.recv_next_request("s1", "https://relay.example").unwrap();
        assert_eq!(r.content_type, "message/ohttp-req");
        // A response from no gateway is transient, blaming the relay.
        let junk: Vec<u8> = (0..ENCAPSULATED_MESSAGE_BYTES).map(|_| random()).collect();
        let p = e
            .recv_process_response("s1", &r.req_id, 200, &B64.encode(junk))
            .unwrap();
        assert_eq!((p.outcome.as_str(), p.relay_suspect), ("transient", true));
    }

    #[test]
    fn finalized_proposal_gets_a_post_request() {
        let mut e = contributed();
        e.recv_finalize("s1", &signed_own(&e).to_string()).unwrap();
        let r = e.recv_next_request("s1", "https://relay.example").unwrap();
        assert_eq!(
            B64.decode(&r.body_b64).unwrap().len(),
            ENCAPSULATED_MESSAGE_BYTES
        );
        let junk: Vec<u8> = (0..ENCAPSULATED_MESSAGE_BYTES).map(|_| random()).collect();
        let p = e
            .recv_process_response("s1", &r.req_id, 200, &B64.encode(junk))
            .unwrap();
        assert_eq!((p.outcome.as_str(), p.relay_suspect), ("transient", true));
    }

    /// The Original from a v2 sender (with a reply key: HPKE message B).
    fn original_event_v2() -> String {
        let mut event: serde_json::Value = serde_json::from_str(&original_event()).unwrap();
        event["RetrievedOriginalPayload"]["reply_key"] =
            serde_json::to_value(payjoin::HpkeKeyPair::gen_keypair().public_key()).unwrap();
        event.to_string()
    }

    #[test]
    fn signed_proposal_too_large_to_send_ends_in_the_fallback() {
        use payjoin::bitcoin::hashes::Hash;
        use payjoin::bitcoin::{absolute::LockTime, transaction::Version, Sequence, Witness};
        for original in [original_event(), original_event_v2()] {
            let (mut e, _) = contributed_from(original);
            // The signer adds its coin's whole parent tx: about 250 outputs.
            let mut signed = signed_own(&e);
            let i = own_index(&signed);
            let parent = Transaction {
                version: Version::TWO,
                lock_time: LockTime::ZERO,
                input: vec![TxIn {
                    previous_output: OutPoint::new(Txid::from_byte_array([3; 32]), 0),
                    script_sig: ScriptBuf::new(),
                    sequence: Sequence::MAX,
                    witness: Witness::new(),
                }],
                output: (0..250)
                    .map(|_| TxOut {
                        value: Amount::from_sat(300_000),
                        script_pubkey: ScriptBuf::from_hex(&format!("0014{}", "ab".repeat(20)))
                            .unwrap(),
                    })
                    .collect(),
            };
            signed.inputs[i].non_witness_utxo = Some(parent);
            let err = e.recv_finalize("s1", &signed.to_string()).unwrap_err();
            assert_eq!(
                (err.kind(), err.message().as_str()),
                ("no-payjoin", "too-large")
            );
            // Refused before the session moved.
            assert!(e.recv_to_sign("s1").is_ok());
            assert_eq!(
                e.recv_cancel("s1").unwrap().fallback_tx_hex,
                Some(fallback_hex())
            );
        }
    }

    #[test]
    fn sender_fee_output_after_a_same_script_output_is_found_by_value() {
        // Two sender outputs to one script, 1,000 before 38,000, fee index
        // at the second. 68 vB at 40 sat/vB = 2,720: the sender pays 1,360
        // from the 38,000, the receiver the other 1,360. Matched by script,
        // the 1,000 would make it a 37,000 "sender" fee and the receiver 0.
        let mut psbt = original_psbt_with(1, 0);
        let sender_script = psbt.unsigned_tx.output[1].script_pubkey.clone();
        psbt.unsigned_tx.output[1].value = Amount::from_sat(1_000);
        psbt.unsigned_tx.output[2] = TxOut {
            value: Amount::from_sat(38_000),
            script_pubkey: sender_script,
        };
        let mut e = checked_from(&psbt, minfeerate(40.0), Some((Amount::from_sat(1_360), 2)));
        let c = e
            .recv_contribute("s1", &[p2wpkh_candidate(300_000)], 50.0)
            .unwrap();
        assert_eq!((c.receiver_fee_sat, c.sender_fee_sat), (1_360, 1_360));
    }

    #[test]
    fn payjoin_is_still_recognized_after_a_cancel() {
        // Resumed (txid from the events) and live (from recv_finalize).
        let (mut e, payjoin_tx_hex) = posted();
        e.recv_cancel("s1").unwrap();
        assert_eq!(
            e.recv_classify("s1", &payjoin_tx_hex).unwrap().as_deref(),
            Some("payjoin")
        );
        let mut e = contributed();
        let signed = signed_own(&e);
        e.recv_finalize("s1", &signed.to_string()).unwrap();
        e.recv_cancel("s1").unwrap();
        let payjoin_tx_hex = serialize_hex(&signed.extract_tx_unchecked_fee_rate());
        assert_eq!(
            e.recv_classify("s1", &payjoin_tx_hex).unwrap().as_deref(),
            Some("payjoin")
        );
        // A tx spending no sender input does not close it.
        assert!(e.recv_close("s1", &unrelated_hex()).is_err());
        assert!(e.recv_close("s1", &payjoin_tx_hex).is_ok());
    }

    #[test]
    fn finalize_refuses_an_unfinalized_own_input() {
        let mut e = contributed();
        let bare = e.recv_to_sign("s1").unwrap();
        assert_eq!(
            e.recv_finalize("s1", &bare).unwrap_err().kind(),
            "invalid-psbt"
        );
        assert!(e.recv_to_sign("s1").is_ok());
    }
}
