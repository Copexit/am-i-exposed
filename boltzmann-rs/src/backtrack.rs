use rustc_hash::FxHashMap as HashMap;

use crate::subset_sum::{AggregateMatches, Aggregates};
use crate::types::LinkerResult;

/// Sparse map for d_out inner entries: stores (key, [nb_parents, nb_children]) pairs.
/// Optimized for small number of entries (typically 1-10) with linear scan.
type DOutInner = Vec<(usize, [u64; 2])>;

/// d_out: Vec indexed by output_remaining mask. Each entry is None or a small
/// vec of (left_output_mask, [nb_parents, nb_children]) pairs.
type DOut = Vec<Option<DOutInner>>;

/// Create an empty d_out with capacity for all output masks.
#[inline(always)]
fn new_d_out(out_size: usize) -> DOut {
    vec![None; out_size]
}

/// Look up an entry in d_out inner by key.
#[inline(always)]
fn d_out_inner_get(inner: &DOutInner, key: usize) -> Option<&[u64; 2]> {
    for &(k, ref v) in inner {
        if k == key {
            return Some(v);
        }
    }
    None
}

/// d_links: Vec indexed by input mask, each entry is a Vec indexed by output mask.
/// Lazily initialized per input mask.
type DLinks = Vec<Option<Vec<u64>>>;

/// Create an empty d_links with capacity for all input masks.
#[inline(always)]
fn new_d_links(in_size: usize) -> DLinks {
    vec![None; in_size]
}

/// A task on the DFS stack.
/// Mirrors ComputeLinkMatrixTask from the TS reference.
struct Task {
    /// Index into decomposition list for the current ir.
    idx_il: usize,
    /// Left input sub-aggregate (already assigned, smaller child).
    il: usize,
    /// Right input sub-aggregate (to be decomposed further, bigger child).
    ir: usize,
    /// Output combination state:
    /// d_out[output_remaining][left_output] = [nb_parents, nb_children]
    d_out: DOut,
    /// Indices in d_out that have non-None entries (for efficient iteration).
    active: Vec<usize>,
}

/// Resumable DFS state for the chunked API.
///
/// Holds all mutable state needed to run the DFS in time-limited chunks,
/// yielding between chunks so the worker can post progress.
pub struct DfsState {
    matches: AggregateMatches,
    mat_in_agg_cmbn: Vec<Vec<(usize, usize)>>,
    stack: Vec<Task>,
    d_links: DLinks,
    nb_tx_cmbn: u64,
    timed_out: bool,
    it_gt: usize,
    ot_gt: usize,
    out_size: usize,
    /// Number of completed top-level (root) branches.
    pub completed_root_branches: u32,
    /// Total number of root branches in this run.
    pub total_root_branches: u32,
    /// Exclusive upper bound for root-level iteration (for ranged DFS).
    branch_end: usize,
    /// Step between this run's root-level branches (1, or the worker count).
    branch_stride: usize,
    /// Buffers of finished tasks, reused by the next ones.
    spare: Spare,
    /// DFS steps run, for polling the clock every 64.
    steps: u32,
}

/// Convert a HashMap<usize, Vec<(usize, usize)>> to a Vec indexed by key.
fn hashmap_to_vec(map: HashMap<usize, Vec<(usize, usize)>>, size: usize) -> Vec<Vec<(usize, usize)>> {
    let mut v = vec![Vec::new(); size];
    for (k, val) in map {
        if k < size {
            v[k] = val;
        }
    }
    v
}

impl DfsState {
    /// Create a new DFS state ready for stepping.
    ///
    /// Phases 1+2 must already be complete. This initializes the DFS stack
    /// with the root task.
    pub fn new(
        in_agg: &Aggregates,
        out_agg: &Aggregates,
        matches: AggregateMatches,
        mat_in_agg_cmbn: HashMap<usize, Vec<(usize, usize)>>,
    ) -> Self {
        let it_gt = in_agg.full_mask();
        let total = mat_in_agg_cmbn
            .get(&it_gt)
            .map_or(0, |v| v.len());
        Self::new_strided(in_agg, out_agg, matches, mat_in_agg_cmbn, 0, 1, total)
    }

