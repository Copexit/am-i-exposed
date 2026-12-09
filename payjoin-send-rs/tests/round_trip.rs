//! Full BIP77 v2 round trip against a local payjoin-mailroom pair:
//! sender posts the Original, polls in stasis, the receiver answers, the
//! sender gets a checked proposal. Adapted from rust-payjoin's
//! `payjoin/tests/integration.rs` (`do_v2_to_v2`), with the BIP78 test
//! vectors in place of bitcoind wallets.
//!
//! Run (directory on :3501, relay on :3502, see payjoin-mailroom README):
//!   PJ_DIRECTORY=http://localhost:3501 PJ_RELAY=http://localhost:3502 \
//!     cargo test --test round_trip -- --ignored --nocapture

use std::io::Read;
use std::str::FromStr;

use payjoin::bitcoin::psbt::Psbt;
use payjoin::bitcoin::{Address, FeeRate, Network};
use payjoin::persist::{InMemoryPersister, OptionalTransitionOutcome};
use payjoin::receive::v2::ReceiverBuilder;
use payjoin::receive::InputPair;
use payjoin::send::v2::SenderBuilder;
use payjoin::{OhttpKeys, PjParam, Request, Uri};

// BIP78 test vectors, as in payjoin-test-utils.
const ORIGINAL_PSBT: &str = "cHNidP8BAHMCAAAAAY8nutGgJdyYGXWiBEb45Hoe9lWGbkxh/6bNiOJdCDuDAAAAAAD+////AtyVuAUAAAAAF6kUHehJ8GnSdBUOOv6ujXLrWmsJRDCHgIQeAAAAAAAXqRR3QJbbz0hnQ8IvQ0fptGn+votneofTAAAAAAEBIKgb1wUAAAAAF6kU3k4ekGHKWRNbA1rV5tR5kEVDVNCHAQcXFgAUx4pFclNVgo1WWAdN1SYNX8tphTABCGsCRzBEAiB8Q+A6dep+Rz92vhy26lT0AjZn4PRLi8Bf9qoB/CMk0wIgP/Rj2PWZ3gEjUkTlhDRNAQ0gXwTO7t9n+V14pZ6oljUBIQMVmsAaoNWHVMS02LfTSe0e388LNitPa1UQZyOihY+FFgABABYAFEb2Giu6c4KO5YW0pfw3lGp9jMUUAAA=";
const RECEIVER_INPUT_CONTRIBUTION: &str = "cHNidP8BAJwCAAAAAo8nutGgJdyYGXWiBEb45Hoe9lWGbkxh/6bNiOJdCDuDAAAAAAD+////jye60aAl3JgZdaIERvjkeh72VYZuTGH/ps2I4l0IO4MBAAAAAP7///8CJpW4BQAAAAAXqRQd6EnwadJ0FQ46/q6NcutaawlEMIcACT0AAAAAABepFHdAltvPSGdDwi9DR+m0af6+i2d6h9MAAAAAAAEBIICEHgAAAAAAF6kUyPLL+cphRyyI5GTUazV0hF2R2NWHAQcXFgAUX4BmVeWSTJIEwtUb5TlPS/ntohABCGsCRzBEAiBnu3tA3yWlT0WBClsXXS9j69Bt+waCs9JcjWtNjtv7VgIge2VYAaBeLPDB6HGFlpqOENXMldsJezF9Gs5amvDQRDQBIQJl1jz1tBt8hNx2owTm+4Du4isx0pmdKNMNIjjaMHFfrQAAAA==";

fn post(req: Request) -> Vec<u8> {
    let res = ureq::post(&req.url)
        .set("Content-Type", req.content_type)
        .send_bytes(&req.body)
        .expect("relay request");
    let mut body = Vec::new();
    res.into_reader().read_to_end(&mut body).expect("read body");
    body
}

