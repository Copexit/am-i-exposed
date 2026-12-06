//! Parallel DFS (the `parallel` feature, used by the native apps) must give
//! exactly the sequential result. The reference is `test_chunked_analyze`: the
//! sequential chunked DFS the WASM worker runs (prepare_boltzmann, dfs_step,
//! dfs_finalize), so this is also the native == WASM parity check.
//!   cargo test --features parallel --test parallel
#![cfg(feature = "parallel")]

use boltzmann_rs::analyze::analyze;
use boltzmann_rs::test_chunked_analyze;

/// (label, inputs, outputs, fee, max_cj_intrafees_ratio, expected nb_cmbn)
type Vector = (String, Vec<i64>, Vec<i64>, i64, f64, u64);

fn vectors() -> Vec<Vector> {
    let perfect = |n: usize| (vec![5i64; n], vec![5i64; n]);
    let mut v: Vec<Vector> = vec![
        ("DarkWallet 2x4".into(), vec![10_000_000, 1_380_000], vec![100_000, 9_850_000, 100_000, 1_270_000], 60_000, 0.0, 3),
        ("testCaseA".into(), vec![10, 10], vec![8, 2, 3, 7], 0, 0.0, 3),
        ("testCaseB".into(), vec![10, 10], vec![8, 2, 2, 8], 0, 0.0, 5),
        ("testCaseD".into(), vec![10, 10, 2], vec![8, 2, 2, 8, 2], 0, 0.0, 28),
        (
            "CoinJoin 4p no intrafees".into(),
            vec![260_994_463, 98_615_817, 84_911_243, 20_112_774, 79_168_410],
            vec![14_868_890, 84_077_613, 84_077_613, 15_369_204, 177_252_160, 84_077_613, 84_077_613],
            2001,
            0.0,
            1,
        ),
        (
            "CoinJoin 4p with intrafees".into(),
            vec![260_994_463, 98_615_817, 84_911_243, 20_112_774, 79_168_410],
            vec![14_868_890, 84_077_613, 84_077_613, 15_369_204, 177_252_160, 84_077_613, 84_077_613],
            2001,
            0.005,
            95,
        ),
        (
            "015d9cf0 9in 4out".into(),
            vec![203486, 5_000_000, 11126, 9829, 9_572_867, 13796, 150000, 82835, 5_000_000],
            vec![791116, 907419, 9_136_520, 9_136_520],
            72364,
            0.005,
            438,
        ),
        ("Stonewall 19a79be3".into(), vec![205_000, 100_000, 46_834], vec![104_000, 104_000, 98_200, 40_034], 5_600, 0.0, 4),
        // Above 16 txos (the parallel path; smaller runs on one thread)
        (
            "mirror 9x9".into(),
            (1..=9).map(|k| k * 1000).collect(),
            (1..=9).map(|k| k * 1000).collect(),
            0,
            0.0,
            366_767,
        ),
        (
            "CoinJoin 8in 9out with intrafees".into(),
            vec![101_000, 101_500, 102_000, 100_800, 101_200, 100_600, 40_000, 25_000],
            vec![100_000, 100_000, 100_000, 100_000, 100_000, 100_000, 1_000, 1_500, 63_000],
            7_600,
            0.005,
            1_695_336,
        ),
    ];
    for (n, nb) in [(2, 3), (3, 16), (4, 131), (5, 1_496), (6, 22_482), (7, 426_833)] {
        let (ins, outs) = perfect(n);
        v.push((format!("perfect CJ {n}x{n}"), ins, outs, 0, 0.0, nb));
    }
    v
}

#[test]
fn parallel_equals_sequential_on_known_vectors() {
    for (label, ins, outs, fee, ratio, expected) in vectors() {
        let par = analyze(&ins, &outs, fee, ratio, 600_000);
        let seq = test_chunked_analyze(&ins, &outs, fee, ratio);
        assert!(!par.timed_out && !seq.timed_out, "{label}: timed out");
        assert_eq!(par.nb_cmbn, expected, "{label}: nb_cmbn");
        assert_eq!(par.nb_cmbn, seq.nb_cmbn, "{label}: nb_cmbn");
        assert_eq!(par.mat_lnk_combinations, seq.mat_lnk_combinations, "{label}: matrix");
        assert_eq!(par.mat_lnk_probabilities, seq.mat_lnk_probabilities, "{label}: probabilities");
        assert_eq!(par.entropy.to_bits(), seq.entropy.to_bits(), "{label}: entropy");
        assert_eq!(par.efficiency.to_bits(), seq.efficiency.to_bits(), "{label}: efficiency");
        assert_eq!(par.deterministic_links, seq.deterministic_links, "{label}: deterministic links");
        assert_eq!(
            (par.intra_fees_maker, par.intra_fees_taker),
            (seq.intra_fees_maker, seq.intra_fees_taker),
            "{label}: intrafees"
        );
    }
}

#[test]
fn parallel_is_deterministic_across_runs() {
    let (ins, outs) = (vec![5i64; 7], vec![5i64; 7]);
    let first = analyze(&ins, &outs, 0, 0.0, 600_000);
    for _ in 0..5 {
        let again = analyze(&ins, &outs, 0, 0.0, 600_000);
        assert_eq!(again.mat_lnk_combinations, first.mat_lnk_combinations);
        assert_eq!(again.nb_cmbn, first.nb_cmbn);
    }
}

#[test]
fn cancel_stops_the_parallel_run() {
    use boltzmann_rs::analyze::{analyze_with, Control};
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

    // 10x10 perfect CoinJoin takes seconds; cancel after the first progress tick
    let cancelled = AtomicBool::new(false);
    let ticks = AtomicU32::new(0);
    let started = std::time::Instant::now();
    let r = analyze_with(
        &[5; 10],
        &[5; 10],
        0,
        0.0,
        600_000,
        &Control {
            cancelled: &|| cancelled.load(Ordering::Relaxed),
            progress: &|f| {
                assert!((0.0..=1.0).contains(&f));
                ticks.fetch_add(1, Ordering::Relaxed);
                cancelled.store(true, Ordering::Relaxed);
            },
        },
    );
    assert!(r.timed_out, "a cancelled run reports as timed out");
    assert!(r.deterministic_links.is_empty());
    assert!(ticks.load(Ordering::Relaxed) >= 1);
    assert!(started.elapsed().as_secs() < 30, "cancel was not honored");
}
