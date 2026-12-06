//! Boltzmann Link Probability Matrix in Rust (roadmap 6.3): boltzmann-rs with
//! the DFS spread over all cores, instead of the WASM worker pool the website
//! uses. The frontend (src/lib/analysis/boltzmann-native.ts) maps the result to
//! the worker's message shape, so everything downstream is shared.

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use boltzmann_rs::analyze::{analyze_with, Control};
use boltzmann_rs::types::BoltzmannResult;
use tauri::ipc::Channel;

/// The job allowed to run. Starting a job or cancelling it changes this, and
/// any other job's DFS stops at its next step: one job at a time, as with the
/// worker pool, where a new compute terminates the previous one.
static CURRENT_JOB: AtomicU64 = AtomicU64::new(0);

/// Which engine, as the worker's message types (compute, compute-jm, compute-wabisabi).
#[derive(serde::Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", rename_all_fields = "camelCase")]
pub enum Mode {
    Exact { max_cj_intrafees_ratio: f64 },
    Joinmarket { denomination: i64, max_cj_intrafees_ratio: f64 },
    Wabisabi,
}

/// Runs on a blocking thread (the DFS uses the rayon pool from there).
/// `timeout_ms` is the same overall deadline the worker gets; a timed-out run
/// returns its partial result with `timed_out`. A cancelled or replaced job
/// returns an error. `on_progress` gets the overall fraction, at most every 100 ms.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn boltzmann_compute(
    job: u64,
    inputs: Vec<i64>,
    outputs: Vec<i64>,
    fee: i64,
    mode: Mode,
    timeout_ms: u32,
    on_progress: Channel<f64>,
) -> Result<BoltzmannResult, String> {
    CURRENT_JOB.store(job, Ordering::SeqCst);
    tauri::async_runtime::spawn_blocking(move || {
        let cancelled = || CURRENT_JOB.load(Ordering::Relaxed) != job;
        let last = Mutex::new(Instant::now());
        let progress = |f: f64| {
            let mut last = last.lock().unwrap();
            if last.elapsed() >= Duration::from_millis(100) {
                *last = Instant::now();
                let _ = on_progress.send(f);
            }
        };
        let result = match mode {
            Mode::Exact { max_cj_intrafees_ratio } => Some(analyze_with(
                &inputs,
                &outputs,
                fee,
                max_cj_intrafees_ratio,
                timeout_ms,
                &Control { cancelled: &cancelled, progress: &progress },
            )),
            Mode::Joinmarket { denomination, max_cj_intrafees_ratio } => boltzmann_rs::joinmarket::try_analyze_joinmarket(
                &inputs,
                &outputs,
                fee,
                denomination,
                max_cj_intrafees_ratio,
                timeout_ms,
            ),
            Mode::Wabisabi => Some(boltzmann_rs::wabisabi::analyze_wabisabi(&inputs, &outputs, fee, timeout_ms)),
        };
        if cancelled() {
            return Err("cancelled".to_string());
        }
        result.ok_or_else(|| "Transaction too complex for the Boltzmann engine".to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Stops `job` if it is still the one running.
#[tauri::command]
pub fn boltzmann_cancel(job: u64) {
    let _ = CURRENT_JOB.compare_exchange(job, 0, Ordering::SeqCst, Ordering::SeqCst);
}