    /// Create a DFS state restricted to the root-level branches
    /// `branch_first, branch_first + stride, ...` below `branch_end`.
    ///
    /// Used for multi-worker parallelism: worker k of N takes k, k+N, ... of
    /// the root decomposition list (`mat_in_agg_cmbn[it_gt]`). The list runs
    /// from small to big subtrees, so striding gives every worker a similar
    /// mix where contiguous slices left the biggest ones to the last worker.
    pub fn new_strided(
        in_agg: &Aggregates,
        out_agg: &Aggregates,
        matches: AggregateMatches,
        mat_in_agg_cmbn: HashMap<usize, Vec<(usize, usize)>>,
        branch_first: usize,
        branch_stride: usize,
        branch_end: usize,
    ) -> Self {
        let branch_count = branch_end.saturating_sub(branch_first).div_ceil(branch_stride);
        let it_gt = in_agg.full_mask();
        let ot_gt = out_agg.full_mask();
        let out_size = ot_gt + 1;
        let in_size = it_gt + 1;

        // Initialize root task d_out: {otGt: {0: [1, 0]}}
        let mut root_d_out = new_d_out(out_size);
        root_d_out[ot_gt] = Some(vec![(0usize, [1u64, 0u64])]);

        let root_task = Task {
            idx_il: branch_first,
            il: 0,
            ir: it_gt,
            d_out: root_d_out,
            active: vec![ot_gt],
        };

        let mat_vec = hashmap_to_vec(mat_in_agg_cmbn, in_size);

        Self {
            matches,
            mat_in_agg_cmbn: mat_vec,
            stack: vec![root_task],
            d_links: new_d_links(in_size),
            nb_tx_cmbn: 0,
            timed_out: false,
            it_gt,
            ot_gt,
            out_size,
            completed_root_branches: 0,
            total_root_branches: branch_count as u32,
            branch_end,
            branch_stride,
            spare: Vec::new(),
            steps: 0,
        }
    }

    /// Run the DFS loop until `chunk_deadline` or `overall_deadline` is hit,
    /// or the DFS completes.
    ///
    /// Returns `true` when the DFS is fully done (stack empty or timed out).
    pub fn step(&mut self, chunk_deadline: f64, overall_deadline: f64) -> bool {
        while !self.stack.is_empty() {
            // Check both deadlines. Reading the clock (Date.now() in WASM, a
            // call into JS) costs about as much as a small step: poll every 64.
            self.steps = self.steps.wrapping_add(1);
            if self.steps % 64 == 1 {
                let now = crate::time::now_ms();
                if now >= overall_deadline {
                    self.timed_out = true;
                    return true;
                }
                if now >= chunk_deadline {
                    return false; // yield - not done yet
                }
            }

            let stack_len = self.stack.len();
            let t = &mut self.stack[stack_len - 1];
            let mut n_idx_il = t.idx_il;

            let ircs = &self.mat_in_agg_cmbn[t.ir];
            let len_ircs = ircs.len();

            // Cap root-level iteration at branch_end for ranged DFS
            let effective_len = if stack_len == 1 {
                len_ircs.min(self.branch_end)
            } else {
                len_ircs
            };

            let mut pushed = false;

            for i in t.idx_il..effective_len {
                n_idx_il = i;
                let n_il = ircs[i].1; // smaller child
                let n_ir = ircs[i].0; // bigger child

                if n_il > t.il {
                    let (d_out, active) = take_spare(&mut self.spare, self.out_size);
                    let (nd_out, nd_active) = run_task_into(
                        n_il,
                        n_ir,
                        &self.matches,
                        self.ot_gt,
                        &t.d_out,
                        &t.active,
                        d_out,
                        active,
                    );

                    t.idx_il = i + if stack_len == 1 { self.branch_stride } else { 1 };

                    self.stack.push(Task {
                        idx_il: 0,
                        il: n_il,
                        ir: n_ir,
                        d_out: nd_out,
                        active: nd_active,
                    });

                    pushed = true;
                    break;
                } else {
                    n_idx_il = effective_len;
                    break;
                }
            }

            if !pushed && n_idx_il >= effective_len {
                let t = self.stack.pop().unwrap();
                if self.stack.is_empty() {
                    // Root task completed: extract nb_tx_cmbn
                    if let Some(ref root_d) = t.d_out[self.ot_gt] {
                        if let Some(entry) = d_out_inner_get(root_d, 0) {
                            self.nb_tx_cmbn = entry[1];
                        }
                    }
                } else {
                    on_task_completed(
                        &t,
                        self.stack.last_mut().unwrap(),
                        &mut self.d_links,
                        self.out_size,
                    );
                    // Track root branch completion: if only root remains after pop
                    if self.stack.len() == 1 {
                        self.completed_root_branches += 1;
                    }
                    recycle(&mut self.spare, t);
                }
            }
        }

        true // stack empty - DFS complete
    }

