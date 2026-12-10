//! USB hardware wallets (desktop only): list, master fingerprint, xpub, PSBT signing and
//! on-device address display, through bhwi (sans-IO device interpreters) and its native
//! HID/serial transport. Each call opens the device, runs one operation and closes it;
//! one operation at a time (a tokio Mutex). bhwi's futures are not Send, so each runs on
//! a blocking thread with its own current-thread runtime, never on the main thread.
//!
//! Errors are stable codes the frontend translates: "not-found", "locked", "busy",
//! "rejected" (cancelled on the device), "unsupported", "transport", "wrong-network",
//! "account-path" (a Ledger cannot infer a wallet policy for the PSBT's account path),
//! and "invalid" (a malformed argument, caught before any device is contacted).
//! A BitBox02 pairs on every opening: its pairing code is emitted as the
//! "hw-pairing-code" event so the user can compare it with the device screen.
//! On Android and iOS every command answers "unsupported".

use serde::Serialize;
use tauri::State;

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Device {
    /// The discovery path, passed back to the other commands
    pub id: String,
    /// Family: coldcard, keepkey, ledger, specter, trezor
    pub kind: String,
    pub model: String,
    pub label: String,
    /// Known to need unlocking before it answers (never guessed: false when unknown)
    pub needs_unlock: bool,
}

#[derive(Default)]
pub struct Hw(tokio::sync::Mutex<()>);

#[cfg(desktop)]
mod imp {
    use super::Device;
    use base64::Engine;
    use bhwi::bitcoin::{address::AddressType, bip32::DerivationPath, psbt::Psbt, Network};
    use bhwi_async::{device::DeviceManager, DisplayAddress, ErrorKind};
    use bhwi_async_transport::{classify_error, DeviceSelector, NativeSource};
    use bhwi_async_transport::PairingCodePrompt;
    use std::str::FromStr;
    use std::sync::{Arc, OnceLock};

    static PAIRING: OnceLock<PairingCodePrompt> = OnceLock::new();

    /// BitBox02 pairing codes go to the webview as the "hw-pairing-code" event.
    pub fn set_pairing_prompt(app: tauri::AppHandle) {
        use tauri::Emitter;
        let _ = PAIRING.set(Arc::new(move |code: &str| {
            let _ = app.emit("hw-pairing-code", code.to_owned());
        }));
    }

    pub type Res<T> = Result<T, &'static str>;

    pub fn network(name: &str) -> Res<Network> {
        match name {
            "mainnet" => Ok(Network::Bitcoin),
            "testnet4" => Ok(Network::Testnet4),
            "signet" => Ok(Network::Signet),
            _ => Err("invalid"),
        }
    }

    /// m/84'/0'/0' style, hardened with ' or h, at most 10 levels
    pub fn path(text: &str) -> Res<DerivationPath> {
        let t = text.trim();
        if !t.starts_with("m/") && t != "m" {
            return Err("invalid");
        }
        let p = DerivationPath::from_str(t).map_err(|_| "invalid")?;
        if p.len() > 10 {
            return Err("invalid");
        }
        Ok(p)
    }

    pub fn psbt(b64: &str) -> Res<Psbt> {
        let bytes = base64::engine::general_purpose::STANDARD.decode(b64.trim()).map_err(|_| "invalid")?;
        Psbt::deserialize(&bytes).map_err(|_| "invalid")
    }

    pub fn script_type(name: &str) -> Res<AddressType> {
        match name {
            "p2pkh" => Ok(AddressType::P2pkh),
            "p2sh-p2wpkh" => Ok(AddressType::P2sh),
            "p2wpkh" => Ok(AddressType::P2wpkh),
            "p2tr" => Ok(AddressType::P2tr),
            _ => Err("invalid"),
        }
    }