#[test]
#[ignore = "needs a local payjoin-mailroom directory and relay"]
fn v2_send_round_trip() {
    let directory = std::env::var("PJ_DIRECTORY").unwrap_or("http://localhost:3501".into());
    let relay = std::env::var("PJ_RELAY").unwrap_or("http://localhost:3502".into());

    let mut keys = Vec::new();
    ureq::get(&format!("{directory}/.well-known/ohttp-gateway"))
        .call()
        .expect("fetch ohttp keys")
        .into_reader()
        .read_to_end(&mut keys)
        .unwrap();
    let ohttp_keys = OhttpKeys::decode(&keys).expect("decode ohttp keys");

    let original = Psbt::from_str(ORIGINAL_PSBT).unwrap();
    // Output 1 pays the receiver; output 0 is the sender's change.
    let payee = original.unsigned_tx.output[1].script_pubkey.clone();
    let address = Address::from_script(&payee, Network::Bitcoin).unwrap();

    // Receiver: open a session and poll once (nothing there yet).
    let recv_p = InMemoryPersister::default();
    let session = ReceiverBuilder::new(address, directory.as_str(), ohttp_keys)
        .unwrap()
        .build()
        .save(&recv_p)
        .unwrap();
    let (req, ctx) = session.create_poll_request(relay.as_str()).unwrap();
    let session = match session.process_response(&post(req), ctx).save(&recv_p).unwrap() {
        OptionalTransitionOutcome::Stasis(s) => s,
        OptionalTransitionOutcome::Progress(_) => panic!("receiver: no Original expected yet"),
    };

    // Sender: parse the URI, post the Original.
    let uri = session.pj_uri().to_string();
    println!("pj uri: {uri}");
    let pj_uri = Uri::from_str(&uri).unwrap().assume_checked().check_pj_supported().unwrap();
    let PjParam::V2(pj_param) = pj_uri.extras().pj_param() else { panic!("not v2") };
    let send_p = InMemoryPersister::default();
    let sender = SenderBuilder::from_parts(original, pj_param, pj_uri.address(), pj_uri.amount())
        .build_recommended(FeeRate::BROADCAST_MIN)
        .unwrap()
        .save(&send_p)
        .unwrap();
    let (req, ctx) = sender.create_v2_post_request(relay.as_str()).unwrap();
    println!("sender: POST Original ({} bytes)", req.body.len());
    let sender = sender.process_response(&post(req), ctx).save(&send_p).unwrap();

    // Sender: poll before the receiver answers -> stasis.
    let (req, ctx) = sender.create_poll_request(relay.as_str()).unwrap();
    let sender = match sender.process_response(&post(req), ctx).save(&send_p).unwrap() {
        OptionalTransitionOutcome::Stasis(s) => s,
        OptionalTransitionOutcome::Progress(_) => panic!("sender: no proposal expected yet"),
    };
    println!("sender: poll -> stasis");

    // Receiver: fetch the Original, contribute one input, post the proposal.
    let (req, ctx) = session.create_poll_request(relay.as_str()).unwrap();
    let unchecked = match session.process_response(&post(req), ctx).save(&recv_p).unwrap() {
        OptionalTransitionOutcome::Progress(p) => p,
        OptionalTransitionOutcome::Stasis(_) => panic!("receiver: Original expected"),
    };
    let contribution = Psbt::from_str(RECEIVER_INPUT_CONTRIBUTION).unwrap();
    let recv_txin = contribution.unsigned_tx.input[1].clone();
    let recv_input = contribution.inputs[1].clone();
    let input = InputPair::new(recv_txin.clone(), recv_input.clone(), None).unwrap();
    let proposal = unchecked
        .check_broadcast_suitability(None, |_| Ok(true))
        .save(&recv_p)
        .unwrap()
        .check_inputs_not_owned(&mut |_| Ok(false))
        .save(&recv_p)
        .unwrap()
        .check_no_inputs_seen_before(&mut |_| Ok(false))
        .save(&recv_p)
        .unwrap()
        .identify_receiver_outputs(&mut |s| Ok(*s == payee))
        .save(&recv_p)
        .unwrap()
        .commit_outputs()
        .save(&recv_p)
        .unwrap()
        .contribute_inputs([input])
        .unwrap()
        .commit_inputs()
        .save(&recv_p)
        .unwrap()
        .apply_fee_range(Some(FeeRate::BROADCAST_MIN), Some(FeeRate::from_sat_per_vb_u32(2)))
        .save(&recv_p)
        .unwrap()
        // "Sign": copy the vector's final scripts onto the receiver input. The
        // sender checks finalization, not signatures.
        .finalize_proposal(|psbt| {
            let mut psbt = psbt.clone();
            let i = psbt
                .unsigned_tx
                .input
                .iter()
                .position(|t| t.previous_output == recv_txin.previous_output)
                .expect("receiver input present");
            psbt.inputs[i].final_script_sig = recv_input.final_script_sig.clone();
            psbt.inputs[i].final_script_witness = recv_input.final_script_witness.clone();
            Ok(psbt)
        })
        .save(&recv_p)
        .unwrap();
    let (req, ctx) = proposal.create_post_request(relay.as_str()).unwrap();
    proposal.process_response(&post(req), ctx).save(&recv_p).unwrap();
    println!("receiver: POST proposal");

    // Sender: poll -> checked proposal.
    let (req, ctx) = sender.create_poll_request(relay.as_str()).unwrap();
    let psbt = match sender.process_response(&post(req), ctx).save(&send_p).unwrap() {
        OptionalTransitionOutcome::Progress(psbt) => psbt,
        OptionalTransitionOutcome::Stasis(_) => panic!("sender: proposal expected"),
    };
    println!(
        "sender: proposal -> {} inputs, {} outputs",
        psbt.unsigned_tx.input.len(),
        psbt.unsigned_tx.output.len()
    );
    assert_eq!(psbt.unsigned_tx.input.len(), 2);
}