    /// Finalize the link matrix after DFS is complete.
    ///
    /// Consumes the DFS state and returns the LinkerResult.
    pub fn finalize(self, in_agg: &Aggregates, out_agg: &Aggregates) -> LinkerResult {
        finalize_link_matrix(
            in_agg,
            out_agg,
            self.it_gt,
            self.ot_gt,
            &self.d_links,
            self.nb_tx_cmbn,
            self.timed_out,
        )
    }

    /// Whether the DFS timed out.
    pub fn timed_out(&self) -> bool {
        self.timed_out
    }
}

/// Phase 3+4: Enumerate all valid complete mappings using stack-based DFS,
/// then finalize the link probability matrix.
///
/// Faithfully mirrors TxosAggregator.computeLinkMatrix() from the TS reference.
/// `stop` is polled during the DFS (deadline, cancellation): true ends it as
/// timed out. `progress` gets the fraction of top-level branches done.
/// With the `parallel` feature the top of the DFS tree runs on the rayon pool;
/// every accumulator is a u64 sum, so the result is the same as sequential.
pub fn compute_link_matrix(
    in_agg: &Aggregates,
    out_agg: &Aggregates,
    matches: &AggregateMatches,
    mat_in_agg_cmbn: &HashMap<usize, Vec<(usize, usize)>>,
    stop: &(dyn Fn() -> bool + Sync),
    progress: &(dyn Fn(f64) + Sync),
) -> LinkerResult {
    let it_gt = in_agg.full_mask();
    let ot_gt = out_agg.full_mask();
    let in_size = it_gt + 1;
    let out_size = ot_gt + 1;

    // Build a Vec of slices for direct indexing from the HashMap
    let mut mat_vec: Vec<&[(usize, usize)]> = vec![&[]; in_size];
    for (k, val) in mat_in_agg_cmbn {
        if *k < in_size {
            mat_vec[*k] = val.as_slice();
        }
    }

    // Initialize root task d_out: {otGt: {0: [1, 0]}}
    let mut root_d_out = new_d_out(out_size);
    root_d_out[ot_gt] = Some(vec![(0usize, [1u64, 0u64])]);
    let mut root = Task { idx_il: 0, il: 0, ir: it_gt, d_out: root_d_out, active: vec![ot_gt] };

    let dfs = Dfs { mat_vec: &mat_vec, matches, ot_gt, out_size, stop };

    // Up to 8x8 one thread finishes in ~20 ms and waking the pool costs more
    // than it saves on a busy machine.
    #[cfg(feature = "parallel")]
    let parallel = in_agg.n + out_agg.n > 16;
    #[cfg(not(feature = "parallel"))]
    let parallel = false;

    let (d_links, timed_out) = if parallel {
        #[cfg(feature = "parallel")]
        {
            let acc: Vec<std::sync::Mutex<DLinks>> =
                (0..rayon::current_num_threads()).map(|_| std::sync::Mutex::new(new_d_links(in_size))).collect();
            let timed_out = dfs.run_parallel(&mut root, 0, &acc, progress);
            let mut acc = acc.into_iter().map(|m| m.into_inner().unwrap());
            let mut d_links = acc.next().unwrap_or_else(|| new_d_links(in_size));
            for other in acc {
                add_d_links(&mut d_links, other);
            }
            (d_links, timed_out)
        }
        #[cfg(not(feature = "parallel"))]
        unreachable!()
    } else {
        let mut d_links = new_d_links(in_size);
        let n_branches = mat_vec[it_gt].iter().take_while(|&&(_, il)| il > 0).count();
        let mut done = 0usize;
        let timed_out = dfs.run_seq(&mut root, &mut d_links, &mut || {
            done += 1;
            progress(done as f64 / n_branches as f64);
        });
        (d_links, timed_out)
    };

    // Root task completed: nb_tx_cmbn = its nb_children (a timed-out run keeps
    // only the counts of the branches it finished)
    let nb_tx_cmbn = root.d_out[ot_gt].as_ref().and_then(|d| d_out_inner_get(d, 0)).map_or(0, |e| e[1]);

    // Phase 4: Finalize link matrix
    finalize_link_matrix(
        in_agg, out_agg, it_gt, ot_gt, &d_links, nb_tx_cmbn, timed_out,
    )
}

