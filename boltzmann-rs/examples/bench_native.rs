//! Native counterpart of scripts/bench-wasm.mjs: same vectors, same iteration
//! counts, same table, so WASM (V8) and native Rust can be compared directly.
//!   cargo run --release --example bench_native                      (one thread)
//!   cargo run --release --example bench_native --features parallel  (all cores)
//!   ONLY=9x9 cargo run --release --example bench_native              (one vector)

use boltzmann_rs::analyze::analyze;
use std::time::Instant;

fn main() {
    let five = |n: usize| vec![5i64; n];
    let vectors: [(&str, Vec<i64>, Vec<i64>, i64, f64, u64, u32); 6] = [
        ("5x5 perfect CJ", five(5), five(5), 0, 0.0, 1_496, 50),
        ("7x7 perfect CJ", five(7), five(7), 0, 0.0, 426_833, 10),
        ("8x8 perfect CJ", five(8), five(8), 0, 0.0, 9_934_563, 3),
        ("9x9 perfect CJ", five(9), five(9), 0, 0.0, 277_006_192, 1),
        ("10x10 perfect CJ", five(10), five(10), 0, 0.0, 9_085_194_458, 1),
        (
            "9in 4out mixed",
            vec![203486, 5_000_000, 11126, 9829, 9_572_867, 13796, 150000, 82835, 5_000_000],
            vec![791116, 907419, 9_136_520, 9_136_520],
            72364,
            0.005,
            438,
            50,
        ),
    ];
    let mode = if cfg!(feature = "parallel") { "parallel" } else { "sequential" };
    println!("Benchmark Results (native Rust, {mode}):");
    println!("{:<22}{:>6}{:>12}{:>12}{:>14}{:>5}", "Test", "Iters", "Total(ms)", "Avg(ms)", "nb_cmbn", "OK?");
    for (name, ins, outs, fee, ratio, expected, iters) in vectors {
        // ONLY=9x9 runs just the vectors whose name starts with it
        if std::env::var("ONLY").is_ok_and(|only| !name.starts_with(only.as_str())) {
            continue;
        }
        let t = Instant::now();
        let mut nb = 0;
        for _ in 0..iters {
            nb = analyze(&ins, &outs, fee, ratio, 600_000).nb_cmbn;
        }
        let total = t.elapsed().as_secs_f64() * 1000.0;
        println!(
            "{:<22}{:>6}{:>12.1}{:>12.2}{:>14}{:>5}",
            name, iters, total, total / iters as f64, nb, if nb == expected { "yes" } else { "NO" }
        );
    }
}