    pub fn code(kind: ErrorKind) -> &'static str {
        match kind {
            ErrorKind::UserCancelled | ErrorKind::AuthenticationRefused | ErrorKind::Rejected => "rejected",
            ErrorKind::Locked | ErrorKind::NotReady | ErrorKind::WrongPin | ErrorKind::NotInitialized => "locked",
            ErrorKind::Busy => "busy",
            ErrorKind::WrongNetwork => "wrong-network",
            ErrorKind::Unsupported | ErrorKind::UnsupportedDisplayAddress | ErrorKind::MissingContext => "unsupported",
            ErrorKind::Disconnected => "not-found",
            ErrorKind::InvalidInput => "invalid",
            _ => "transport",
        }
    }

    /// A Ledger policy that cannot be inferred (non-standard account path) has its own code.
    pub fn sign_fail(err: &bhwi_async::signing::SignError) -> &'static str {
        use bhwi_async::signing::{ledger::LedgerSigningError, SignError};
        match err {
            SignError::Ledger(LedgerSigningError::BadArgument(_)) => "account-path",
            other => fail(other),
        }
    }

    fn fail(err: &(dyn std::error::Error + 'static)) -> &'static str {
        code(classify_error(err).kind())
    }

    /// Runs one device future on a blocking thread with its own runtime (bhwi futures are not Send).
    pub async fn run<T, F, Fut>(f: F) -> Res<T>
    where
        T: Send + 'static,
        F: FnOnce() -> Fut + Send + 'static,
        Fut: std::future::Future<Output = Res<T>>,
    {
        tauri::async_runtime::spawn_blocking(move || {
            let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().map_err(|_| "transport")?;
            rt.block_on(f())
        })
        .await
        .map_err(|_| "transport")?
    }

    fn manager(id: Option<&str>, net: Network) -> DeviceManager<NativeSource> {
        let selector = DeviceSelector { network: net, device_path: id.map(str::to_owned), ..DeviceSelector::default() };
        let m = DeviceManager::new(NativeSource::default(), selector);
        match PAIRING.get() {
            Some(prompt) => m.with_pairing_code_prompt(prompt.clone()),
            None => m,
        }
    }

    pub async fn list() -> Res<Vec<Device>> {
        // Listing sends nothing to the devices; a bus that fails alone is tolerated by bhwi.
        let found = manager(None, Network::Bitcoin).list().await.map_err(|e| fail(&e))?;
        Ok(found
            .into_iter()
            .filter(|c| !c.is_emulated)
            .map(|c| Device { id: c.path, kind: c.device_type.as_str().to_owned(), model: c.model, label: c.name, needs_unlock: false })
            .collect())
    }

    /// Opens the device at `id` and runs its unlock handshake for `net`.
    async fn open(id: &str, net: Network) -> Res<bhwi_async::device::Device> {
        let m = manager(Some(id), net);
        let candidate = m.list().await.map_err(|e| fail(&e))?.into_iter().find(|c| c.path == id).ok_or("not-found")?;
        let mut d = m.open(&candidate).await.map_err(|e| fail(&e))?;
        d.device().unlock(net).await.map_err(|e| fail(&e))?;
        Ok(d)
    }

    pub async fn fingerprint(id: String) -> Res<String> {
        let mut d = open(&id, Network::Bitcoin).await?;
        let fp = d.fingerprint().await.map_err(|e| fail(&e))?;
        Ok(fp.to_string().to_lowercase())
    }

    pub async fn xpub(id: String, p: DerivationPath, net: Network) -> Res<String> {
        let mut d = open(&id, net).await?;
        let x = d.device().get_extended_pubkey(p, false).await.map_err(|e| fail(&e))?;
        Ok(x.to_string())
    }

    pub async fn sign(id: String, psbt: Psbt, net: Network) -> Res<String> {
        let mut d = open(&id, net).await?;
        // One sign_tx per wallet policy on a Ledger; a plain sign_tx elsewhere
        let signed = bhwi_async::signing::sign_psbt(&mut d, psbt, net).await.map_err(|e| sign_fail(&e))?;
        if !signed.signed {
            // Nothing of this device's keys in the PSBT (or it declined silently)
            return Err("rejected");
        }
        Ok(base64::engine::general_purpose::STANDARD.encode(signed.psbt.serialize()))
    }

    pub async fn display(id: String, p: DerivationPath, t: AddressType, net: Network) -> Res<String> {
        let mut d = open(&id, net).await?;
        let req = DisplayAddress::ByPath { path: p, display: true, address_format: Some(t) };
        d.device().display_address(req, None).await.map_err(|e| fail(&e))
    }
}

#[cfg(desktop)]
pub use imp::set_pairing_prompt;

#[cfg(desktop)]
mod cmd {
    use super::imp::{self, Res};
    use super::{Device, Hw};

    pub async fn list(hw: &Hw) -> Res<Vec<Device>> {
        let _one = hw.0.try_lock().map_err(|_| "busy")?;
        imp::run(imp::list).await
    }
    pub async fn fingerprint(hw: &Hw, id: String) -> Res<String> {
        let _one = hw.0.try_lock().map_err(|_| "busy")?;
        imp::run(move || imp::fingerprint(id)).await
    }
    pub async fn xpub(hw: &Hw, id: String, path: String, network: String) -> Res<String> {
        let (p, net) = (imp::path(&path)?, imp::network(&network)?);
        let _one = hw.0.try_lock().map_err(|_| "busy")?;
        imp::run(move || imp::xpub(id, p, net)).await
    }
    pub async fn sign(hw: &Hw, id: String, psbt: String, network: String) -> Res<String> {
        let (psbt, net) = (imp::psbt(&psbt)?, imp::network(&network)?);
        let _one = hw.0.try_lock().map_err(|_| "busy")?;
        imp::run(move || imp::sign(id, psbt, net)).await
    }
    pub async fn display(hw: &Hw, id: String, path: String, script_type: String, network: String) -> Res<String> {
        let (p, t, net) = (imp::path(&path)?, imp::script_type(&script_type)?, imp::network(&network)?);
        let _one = hw.0.try_lock().map_err(|_| "busy")?;
        imp::run(move || imp::display(id, p, t, net)).await
    }
}

#[cfg(not(desktop))]
mod cmd {
    use super::{Device, Hw};
    type Res<T> = Result<T, &'static str>;
    pub async fn list(_: &Hw) -> Res<Vec<Device>> { Err("unsupported") }
    pub async fn fingerprint(_: &Hw, _: String) -> Res<String> { Err("unsupported") }
    pub async fn xpub(_: &Hw, _: String, _: String, _: String) -> Res<String> { Err("unsupported") }
    pub async fn sign(_: &Hw, _: String, _: String, _: String) -> Res<String> { Err("unsupported") }
    pub async fn display(_: &Hw, _: String, _: String, _: String, _: String) -> Res<String> { Err("unsupported") }
}

#[tauri::command]
pub async fn hw_list(hw: State<'_, Hw>) -> Result<Vec<Device>, &'static str> {
    cmd::list(&hw).await
}

#[tauri::command]
pub async fn hw_fingerprint(hw: State<'_, Hw>, id: String) -> Result<String, &'static str> {
    cmd::fingerprint(&hw, id).await
}

#[tauri::command]
pub async fn hw_xpub(hw: State<'_, Hw>, id: String, path: String, network: String) -> Result<String, &'static str> {
    cmd::xpub(&hw, id, path, network).await
}

#[tauri::command]
pub async fn hw_sign_psbt(hw: State<'_, Hw>, id: String, psbt_base64: String, network: String) -> Result<String, &'static str> {
    cmd::sign(&hw, id, psbt_base64, network).await
}

/// For later receive-address checks; no UI uses it yet.
#[tauri::command]
pub async fn hw_display_address(
    hw: State<'_, Hw>,
    id: String,
    path: String,
    script_type: String,
    network: String,
) -> Result<String, &'static str> {
    cmd::display(&hw, id, path, script_type, network).await
}

#[cfg(all(test, desktop))]
mod tests {
    use super::imp::*;
    use bhwi_async::ErrorKind;

    #[test]
    fn networks_are_the_three_mempool_ones() {
        assert_eq!(network("mainnet"), Ok(bhwi::bitcoin::Network::Bitcoin));
        assert_eq!(network("testnet4"), Ok(bhwi::bitcoin::Network::Testnet4));
        assert_eq!(network("signet"), Ok(bhwi::bitcoin::Network::Signet));
        assert_eq!(network("testnet"), Err("invalid"));
        assert_eq!(network(""), Err("invalid"));
    }

    #[test]
    fn paths_start_at_m_and_stay_short() {
        assert_eq!(path("m/84'/0'/0'").unwrap().to_string(), "84'/0'/0'");
        assert!(path("m/86h/1h/0h/0/5").is_ok());
        assert_eq!(path("84'/0'/0'").err(), Some("invalid"));
        assert_eq!(path("m/x").err(), Some("invalid"));
        assert_eq!(path("m/1/2/3/4/5/6/7/8/9/10/11").err(), Some("invalid"));
    }

    #[test]
    fn psbt_must_be_base64_of_a_psbt() {
        assert_eq!(psbt("not base64!").err(), Some("invalid"));
        assert_eq!(psbt("aGVsbG8=").err(), Some("invalid"));
        use bhwi::bitcoin::{absolute::LockTime, transaction::Version, Transaction};
        let tx = Transaction { version: Version::TWO, lock_time: LockTime::ZERO, input: vec![], output: vec![] };
        let bytes = bhwi::bitcoin::psbt::Psbt::from_unsigned_tx(tx).unwrap().serialize();
        use base64::Engine;
        assert!(psbt(&base64::engine::general_purpose::STANDARD.encode(bytes)).is_ok());
    }

    #[test]
    fn script_types() {
        assert!(script_type("p2wpkh").is_ok());
        assert!(script_type("p2tr").is_ok());
        assert!(script_type("p2sh-p2wpkh").is_ok());
        assert!(script_type("p2pkh").is_ok());
        assert_eq!(script_type("p2wsh").err(), Some("invalid"));
    }

    #[test]
    fn device_errors_map_to_stable_codes() {
        assert_eq!(code(ErrorKind::UserCancelled), "rejected");
        assert_eq!(code(ErrorKind::Locked), "locked");
        assert_eq!(code(ErrorKind::Busy), "busy");
        assert_eq!(code(ErrorKind::WrongNetwork), "wrong-network");
        assert_eq!(code(ErrorKind::Unsupported), "unsupported");
        assert_eq!(code(ErrorKind::Disconnected), "not-found");
        assert_eq!(code(ErrorKind::Transport), "transport");
        assert_eq!(code(ErrorKind::Other), "transport");
    }

    #[test]
    fn a_ledger_policy_that_cannot_be_inferred_is_an_account_path_error() {
        use bhwi_async::signing::{ledger::LedgerSigningError, SignError};
        assert_eq!(sign_fail(&SignError::Ledger(LedgerSigningError::BadArgument("path".into()))), "account-path");
        let cancelled = bhwi_async::HWIDeviceError::new(bhwi::common::Error::new(ErrorKind::UserCancelled, "no"));
        assert_eq!(sign_fail(&SignError::Device(cancelled)), "rejected");
    }

    #[test]
    fn a_wrapped_device_error_keeps_its_kind() {
        let e = bhwi_async::HWIDeviceError::new(bhwi::common::Error::new(ErrorKind::UserCancelled, "no"));
        assert_eq!(bhwi_async_transport::classify_error(&e).kind(), ErrorKind::UserCancelled);
    }
}