/// Read-only inputs of the DFS, shared by every branch.
struct Dfs<'a> {
    mat_vec: &'a [&'a [(usize, usize)]],
    matches: &'a AggregateMatches,
    ot_gt: usize,
    out_size: usize,
    stop: &'a (dyn Fn() -> bool + Sync),
}

impl Dfs<'_> {
    /// The decompositions of `t` still to explore: from idx_il up to the
    /// first whose smaller child is not above t.il (the reference's break).
    #[inline(always)]
    fn children<'b>(&'b self, t: &Task) -> impl Iterator<Item = (usize, usize)> + 'b {
        let il = t.il;
        let ircs = self.mat_vec[t.ir];
        ircs[t.idx_il.min(ircs.len())..].iter().copied().take_while(move |&(_, n_il)| n_il > il)
    }

    /// Child task for the decomposition (n_ir, n_il) of `t`.
    #[cfg(feature = "parallel")]
    fn child(&self, t: &Task, (n_ir, n_il): (usize, usize)) -> Task {
        let (d_out, active) = run_task(n_il, n_ir, self.matches, self.ot_gt, self.out_size, &t.d_out, &t.active);
        Task { idx_il: 0, il: n_il, ir: n_ir, d_out, active }
    }

    /// Sequential DFS below `root`: completes every child subtree, updating
    /// root's d_out and `d_links`. `on_branch` runs after each child of root.
    /// Returns true when `stop` ended it.
    fn run_seq(&self, root: &mut Task, d_links: &mut DLinks, on_branch: &mut dyn FnMut()) -> bool {
        let mut stack: Vec<Task> = Vec::new();
        let mut spare: Spare = Vec::new();
        let mut steps = 0u32;
        loop {
            // The clock read costs about as much as a small step: poll every 64
            steps = steps.wrapping_add(1);
            if steps % 64 == 1 && (self.stop)() {
                return true;
            }

            let t: &mut Task = match stack.last_mut() {
                Some(t) => t,
                None => &mut *root,
            };
            if let Some((n_ir, n_il)) = self.children(t).next() {
                let (d_out, active) = take_spare(&mut spare, self.out_size);
                let (d_out, active) =
                    run_task_into(n_il, n_ir, self.matches, self.ot_gt, &t.d_out, &t.active, d_out, active);
                t.idx_il += 1;
                stack.push(Task { idx_il: 0, il: n_il, ir: n_ir, d_out, active });
                continue;
            }

            // All decompositions exhausted or none found - pop task
            let Some(c) = stack.pop() else { return false };
            // Back-propagate to parent
            let parent: &mut Task = match stack.last_mut() {
                Some(p) => p,
                None => &mut *root,
            };
            on_task_completed(&c, parent, d_links, self.out_size);
            if stack.is_empty() {
                on_branch();
            }
            recycle(&mut spare, c);
        }
    }

    /// The top PAR_DEPTH levels of the tree as rayon tasks (work stealing
    /// balances the uneven subtrees), sequential below. A child only reads its
    /// parent's nb_parents, so siblings are independent; their updates to the
    /// parent (sums of nb_children) are applied once all are done. d_links go
    /// to one accumulator per pool thread, summed by the caller.
    #[cfg(feature = "parallel")]
    fn run_parallel(
        &self,
        t: &mut Task,
        depth: usize,
        acc: &[std::sync::Mutex<DLinks>],
        progress: &(dyn Fn(f64) + Sync),
    ) -> bool {
        use rayon::prelude::*;
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

        /// Levels of the DFS tree split into rayon tasks. Measured on perfect
        /// CoinJoins 8x8 to 10x10 (bench_native): 1 leaves the biggest
        /// top-level subtrees on one core, deeper adds task overhead.
        const PAR_DEPTH: usize = 2;

        let local = || acc[rayon::current_thread_index().unwrap_or(0) % acc.len()].lock().unwrap();
        if depth >= PAR_DEPTH {
            return self.run_seq(t, &mut local(), &mut || {});
        }

        let decs: Vec<(usize, usize)> = self.children(t).collect();
        let n = decs.len();
        let done = AtomicUsize::new(0);
        let stopped = AtomicBool::new(false);
        let parent: &Task = t;
        let updates: Vec<Vec<(usize, u64)>> = decs
            .into_par_iter()
            .map(|dec| {
                let mut c = self.child(parent, dec);
                if self.run_parallel(&mut c, depth + 1, acc, &|_| {}) {
                    stopped.store(true, Ordering::Relaxed);
                    return Vec::new();
                }
                let mut up = Vec::new();
                on_task_completed_with(&c, &mut local(), self.out_size, |p_or, nb| up.push((p_or, nb)));
                if depth == 0 {
                    progress((done.fetch_add(1, Ordering::Relaxed) + 1) as f64 / n as f64);
                }
                up
            })
            .collect();
        for (p_or, nb) in updates.into_iter().flatten() {
            add_children(t, p_or, nb);
        }
        stopped.into_inner()
    }
}

/// a += b, slot by slot.
#[cfg(feature = "parallel")]
fn add_d_links(a: &mut DLinks, b: DLinks) {
    for (sa, sb) in a.iter_mut().zip(b) {
        match (sa.as_mut(), sb) {
            (Some(va), Some(vb)) => va.iter_mut().zip(vb).for_each(|(x, y)| *x = x.wrapping_add(y)),
            (None, Some(vb)) => *sa = Some(vb),
            _ => {}
        }
    }
}

/// Find compatible output splits for a given input decomposition.
///
/// Mirrors TxosAggregator.runTask() from the TS reference.
/// Returns (d_out, active_indices).
#[cfg(feature = "parallel")]
fn run_task(
    n_il: usize,
    n_ir: usize,
    matches: &AggregateMatches,
    ot_gt: usize,
    out_size: usize,
    parent_d_out: &DOut,
    parent_active: &[usize],
) -> (DOut, Vec<usize>) {
    run_task_into(n_il, n_ir, matches, ot_gt, parent_d_out, parent_active, new_d_out(out_size), Vec::new())
}

/// Buffers of finished tasks, reset and reused: a fresh d_out is out_size
/// slots (2^n_out) to allocate and zero per task.
type Spare = Vec<(DOut, Vec<usize>)>;

/// Reset a finished task's buffers and keep them for the next task. The slot
/// Vecs keep their capacity: an empty Vec means unused, as None does.
#[inline(always)]
fn recycle(spare: &mut Spare, t: Task) {
    let Task { mut d_out, mut active, .. } = t;
    for &o_r in &active {
        if let Some(v) = d_out[o_r].as_mut() {
            v.clear();
        }
    }
    active.clear();
    spare.push((d_out, active));
}

/// A reset buffer pair from `spare`, or a fresh one.
#[inline(always)]
fn take_spare(spare: &mut Spare, out_size: usize) -> (DOut, Vec<usize>) {
    spare.pop().unwrap_or_else(|| (new_d_out(out_size), Vec::new()))
}

/// [`run_task`] writing into recycled buffers (`nd_out` all None, `nd_active` empty).
#[allow(clippy::too_many_arguments)]
#[inline(always)]
fn run_task_into(
    n_il: usize,
    n_ir: usize,
    matches: &AggregateMatches,
    ot_gt: usize,
    parent_d_out: &DOut,
    parent_active: &[usize],
    mut nd_out: DOut,
    mut nd_active: Vec<usize>,
) -> (DOut, Vec<usize>) {

    // Hoist lookups via pre-resolved indices (no HashMap lookups)
    let il_idx = match matches.mask_to_out_list_idx[n_il] {
        Some(idx) => idx,
        None => return (nd_out, nd_active),
    };
    let ir_idx = match matches.mask_to_out_list_idx[n_ir] {
        Some(idx) => idx,
        None => return (nd_out, nd_active),
    };
    let out_aggs_il = &matches.out_agg_lists[il_idx];
    let out_aggs_ir_set = &matches.out_agg_sets[ir_idx];

    // Iterate only active (non-None) entries in parent d_out
    for &o_r in parent_active {
        let ol_map = parent_d_out[o_r].as_ref().unwrap();
        let sol = ot_gt - o_r; // already-assigned output bits
        let nb_prt: u64 = ol_map.iter().map(|&(_, v)| v[0]).sum();

        for &n_ol in out_aggs_il {
            // n_ol must not overlap with already-assigned outputs
            if (sol & n_ol) != 0 {
                continue;
            }

            let n_sol = sol + n_ol;
            let n_or = ot_gt - n_sol; // remaining outputs for right input

            if (n_sol & n_or) == 0 && out_aggs_ir_set[n_or] {
                // A recycled slot may hold an empty Vec: empty means unused
                let slot = nd_out[n_or].get_or_insert_with(Vec::new);
                if slot.is_empty() {
                    nd_active.push(n_or);
                }
                slot.push((n_ol, [nb_prt, 0]));
            }
        }
    }

    (nd_out, nd_active)
}

/// Back-propagate results when a child task completes.
///
/// Mirrors TxosAggregator.onTaskCompleted() from the TS reference.
fn on_task_completed(
    t: &Task,
    pt: &mut Task,
    d_links: &mut DLinks,
    out_size: usize,
) {
    on_task_completed_with(t, d_links, out_size, |p_or, nb_occur| add_children(pt, p_or, nb_occur));
}

/// Parent's d_out at p_or: increment all child counts.
#[inline(always)]
fn add_children(pt: &mut Task, p_or: usize, nb_occur: u64) {
    if let Some(ref mut p_ol_vec) = pt.d_out[p_or] {
        for (_p_ol, p_entry) in p_ol_vec.iter_mut() {
            p_entry[1] += nb_occur; // increment nb_children
        }
    }
}

/// [`on_task_completed`] with the parent update handed to `add_parent(p_or,
/// nb_occur)`, so a parallel run can apply it later (the updates are sums).
#[inline(always)]
fn on_task_completed_with(
    t: &Task,
    d_links: &mut DLinks,
    out_size: usize,
    mut add_parent: impl FnMut(usize, u64),
) {
    let il = t.il;
    let ir = t.ir;

    // Pre-ensure d_links entries exist for ir and il to avoid repeated checks
    if d_links[ir].is_none() {
        d_links[ir] = Some(vec![0u64; out_size]);
    }
    if d_links[il].is_none() {
        d_links[il] = Some(vec![0u64; out_size]);
    }

    // Iterate only active entries
    for &o_r in &t.active {
        let l_ol = t.d_out[o_r].as_ref().unwrap();
        for &(ol, entry) in l_ol {
            let nb_prnt = entry[0];
            let nb_chld = entry[1];
            let nb_occur = nb_chld + 1;

            // Add dLink: [ir, or] += nb_prnt
            d_links[ir].as_mut().unwrap()[o_r] += nb_prnt;

            // Add dLink: [il, ol] += nb_prnt * nb_occur
            d_links[il].as_mut().unwrap()[ol] += nb_prnt * nb_occur;

            // Update parent's d_out at p_or = ol + or
            add_parent(ol + o_r, nb_occur);
        }
    }
}

/// Phase 4: Assemble the final link count matrix from dLinks.
///
/// Mirrors TxosAggregator.finalizeLinkMatrix() from the TS reference.
fn finalize_link_matrix(
    in_agg: &Aggregates,
    out_agg: &Aggregates,
    it_gt: usize,
    ot_gt: usize,
    d_links: &DLinks,
    mut nb_tx_cmbn: u64,
    timed_out: bool,
) -> LinkerResult {
    let n_in = in_agg.n;
    let n_out = out_agg.n;

    // Start with base matrix: all inputs linked to all outputs (one interpretation)
    let mut links = vec![vec![0u64; n_in]; n_out];
    update_link_cmbn(&mut links, it_gt, ot_gt, in_agg, out_agg);
    nb_tx_cmbn += 1;

    // Add contributions from dLinks (directly, without temporary matrix)
    for (key0, slot) in d_links.iter().enumerate() {
        let sub_vec = match slot {
            Some(ref v) => v,
            None => continue,
        };
        let in_indexes = &in_agg.all_agg_indexes[key0];
        for (key1, &mult) in sub_vec.iter().enumerate() {
            if mult == 0 {
                continue;
            }
            let out_indexes = &out_agg.all_agg_indexes[key1];
            for &out_idx in out_indexes {
                for &in_idx in in_indexes {
                    links[out_idx][in_idx] += mult;
                }
            }
        }
    }

    LinkerResult {
        mat_lnk: links,
        nb_cmbn: nb_tx_cmbn,
        timed_out,
    }
}

/// Update link matrix: for each (input_index, output_index) pair in the
/// given aggregate masks, set the cell to +1.
///
/// Mirrors TxosAggregator.updateLinkCmbn() from the TS reference.
fn update_link_cmbn(
    mat: &mut [Vec<u64>],
    in_agg_mask: usize,
    out_agg_mask: usize,
    in_agg: &Aggregates,
    out_agg: &Aggregates,
) {
    let in_indexes = &in_agg.all_agg_indexes[in_agg_mask];
    let out_indexes = &out_agg.all_agg_indexes[out_agg_mask];

    for &in_idx in in_indexes {
        for &out_idx in out_indexes {
            mat[out_idx][in_idx] += 1;
        }
    }
}
