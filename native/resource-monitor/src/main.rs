use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{self, BufRead, BufWriter, Write};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use sysinfo::{
    MINIMUM_CPU_UPDATE_INTERVAL, Pid, ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind,
};

const PROTOCOL_VERSION: u32 = 3;
const MIN_SAMPLE_INTERVAL_MS: u64 = 250;
const MAX_SAMPLE_INTERVAL_MS: u64 = 60_000;
#[cfg(any(target_os = "macos", test))]
const MIN_MEMORY_GUARD_CHECK_INTERVAL_MS: u64 = 250;
#[cfg(any(target_os = "macos", test))]
const MAX_MEMORY_GUARD_CHECK_INTERVAL_MS: u64 = 10_000;
#[cfg(target_os = "macos")]
const MEMORY_GUARD_IDLE_POLL_INTERVAL: Duration = Duration::from_secs(2);
#[cfg(target_os = "macos")]
const MEMORY_GUARD_RECENT_KILL_TTL: Duration = Duration::from_secs(10);
#[cfg(any(target_os = "macos", test))]
const MEMORY_GUARD_START_TIME_SKEW_MICROS: i64 = 1_000_000;
#[cfg(any(target_os = "macos", test))]
const CRITICAL_SURGE_DELTA_BYTES: u64 = 512 * 1024 * 1024;
#[cfg(any(target_os = "macos", test))]
const FALLBACK_MIN_VICTIM_BYTES: u64 = 64 * 1024 * 1024;
const PROCESS_START_TIME_PRECISION_MS: u64 = 1_000;
const HISTORY_RETENTION_MS: u64 = 60 * 60_000;
const MAX_HISTORY_SNAPSHOTS: usize = 3_600;
const INPUT_QUEUE_CAPACITY: usize = 64;
const MAX_HISTORY_RETAINED_ENTRIES: usize = 20_000;
const MAX_HISTORY_RETAINED_BYTES: usize = 64 * 1024 * 1024;
const MAX_PROCESS_NAME_BYTES: usize = 1_024;
const MAX_PROCESS_STATUS_BYTES: usize = 256;
const HISTORY_CHUNK_SNAPSHOTS: usize = 32;
const TWO_STAGE_PROCESS_REFRESH: bool = cfg!(any(
    target_os = "linux",
    target_os = "macos",
    target_os = "windows"
));

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExternalProcess {
    pid: u32,
    #[serde(default)]
    start_time_ms: Option<u64>,
}

impl ExternalProcess {
    fn estimated_history_bytes(&self) -> usize {
        std::mem::size_of::<Self>()
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
#[cfg_attr(not(any(target_os = "macos", test)), allow(dead_code))]
struct MemoryGuardConfig {
    max_descendant_bytes: u64,
    critical_descendant_bytes: u64,
    min_victim_bytes: u64,
    check_interval_ms: u64,
}

#[cfg(any(target_os = "macos", test))]
impl MemoryGuardConfig {
    fn check_interval(&self) -> Duration {
        Duration::from_millis(self.check_interval_ms.clamp(
            MIN_MEMORY_GUARD_CHECK_INTERVAL_MS,
            MAX_MEMORY_GUARD_CHECK_INTERVAL_MS,
        ))
    }
}

#[derive(Debug, Deserialize)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
enum Command {
    Configure {
        version: u32,
        root_pid: u32,
        sample_interval_ms: u64,
        #[serde(default)]
        external_processes: Vec<ExternalProcess>,
        #[serde(default)]
        memory_guard: Option<MemoryGuardConfig>,
    },
    SetExternalProcesses {
        version: u32,
        processes: Vec<ExternalProcess>,
    },
    SetSampleInterval {
        version: u32,
        sample_interval_ms: u64,
    },
    SetStreaming {
        version: u32,
        enabled: bool,
    },
    SampleNow {
        version: u32,
        request_id: String,
    },
    ProcessTable {
        #[cfg(target_os = "macos")]
        #[serde(default)]
        identities: bool,
        #[cfg(target_os = "macos")]
        #[serde(default)]
        footprints: bool,
        version: u32,
        request_id: String,
    },
    ReadHistory {
        version: u32,
        request_id: String,
        window_ms: u64,
    },
    MemoryPressure {
        version: u32,
        request_id: String,
    },
    Shutdown {
        version: u32,
    },
}

impl Command {
    fn version(&self) -> u32 {
        match self {
            Self::Configure { version, .. }
            | Self::SetExternalProcesses { version, .. }
            | Self::SetSampleInterval { version, .. }
            | Self::SetStreaming { version, .. }
            | Self::SampleNow { version, .. }
            | Self::ProcessTable { version, .. }
            | Self::ReadHistory { version, .. }
            | Self::MemoryPressure { version, .. }
            | Self::Shutdown { version } => *version,
        }
    }
}

enum Input {
    Command(Command),
    Invalid(String),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct Capabilities {
    cumulative_cpu_time: bool,
    current_cpu_percent: bool,
    resident_memory: bool,
    virtual_memory: bool,
    io_bytes: bool,
    process_start_time: bool,
    process_tree: bool,
    process_identities: bool,
    process_footprints: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct MemoryPressureEvent<'a> {
    version: u32,
    #[serde(rename = "type")]
    event_type: &'static str,
    request_id: &'a str,
    /// macOS `kern.memorystatus_vm_pressure_level`: 1 normal, 2 warning, 4 critical.
    level: Option<u32>,
}

#[cfg(target_os = "macos")]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct MemoryGuardKillEvent {
    version: u32,
    #[serde(rename = "type")]
    event_type: &'static str,
    pid: u32,
    ppid: u32,
    name: String,
    footprint_bytes: u64,
    total_descendant_bytes: u64,
    limit_bytes: u64,
    pressure_level: u32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct HelloEvent {
    version: u32,
    #[serde(rename = "type")]
    event_type: &'static str,
    sidecar_version: &'static str,
    sidecar_pid: u32,
    platform: &'static str,
    arch: &'static str,
    capabilities: Capabilities,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "kebab-case")]
enum IoSemantics {
    Storage,
    AllIo,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "kebab-case")]
enum ElectronRole {
    Renderer,
    Gpu,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProcessSample {
    pid: u32,
    ppid: u32,
    start_time_ms: u64,
    run_time_ms: u64,
    name: String,
    command: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    electron_role: Option<ElectronRole>,
    status: String,
    cpu_percent: f32,
    cpu_time_ms: u64,
    resident_bytes: u64,
    virtual_bytes: u64,
    io_read_bytes: u64,
    io_write_bytes: u64,
    io_semantics: IoSemantics,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProcessTableEntry {
    pid: u32,
    ppid: u32,
    name: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ProcessTableEvent<'a, T> {
    version: u32,
    #[serde(rename = "type")]
    event_type: &'static str,
    request_id: &'a str,
    processes: Vec<T>,
}

#[cfg(target_os = "macos")]
mod mac_process_identities {
    use serde::Serialize;
    use std::ffi::{CStr, c_char, c_void};
    use std::sync::{Arc, Condvar, Mutex};

    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Identity {
        pub pid: i32,
        pub ppid: i32,
        pub pgid: i32,
        pub start_time_micros: i64,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub footprint_bytes: Option<u64>,
        pub name: String,
    }

    unsafe extern "C" {
        fn t3_physical_footprint(pid: i32) -> u64;
        fn t3_process_identities(
            context: *mut c_void,
            visit: extern "C" fn(*mut c_void, i32, i32, i32, i64, *const c_char),
        ) -> i32;
        fn t3_process_footprint(pid: i32, footprint_out: *mut u64) -> i32;
        fn t3_swap_usage_bytes(swap_used_out: *mut u64, total_mem_out: *mut u64) -> i32;
        fn t3_kill_verified_process(pid: i32, expected_start_micros: i64) -> i32;
        fn t3_watch_memory_pressure(
            context: *mut c_void,
            callback: extern "C" fn(*mut c_void, u32),
            drop_context: extern "C" fn(*mut c_void),
        ) -> *mut c_void;
        fn t3_unwatch_memory_pressure(handle: *mut c_void);
    }

    extern "C" fn visit(
        context: *mut c_void,
        pid: i32,
        ppid: i32,
        pgid: i32,
        start_time_micros: i64,
        name: *const c_char,
    ) {
        // The C function calls back synchronously with the vector passed by read().
        let rows = unsafe { &mut *context.cast::<Vec<Identity>>() };
        rows.push(Identity {
            pid,
            ppid,
            pgid,
            start_time_micros,
            footprint_bytes: None,
            name: unsafe { CStr::from_ptr(name) }
                .to_string_lossy()
                .into_owned(),
        });
    }

    pub fn read(footprints: Option<&super::CollectorConfig>) -> Vec<Identity> {
        let mut rows = Vec::<Identity>::new();
        if unsafe { t3_process_identities((&raw mut rows).cast(), visit) } != 0 {
            rows.clear();
        }
        if let Some(config) = footprints {
            // The desktop can be the server's parent. Select their union before measuring.
            let mut roots = std::collections::HashSet::from([config.root_pid]);
            for row in &rows {
                let pid = row.pid as u32;
                if let Some(expected) = config.external_processes.get(&pid) {
                    let start_ms = row.start_time_micros as u64 / 1_000_000 * 1_000;
                    if super::matches_external_identity(start_ms, *expected) {
                        roots.insert(pid);
                    }
                }
            }
            let identities = rows
                .iter()
                .map(|row| {
                    (
                        row.pid as u32,
                        row.ppid as u32,
                        row.start_time_micros as u64,
                    )
                })
                .collect::<Vec<_>>();
            let tracked = super::select_tracked_pids(&identities, &roots);
            rows.retain(|row| tracked.contains(&(row.pid as u32)));
            for row in &mut rows {
                // SAFETY: the kernel validates the PID and the C helper owns the output buffer.
                let bytes = unsafe { t3_physical_footprint(row.pid) };
                row.footprint_bytes = (bytes > 0).then_some(bytes);
            }
        }
        rows
    }

    pub fn footprint(pid: u32) -> Option<u64> {
        let pid = i32::try_from(pid).ok()?;
        let mut bytes: u64 = 0;
        let status = unsafe { t3_process_footprint(pid, &raw mut bytes) };
        (status == 0).then_some(bytes)
    }

    pub fn swap_usage() -> Option<(u64, u64)> {
        let mut swap_used: u64 = 0;
        let mut total_mem: u64 = 0;
        let status = unsafe { t3_swap_usage_bytes(&raw mut swap_used, &raw mut total_mem) };
        (status == 0 && total_mem > 0).then_some((swap_used, total_mem))
    }

    pub fn kill_verified(pid: u32, expected_start_micros: i64) -> bool {
        let Ok(pid) = i32::try_from(pid) else {
            return false;
        };
        unsafe { t3_kill_verified_process(pid, expected_start_micros) == 0 }
    }

    pub struct PressureSignal {
        state: Mutex<u64>,
        notify: Condvar,
    }

    impl PressureSignal {
        pub fn new() -> Self {
            Self {
                state: Mutex::new(0),
                notify: Condvar::new(),
            }
        }

        pub fn wake(&self) {
            if let Ok(mut seq) = self.state.lock() {
                *seq = seq.wrapping_add(1);
            }
            self.notify.notify_one();
        }

        pub fn wait_change(&self, seen: &mut u64, timeout: Option<Duration>) {
            let Ok(mut seq) = self.state.lock() else {
                return;
            };
            if *seq != *seen {
                *seen = *seq;
                return;
            }
            match timeout {
                Some(duration) => {
                    if let Ok((guard, _)) = self.notify.wait_timeout(seq, duration) {
                        *seen = *guard;
                    }
                }
                None => {
                    while *seq == *seen {
                        match self.notify.wait(seq) {
                            Ok(guard) => seq = guard,
                            Err(_) => return,
                        }
                    }
                    *seen = *seq;
                }
            }
        }
    }

    use std::time::Duration;

    extern "C" fn on_pressure(context: *mut c_void, _level: u32) {
        let signal = unsafe { &*context.cast::<Arc<PressureSignal>>() };
        signal.wake();
    }

    extern "C" fn drop_signal(context: *mut c_void) {
        if !context.is_null() {
            unsafe { drop(Box::from_raw(context.cast::<Arc<PressureSignal>>())) };
        }
    }

    pub struct PressureWatcher(*mut c_void);

    impl PressureWatcher {
        pub fn start(signal: Arc<PressureSignal>) -> Option<Self> {
            let boxed = Box::into_raw(Box::new(signal)).cast::<c_void>();
            let handle = unsafe { t3_watch_memory_pressure(boxed, on_pressure, drop_signal) };
            (!handle.is_null()).then_some(Self(handle))
        }
    }

    impl Drop for PressureWatcher {
        fn drop(&mut self) {
            unsafe { t3_unwatch_memory_pressure(self.0) };
        }
    }
    #[test]
    fn reports_the_same_process_group_and_start_second_as_ps() {
        use std::process::{Command, id};
        let row = read(None)
            .into_iter()
            .find(|row| row.pid == id() as i32)
            .unwrap();
        let output = Command::new("ps")
            .env("TZ", "UTC0")
            .env("LC_ALL", "C")
            .args(["-p", &id().to_string(), "-o", "ppid=,pgid=,lstart="])
            .output()
            .unwrap();
        assert!(output.status.success());
        let text = String::from_utf8(output.stdout).unwrap();
        let mut fields = text.split_whitespace();
        assert_eq!(fields.next().unwrap().parse::<i32>().unwrap(), row.ppid);
        assert_eq!(fields.next().unwrap().parse::<i32>().unwrap(), row.pgid);
        let date = Command::new("date")
            .env("LC_ALL", "C")
            .args([
                "-u",
                "-r",
                &(row.start_time_micros / 1_000_000).to_string(),
                "+%a %b %e %T %Y",
            ])
            .output()
            .unwrap();
        assert!(date.status.success());
        let utc = String::from_utf8(date.stdout).unwrap();
        assert!(fields.eq(utc.split_whitespace()));
    }
}

impl ProcessSample {
    fn estimated_history_bytes(&self) -> usize {
        std::mem::size_of::<Self>()
            .saturating_add(self.name.len())
            .saturating_add(self.command.len())
            .saturating_add(self.status.len())
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SnapshotEvent {
    version: u32,
    #[serde(rename = "type")]
    event_type: &'static str,
    sequence: u64,
    sampled_at_unix_ms: u64,
    collection_duration_micros: u64,
    scanned_process_count: usize,
    retained_process_count: usize,
    inaccessible_process_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    request_id: Option<String>,
    external_processes: Vec<ExternalProcess>,
    processes: Vec<ProcessSample>,
}

impl SnapshotEvent {
    fn retained_entry_count(&self) -> usize {
        self.processes
            .len()
            .saturating_add(self.external_processes.len())
    }

    fn estimated_history_bytes(&self) -> usize {
        std::mem::size_of::<Self>()
            .saturating_add(
                self.processes
                    .iter()
                    .map(ProcessSample::estimated_history_bytes)
                    .sum::<usize>(),
            )
            .saturating_add(
                self.external_processes
                    .iter()
                    .map(ExternalProcess::estimated_history_bytes)
                    .sum::<usize>(),
            )
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct HistoryChunkEvent<'a> {
    version: u32,
    #[serde(rename = "type")]
    event_type: &'static str,
    request_id: &'a str,
    done: bool,
    snapshots: &'a [SnapshotEvent],
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ErrorEvent {
    version: u32,
    #[serde(rename = "type")]
    event_type: &'static str,
    code: &'static str,
    message: String,
    recoverable: bool,
}

#[derive(Debug, Clone)]
struct CollectorConfig {
    root_pid: u32,
    sample_interval: Option<Duration>,
    external_processes: HashMap<u32, Option<u64>>,
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct GuardIdentityRow {
    pid: u32,
    ppid: u32,
    start_time_micros: i64,
    name: String,
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct GuardCandidate {
    pid: u32,
    ppid: u32,
    depth: u32,
    start_time_micros: i64,
    name: String,
    footprint_bytes: u64,
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct GuardDecision {
    total_descendant_bytes: u64,
    limit_bytes: u64,
    victims: Vec<GuardCandidate>,
}

#[cfg(any(target_os = "macos", test))]
fn collect_guard_descendants(
    rows: &[GuardIdentityRow],
    root_pid: u32,
    excluded_pids: &HashSet<u32>,
) -> Vec<(GuardIdentityRow, u32)> {
    let Some(root) = rows.iter().find(|row| row.pid == root_pid) else {
        return Vec::new();
    };
    let mut children_by_parent: HashMap<u32, Vec<&GuardIdentityRow>> = HashMap::new();
    for row in rows {
        if row.pid == 0 || row.pid == root_pid || excluded_pids.contains(&row.pid) {
            continue;
        }
        children_by_parent.entry(row.ppid).or_default().push(row);
    }

    let mut descendants = Vec::new();
    let mut visited = HashSet::from([root_pid]);
    let mut queue = VecDeque::from([(root_pid, root.start_time_micros, 0u32)]);
    while let Some((parent_pid, parent_start_micros, parent_depth)) = queue.pop_front() {
        let Some(children) = children_by_parent.get(&parent_pid) else {
            continue;
        };
        for child in children {
            if !visited.insert(child.pid) {
                continue;
            }
            // Reject a recycled PID whose process predates its apparent parent.
            if child
                .start_time_micros
                .saturating_add(MEMORY_GUARD_START_TIME_SKEW_MICROS)
                < parent_start_micros
            {
                continue;
            }
            let depth = parent_depth.saturating_add(1);
            descendants.push(((*child).clone(), depth));
            queue.push_back((child.pid, child.start_time_micros, depth));
        }
    }
    descendants
}

#[cfg(any(target_os = "macos", test))]
fn effective_guard_pressure_level(
    kernel_pressure: Option<u32>,
    swap_usage: Option<(u64, u64)>,
) -> Option<u32> {
    let swap_pressure = swap_usage.and_then(|(swap_used, total_mem)| {
        if total_mem == 0 {
            return None;
        }
        let swap_pct = (swap_used as f64 / total_mem as f64) * 100.0;
        if swap_pct >= 175.0 {
            Some(4)
        } else if swap_pct >= 125.0 {
            Some(2)
        } else {
            None
        }
    });
    match (kernel_pressure, swap_pressure) {
        (Some(k), Some(s)) => Some(k.max(s)),
        (Some(k), None) => Some(k),
        (None, Some(s)) => Some(s),
        (None, None) => None,
    }
}

#[cfg(any(target_os = "macos", test))]
fn select_memory_guard_victims(
    candidates: &[GuardCandidate],
    pressure_level: u32,
    guard: &MemoryGuardConfig,
    previous_total_bytes: Option<u64>,
) -> Option<GuardDecision> {
    if pressure_level < 2 || guard.max_descendant_bytes == 0 {
        return None;
    }
    let total_descendant_bytes = candidates.iter().fold(0u64, |acc, candidate| {
        acc.saturating_add(candidate.footprint_bytes)
    });
    let limit_bytes = if total_descendant_bytes > guard.max_descendant_bytes {
        guard.max_descendant_bytes
    } else if pressure_level >= 4
        && guard.critical_descendant_bytes > 0
        && total_descendant_bytes > guard.critical_descendant_bytes
    {
        // Under CRITICAL below the hard cap, spare steady depth-1 workloads when another app causes
        // pressure; intervene for a single hog, an active surge, or a deep child worker burst.
        let single_hog = candidates
            .iter()
            .any(|candidate| candidate.footprint_bytes > guard.critical_descendant_bytes);
        let surging = previous_total_bytes.is_some_and(|previous| {
            total_descendant_bytes.saturating_sub(previous) >= CRITICAL_SURGE_DELTA_BYTES
        });
        let deep_worker_bytes = candidates
            .iter()
            .filter(|candidate| candidate.depth >= 2)
            .fold(0u64, |acc, candidate| {
                acc.saturating_add(candidate.footprint_bytes)
            });
        let deep_burst = deep_worker_bytes > guard.critical_descendant_bytes / 2;
        if !single_hog && !surging && !deep_burst {
            return None;
        }
        guard.critical_descendant_bytes
    } else {
        return None;
    };

    // Shed down to 80% of the limit in one pass so a multi-process burst stops immediately.
    let target_bytes = (limit_bytes / 5).saturating_mul(4);
    let mut eligible = candidates
        .iter()
        .filter(|candidate| candidate.footprint_bytes >= guard.min_victim_bytes)
        .cloned()
        .collect::<Vec<_>>();
    // If many mid-sized workers collectively breach the cap, relax the floor so they cannot dodge it.
    if eligible.is_empty() {
        let fallback_floor = FALLBACK_MIN_VICTIM_BYTES.min(guard.min_victim_bytes);
        eligible = candidates
            .iter()
            .filter(|candidate| candidate.footprint_bytes >= fallback_floor)
            .cloned()
            .collect::<Vec<_>>();
    }
    // Shed deep leaf/worker children (depth >= 2) before depth-1 agent hosts (codex/claude/agy),
    // unless a depth-1 process is itself a single runaway hog exceeding the critical limit.
    let priority_rank = |candidate: &GuardCandidate| -> u8 {
        let is_solo_hog = guard.critical_descendant_bytes > 0
            && candidate.footprint_bytes >= guard.critical_descendant_bytes;
        if candidate.depth >= 2 || is_solo_hog {
            0
        } else {
            1
        }
    };
    eligible.sort_by(|left, right| {
        priority_rank(left)
            .cmp(&priority_rank(right))
            .then_with(|| right.footprint_bytes.cmp(&left.footprint_bytes))
            .then_with(|| right.depth.cmp(&left.depth))
            .then_with(|| right.start_time_micros.cmp(&left.start_time_micros))
            .then_with(|| right.pid.cmp(&left.pid))
    });

    let mut shed_bytes = 0u64;
    let mut victims = Vec::new();
    for candidate in eligible {
        if total_descendant_bytes.saturating_sub(shed_bytes) <= target_bytes {
            break;
        }
        shed_bytes = shed_bytes.saturating_add(candidate.footprint_bytes);
        victims.push(candidate);
    }
    if victims.is_empty() {
        return None;
    }
    Some(GuardDecision {
        total_descendant_bytes,
        limit_bytes,
        victims,
    })
}

#[cfg(target_os = "macos")]
#[derive(Default)]
struct MacMemoryGuard {
    recently_killed: HashMap<(u32, i64), Instant>,
    previous_total_bytes: Option<u64>,
}

#[cfg(target_os = "macos")]
impl MacMemoryGuard {
    fn clear(&mut self) {
        self.recently_killed.clear();
        self.previous_total_bytes = None;
    }

    fn enforce(
        &mut self,
        root_pid: u32,
        external_pids: &HashSet<u32>,
        guard: &MemoryGuardConfig,
        pressure_level: u32,
        now: Instant,
    ) -> Vec<MemoryGuardKillEvent> {
        self.recently_killed.retain(|_, killed_at| {
            now.saturating_duration_since(*killed_at) < MEMORY_GUARD_RECENT_KILL_TTL
        });
        if pressure_level < 2 {
            self.clear();
            return Vec::new();
        }
        let rows = mac_process_identities::read(None)
            .into_iter()
            .filter_map(|row| {
                let pid = u32::try_from(row.pid).ok()?;
                let ppid = u32::try_from(row.ppid).ok().unwrap_or(0);
                Some(GuardIdentityRow {
                    pid,
                    ppid,
                    start_time_micros: row.start_time_micros,
                    name: truncate_utf8(row.name, MAX_PROCESS_NAME_BYTES),
                })
            })
            .collect::<Vec<_>>();
        let mut excluded = HashSet::from([std::process::id()]);
        excluded.extend(external_pids.iter().copied());
        let candidates = collect_guard_descendants(&rows, root_pid, &excluded)
            .into_iter()
            .filter(|(row, _)| {
                !self
                    .recently_killed
                    .contains_key(&(row.pid, row.start_time_micros))
            })
            .filter_map(|(row, depth)| {
                let footprint_bytes = mac_process_identities::footprint(row.pid)?;
                Some(GuardCandidate {
                    pid: row.pid,
                    ppid: row.ppid,
                    depth,
                    start_time_micros: row.start_time_micros,
                    name: row.name,
                    footprint_bytes,
                })
            })
            .collect::<Vec<_>>();
        let total_observed = candidates.iter().fold(0u64, |acc, candidate| {
            acc.saturating_add(candidate.footprint_bytes)
        });
        let previous = self.previous_total_bytes;
        self.previous_total_bytes = Some(total_observed);
        let Some(decision) =
            select_memory_guard_victims(&candidates, pressure_level, guard, previous)
        else {
            return Vec::new();
        };
        let mut events = Vec::new();
        for victim in decision.victims {
            if mac_process_identities::kill_verified(victim.pid, victim.start_time_micros) {
                self.recently_killed
                    .insert((victim.pid, victim.start_time_micros), now);
                events.push(MemoryGuardKillEvent {
                    version: PROTOCOL_VERSION,
                    event_type: "memoryGuardKill",
                    pid: victim.pid,
                    ppid: victim.ppid,
                    name: victim.name,
                    footprint_bytes: victim.footprint_bytes,
                    total_descendant_bytes: decision.total_descendant_bytes,
                    limit_bytes: decision.limit_bytes,
                    pressure_level,
                });
            }
        }
        events
    }
}

#[cfg(target_os = "macos")]
struct MacGuardShared {
    config: Option<(u32, HashSet<u32>, MemoryGuardConfig)>,
    shutdown: bool,
}

#[cfg(target_os = "macos")]
struct MacGuardController {
    shared: std::sync::Arc<std::sync::Mutex<MacGuardShared>>,
    signal: std::sync::Arc<mac_process_identities::PressureSignal>,
    watcher: Option<mac_process_identities::PressureWatcher>,
    thread: Option<thread::JoinHandle<()>>,
}

#[cfg(target_os = "macos")]
impl MacGuardController {
    fn start(writer: std::sync::Arc<std::sync::Mutex<BufWriter<io::Stdout>>>) -> Self {
        use std::sync::{Arc, Mutex};

        let shared = Arc::new(Mutex::new(MacGuardShared {
            config: None,
            shutdown: false,
        }));
        let signal = Arc::new(mac_process_identities::PressureSignal::new());
        let watcher = mac_process_identities::PressureWatcher::start(Arc::clone(&signal));
        let thread_shared = Arc::clone(&shared);
        let thread_signal = Arc::clone(&signal);
        let thread = thread::spawn(move || {
            let mut guard_state = MacMemoryGuard::default();
            let mut seen_seq = 0u64;
            let mut next_timeout: Option<Duration> = None;
            loop {
                thread_signal.wait_change(&mut seen_seq, next_timeout);
                let snapshot = {
                    let Ok(state) = thread_shared.lock() else {
                        return;
                    };
                    if state.shutdown {
                        return;
                    }
                    state.config.clone()
                };
                let Some((root_pid, external_pids, guard_cfg)) = snapshot else {
                    guard_state.clear();
                    next_timeout = None;
                    continue;
                };
                // Always re-read live kernel pressure + swap exhaustion so swap blowups are caught
                // even before XNU elevates kern.memorystatus_vm_pressure_level.
                let effective = effective_guard_pressure_level(
                    memory_pressure_level(),
                    mac_process_identities::swap_usage(),
                );
                match effective {
                    Some(level) if level >= 2 => {
                        // Terminate runaway descendants before locking stdout so telemetry backpressure cannot stall kills.
                        let events = guard_state.enforce(
                            root_pid,
                            &external_pids,
                            &guard_cfg,
                            level,
                            Instant::now(),
                        );
                        for event in events {
                            if let Ok(mut out) = writer.lock() {
                                let _ = write_event(&mut *out, &event);
                            }
                        }
                        next_timeout = Some(guard_cfg.check_interval());
                    }
                    _ => {
                        guard_state.clear();
                        next_timeout = Some(MEMORY_GUARD_IDLE_POLL_INTERVAL);
                    }
                }
            }
        });
        Self {
            shared,
            signal,
            watcher,
            thread: Some(thread),
        }
    }

    fn update_config(
        &self,
        root_pid: u32,
        external_pids: HashSet<u32>,
        memory_guard: Option<MemoryGuardConfig>,
    ) {
        if let Ok(mut state) = self.shared.lock() {
            state.config = memory_guard.map(|guard| (root_pid, external_pids, guard));
        }
        self.signal.wake();
    }

    fn update_external_processes(&self, external_pids: HashSet<u32>) {
        if let Ok(mut state) = self.shared.lock()
            && let Some((_, ref mut current_external, _)) = state.config
        {
            *current_external = external_pids;
        }
    }
}

#[cfg(target_os = "macos")]
impl Drop for MacGuardController {
    fn drop(&mut self) {
        drop(self.watcher.take());
        if let Ok(mut state) = self.shared.lock() {
            state.shutdown = true;
        }
        self.signal.wake();
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }
}

#[derive(Default)]
struct HistoryRecorder {
    snapshots: VecDeque<SnapshotEvent>,
    retained_entry_count: usize,
    retained_bytes: usize,
}

impl HistoryRecorder {
    fn record(&mut self, snapshot: &SnapshotEvent) {
        self.record_with_limits(
            snapshot,
            MAX_HISTORY_SNAPSHOTS,
            MAX_HISTORY_RETAINED_ENTRIES,
            MAX_HISTORY_RETAINED_BYTES,
        );
    }

    fn record_with_limits(
        &mut self,
        snapshot: &SnapshotEvent,
        max_snapshots: usize,
        max_retained_entries: usize,
        max_retained_bytes: usize,
    ) {
        let clock_moved_backward = self
            .snapshots
            .back()
            .is_some_and(|previous| previous.sampled_at_unix_ms > snapshot.sampled_at_unix_ms);
        let mut retained = snapshot.clone();
        retained.request_id = None;
        self.retained_entry_count = self
            .retained_entry_count
            .saturating_add(retained.retained_entry_count());
        self.retained_bytes = self
            .retained_bytes
            .saturating_add(retained.estimated_history_bytes());
        self.snapshots.push_back(retained);
        self.trim_to_limits(
            snapshot.sampled_at_unix_ms,
            max_snapshots,
            max_retained_entries,
            max_retained_bytes,
            clock_moved_backward,
        );
    }

    fn trim_to_limits(
        &mut self,
        now_ms: u64,
        max_snapshots: usize,
        max_retained_entries: usize,
        max_retained_bytes: usize,
        clock_moved_backward: bool,
    ) {
        if clock_moved_backward {
            let mut future_entry_count = 0usize;
            let mut future_bytes = 0usize;
            self.snapshots.retain(|snapshot| {
                let keep = snapshot.sampled_at_unix_ms <= now_ms;
                if !keep {
                    future_entry_count =
                        future_entry_count.saturating_add(snapshot.retained_entry_count());
                    future_bytes = future_bytes.saturating_add(snapshot.estimated_history_bytes());
                }
                keep
            });
            self.retained_entry_count =
                self.retained_entry_count.saturating_sub(future_entry_count);
            self.retained_bytes = self.retained_bytes.saturating_sub(future_bytes);
        }

        while self.snapshots.front().is_some_and(|snapshot| {
            snapshot.sampled_at_unix_ms < now_ms.saturating_sub(HISTORY_RETENTION_MS)
                || self.snapshots.len() > max_snapshots
                || self.retained_entry_count > max_retained_entries
                || self.retained_bytes > max_retained_bytes
        }) {
            if let Some(removed) = self.snapshots.pop_front() {
                self.retained_entry_count = self
                    .retained_entry_count
                    .saturating_sub(removed.retained_entry_count());
                self.retained_bytes = self
                    .retained_bytes
                    .saturating_sub(removed.estimated_history_bytes());
            }
        }
    }

    fn read(&self, window_ms: u64, now_ms: u64) -> Vec<SnapshotEvent> {
        let started_at_ms = now_ms.saturating_sub(window_ms.min(HISTORY_RETENTION_MS));
        self.snapshots
            .iter()
            .filter(|snapshot| {
                snapshot.sampled_at_unix_ms >= started_at_ms
                    && snapshot.sampled_at_unix_ms <= now_ms
            })
            .cloned()
            .collect()
    }
}

struct Discovery {
    external_processes: Vec<ExternalProcess>,
    tracked: HashSet<u32>,
    scanned_process_count: usize,
}

struct Collector {
    system: System,
    sequence: u64,
    cpu_baseline_refreshed_at: Option<Instant>,
}

impl Collector {
    fn new() -> Self {
        Self {
            system: System::new(),
            sequence: 0,
            cpu_baseline_refreshed_at: None,
        }
    }

    fn prime_cpu_usage(&mut self, config: &CollectorConfig) {
        self.discover(config);
    }

    fn discover(&mut self, config: &CollectorConfig) -> Discovery {
        let (rows, scanned_process_count) = self.discovery_rows(config);
        let start_time_ms_by_pid = rows
            .iter()
            .map(|(pid, _, start_time_ms)| (*pid, *start_time_ms))
            .collect::<HashMap<_, _>>();
        let external_processes = config
            .external_processes
            .iter()
            .filter_map(|(pid, expected_start_time_ms)| {
                let actual_start_time_ms = *start_time_ms_by_pid.get(pid)?;
                matches_external_identity(actual_start_time_ms, *expected_start_time_ms).then_some(
                    ExternalProcess {
                        pid: *pid,
                        start_time_ms: Some(actual_start_time_ms),
                    },
                )
            })
            .collect::<Vec<_>>();
        let mut roots = external_processes
            .iter()
            .map(|process| process.pid)
            .collect::<HashSet<_>>();
        roots.insert(config.root_pid);
        let tracked = select_tracked_pids(&rows, &roots);
        #[cfg(target_os = "windows")]
        self.refresh_tracked_cpu(&tracked);
        self.cpu_baseline_refreshed_at = Some(Instant::now());
        Discovery {
            external_processes,
            tracked,
            scanned_process_count,
        }
    }

    #[cfg(not(target_os = "windows"))]
    fn discovery_rows(&mut self, _config: &CollectorConfig) -> (Vec<(u32, u32, u64)>, usize) {
        self.system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            process_discovery_refresh_kind(),
        );
        let rows = self
            .system
            .processes()
            .iter()
            .map(|(pid, process)| {
                let pid = pid.as_u32();
                let ppid = process.parent().map(Pid::as_u32).unwrap_or(0);
                (pid, ppid, process.start_time().saturating_mul(1_000))
            })
            .collect::<Vec<_>>();
        let scanned_process_count = rows.len();
        (rows, scanned_process_count)
    }

    // sysinfo opens every process it lists with PROCESS_VM_READ, which anti-cheat
    // software flags. List with Toolhelp instead and open only possible T3 descendants.
    #[cfg(target_os = "windows")]
    fn discovery_rows(&mut self, config: &CollectorConfig) -> (Vec<(u32, u32, u64)>, usize) {
        let listed = windows_processes::list();
        let parent_rows = listed
            .iter()
            .map(|process| (process.pid, process.ppid, 0))
            .collect::<Vec<_>>();
        let mut candidate_roots = config
            .external_processes
            .keys()
            .copied()
            .collect::<HashSet<_>>();
        candidate_roots.insert(config.root_pid);
        // With equal start times every descendant is a candidate.
        let candidates = select_tracked_pids(&parent_rows, &candidate_roots);
        let rows = parent_rows
            .into_iter()
            .filter(|(pid, _, _)| candidates.contains(pid))
            .map(|(pid, ppid, _)| {
                let start_time = windows_processes::start_time(pid).unwrap_or(0);
                (pid, ppid, start_time.saturating_mul(1_000))
            })
            .collect::<Vec<_>>();
        (rows, listed.len())
    }

    // CPU usage needs a baseline per process, so the long-lived System holds the
    // tracked tree only. A live process that left the tree is dropped by starting over.
    #[cfg(target_os = "windows")]
    fn refresh_tracked_cpu(&mut self, tracked: &HashSet<u32>) {
        let mut keep = tracked
            .iter()
            .copied()
            .map(Pid::from_u32)
            .collect::<HashSet<_>>();
        keep.insert(Pid::from_u32(std::process::id()));
        let held = self
            .system
            .processes()
            .keys()
            .copied()
            .chain(keep.iter().copied())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect::<Vec<_>>();
        self.system.refresh_processes_specifics(
            ProcessesToUpdate::Some(&held),
            true,
            process_discovery_refresh_kind(),
        );
        if self
            .system
            .processes()
            .keys()
            .any(|pid| !keep.contains(pid))
        {
            self.system = System::new();
            let keep = keep.into_iter().collect::<Vec<_>>();
            self.system.refresh_processes_specifics(
                ProcessesToUpdate::Some(&keep),
                true,
                process_discovery_refresh_kind(),
            );
        }
    }

    // Terminal polling asks for this every second while a shell is open. On
    // Linux one read of /proc/<pid>/stat has everything; sysinfo also opens
    // /proc/<pid>/status and builds a full record per process, ~3x the CPU.
    #[cfg(target_os = "linux")]
    fn process_table(&self) -> Vec<ProcessTableEntry> {
        use std::io::Read;

        let Ok(entries) = std::fs::read_dir("/proc") else {
            return Vec::new();
        };
        let mut buffer = Vec::with_capacity(512);
        let mut processes = entries
            .filter_map(|entry| {
                let entry = entry.ok()?;
                let pid = entry.file_name().to_str()?.parse::<u32>().ok()?;
                buffer.clear();
                std::fs::File::open(entry.path().join("stat"))
                    .ok()?
                    .read_to_end(&mut buffer)
                    .ok()?;
                let (name, ppid) = parse_proc_stat(&buffer)?;
                Some(ProcessTableEntry { pid, ppid, name })
            })
            .collect::<Vec<_>>();
        processes.sort_by_key(|process| process.pid);
        processes
    }

    #[cfg(target_os = "windows")]
    fn process_table(&self) -> Vec<ProcessTableEntry> {
        let mut processes = windows_processes::list()
            .into_iter()
            // Kernel idle PID 0 would fail the server's positive-PID event schema.
            .filter(|process| process.pid != 0)
            .map(|process| ProcessTableEntry {
                pid: process.pid,
                ppid: process.ppid,
                name: truncate_utf8(process.name, MAX_PROCESS_NAME_BYTES),
            })
            .collect::<Vec<_>>();
        processes.sort_by_key(|process| process.pid);
        processes
    }

    #[cfg(not(any(target_os = "linux", target_os = "windows")))]
    fn process_table(&self) -> Vec<ProcessTableEntry> {
        // A separate System preserves snapshot CPU baselines.
        let mut process_table_system = System::new();
        process_table_system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().without_tasks(),
        );
        let mut processes = process_table_system
            .processes()
            .iter()
            .filter_map(|(pid, process)| {
                let pid = pid.as_u32();
                // Kernel idle PID 0 would fail the server's positive-PID event schema.
                if pid == 0 {
                    return None;
                }
                Some(ProcessTableEntry {
                    pid,
                    ppid: process.parent().map(Pid::as_u32).unwrap_or(0),
                    name: truncate_utf8(
                        process.name().to_string_lossy().into_owned(),
                        MAX_PROCESS_NAME_BYTES,
                    ),
                })
            })
            .collect::<Vec<_>>();
        processes.sort_by_key(|process| process.pid);
        processes
    }

    fn sample(&mut self, config: &CollectorConfig, request_id: Option<String>) -> SnapshotEvent {
        if let Some(delay) =
            remaining_cpu_measurement_delay(self.cpu_baseline_refreshed_at.take(), Instant::now())
        {
            thread::sleep(delay);
        }
        let collection_started = Instant::now();
        let Discovery {
            external_processes,
            tracked,
            scanned_process_count,
        } = self.discover(config);
        let tracked_process_count = tracked.len();
        let process_details = if TWO_STAGE_PROCESS_REFRESH && !tracked.is_empty() {
            let monitor_pid = Pid::from_u32(std::process::id());
            let mut detail_pids = tracked
                .iter()
                .copied()
                .map(Pid::from_u32)
                .collect::<Vec<_>>();
            if !tracked.contains(&monitor_pid.as_u32()) {
                detail_pids.push(monitor_pid);
            }
            // Detail fields need no baseline. Drop command data and OS handles after each sample.
            let mut details = System::new();
            details.refresh_processes_specifics(
                ProcessesToUpdate::Some(&detail_pids),
                true,
                process_refresh_kind().without_cpu(),
            );
            // This process cannot be replaced during collection. Its start time
            // exposes any boot-epoch shift between the two System instances.
            let start_time_offset = self.system.process(monitor_pid).and_then(|process| {
                details.process(monitor_pid).map(|detail| {
                    i128::from(detail.start_time()) - i128::from(process.start_time())
                })
            });
            Some((details, start_time_offset))
        } else {
            None
        };
        let sample_details = process_details
            .as_ref()
            .map_or(&self.system, |(details, _)| details);
        let start_time_offset = process_details
            .as_ref()
            .map_or(Some(0), |(_, offset)| *offset);
        let mut processes = tracked
            .into_iter()
            .filter_map(|pid| {
                let process = self.system.process(Pid::from_u32(pid))?;
                let details = sample_details.process(Pid::from_u32(pid))?;
                if !matches_process_start_time(
                    process.start_time(),
                    details.start_time(),
                    start_time_offset?,
                ) {
                    return None;
                }
                let disk_usage = details.disk_usage();
                let name = truncate_utf8(
                    process.name().to_string_lossy().into_owned(),
                    MAX_PROCESS_NAME_BYTES,
                );
                // Derive labels here so snapshots and history never hold command lines.
                let command = script_provider(&name, details.cmd())
                    .map_or_else(|| name.clone(), str::to_owned);
                let electron_role = electron_role(details.cmd());

                Some(ProcessSample {
                    pid,
                    ppid: process.parent().map(Pid::as_u32).unwrap_or(0),
                    start_time_ms: process.start_time().saturating_mul(1_000),
                    run_time_ms: process.run_time().saturating_mul(1_000),
                    name,
                    command,
                    electron_role,
                    status: truncate_utf8(
                        format!("{:?}", process.status()),
                        MAX_PROCESS_STATUS_BYTES,
                    ),
                    cpu_percent: process.cpu_usage(),
                    cpu_time_ms: process.accumulated_cpu_time(),
                    resident_bytes: details.memory(),
                    virtual_bytes: details.virtual_memory(),
                    io_read_bytes: disk_usage.total_read_bytes,
                    io_write_bytes: disk_usage.total_written_bytes,
                    io_semantics: io_semantics(),
                })
            })
            .collect::<Vec<_>>();
        drop(process_details);
        processes.sort_by_key(|process| process.pid);
        self.sequence = self.sequence.saturating_add(1);

        SnapshotEvent {
            version: PROTOCOL_VERSION,
            event_type: "snapshot",
            sequence: self.sequence,
            sampled_at_unix_ms: unix_time_ms(),
            collection_duration_micros: collection_started.elapsed().as_micros() as u64,
            scanned_process_count,
            retained_process_count: processes.len(),
            inaccessible_process_count: inaccessible_process_count(
                tracked_process_count,
                processes.len(),
            ),
            request_id,
            external_processes,
            processes,
        }
    }
}

#[cfg(target_os = "windows")]
mod windows_processes {
    use windows::Win32::Foundation::{CloseHandle, FILETIME};
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
        TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    pub struct ListedProcess {
        pub pid: u32,
        pub ppid: u32,
        pub name: String,
    }

    pub fn list() -> Vec<ListedProcess> {
        let mut processes = Vec::new();
        let Ok(snapshot) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else {
            return processes;
        };
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut next = unsafe { Process32FirstW(snapshot, &mut entry) };
        while next.is_ok() {
            let name_len = entry
                .szExeFile
                .iter()
                .position(|&unit| unit == 0)
                .unwrap_or(entry.szExeFile.len());
            processes.push(ListedProcess {
                pid: entry.th32ProcessID,
                ppid: entry.th32ParentProcessID,
                name: String::from_utf16_lossy(&entry.szExeFile[..name_len]),
            });
            next = unsafe { Process32NextW(snapshot, &mut entry) };
        }
        let _ = unsafe { CloseHandle(snapshot) };
        processes
    }

    /// Seconds since the Unix epoch, computed as sysinfo's `Process::start_time` is.
    pub fn start_time(pid: u32) -> Option<u64> {
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
        let mut creation = FILETIME::default();
        let mut exit = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        let times =
            unsafe { GetProcessTimes(handle, &mut creation, &mut exit, &mut kernel, &mut user) };
        let _ = unsafe { CloseHandle(handle) };
        times.ok()?;
        let ticks = (u64::from(creation.dwHighDateTime) << 32) | u64::from(creation.dwLowDateTime);
        (ticks / 10_000_000).checked_sub(11_644_473_600)
    }
}

// Keep CPU baselines separate. Even a metadata refresh resets Linux process times.
fn process_discovery_refresh_kind() -> ProcessRefreshKind {
    if TWO_STAGE_PROCESS_REFRESH {
        ProcessRefreshKind::nothing().with_cpu().without_tasks()
    } else {
        process_refresh_kind()
    }
}

fn process_refresh_kind() -> ProcessRefreshKind {
    ProcessRefreshKind::nothing()
        .with_memory()
        .with_cpu()
        .with_disk_usage()
        .with_cmd(UpdateKind::Always)
        .without_tasks()
}

fn script_provider(name: &str, args: &[std::ffi::OsString]) -> Option<&'static str> {
    let name = name.to_ascii_lowercase();
    if !matches!(
        name.strip_suffix(".exe").unwrap_or(&name),
        "node" | "bun" | "deno"
    ) {
        return None;
    }
    let args = args
        .iter()
        .map(|arg| arg.to_string_lossy().to_ascii_lowercase())
        .collect::<Vec<_>>();
    [
        "codex",
        "claude",
        "cursor",
        "opencode",
        "grok",
        "antigravity",
    ]
    .into_iter()
    .find(|provider| {
        args.iter().any(|arg| {
            arg.contains(*provider) || (*provider == "antigravity" && arg.contains("gemini"))
        })
    })
}

fn electron_role(args: &[std::ffi::OsString]) -> Option<ElectronRole> {
    let has = |flag| {
        args.iter()
            .any(|arg| arg.as_encoded_bytes().eq_ignore_ascii_case(flag))
    };
    if has(b"--type=renderer") {
        Some(ElectronRole::Renderer)
    } else if has(b"--type=gpu-process") {
        Some(ElectronRole::Gpu)
    } else {
        None
    }
}

/// Name and parent pid from `/proc/<pid>/stat`: `pid (comm) state ppid ...`.
/// The name may itself contain spaces and parentheses, so it ends at the last `)`.
#[cfg(any(target_os = "linux", test))]
fn parse_proc_stat(stat: &[u8]) -> Option<(String, u32)> {
    let open = stat.iter().position(|&byte| byte == b'(')?;
    let close = stat.iter().rposition(|&byte| byte == b')')?;
    let name = stat.get(open + 1..close)?;
    let mut fields = stat.get(close + 1..)?.split(|&byte| byte == b' ');
    fields.next()?;
    fields.next()?;
    let ppid = std::str::from_utf8(fields.next()?).ok()?.parse().ok()?;
    let name = truncate_utf8(
        String::from_utf8_lossy(name).into_owned(),
        MAX_PROCESS_NAME_BYTES,
    );
    Some((name, ppid))
}

fn inaccessible_process_count(selected: usize, materialized: usize) -> usize {
    selected.saturating_sub(materialized)
}

fn matches_process_start_time(discovered: u64, detail: u64, epoch_offset: i128) -> bool {
    i128::from(detail) - epoch_offset == i128::from(discovered)
}

fn remaining_cpu_measurement_delay(
    baseline_refreshed_at: Option<Instant>,
    now: Instant,
) -> Option<Duration> {
    baseline_refreshed_at
        .and_then(|baseline| MINIMUM_CPU_UPDATE_INTERVAL.checked_sub(now.duration_since(baseline)))
        .filter(|delay| !delay.is_zero())
}

fn matches_external_identity(
    actual_start_time_ms: u64,
    expected_start_time_ms: Option<u64>,
) -> bool {
    // Match sysinfo's whole-second precision without admitting reused PIDs from adjacent seconds.
    expected_start_time_ms.is_none_or(|expected| {
        actual_start_time_ms == expected - (expected % PROCESS_START_TIME_PRECISION_MS)
    })
}

fn select_tracked_pids(rows: &[(u32, u32, u64)], roots: &HashSet<u32>) -> HashSet<u32> {
    let mut children_by_parent = HashMap::<u32, Vec<(u32, u64)>>::new();
    let mut start_time_by_pid = HashMap::<u32, u64>::new();
    for (pid, ppid, start_time_ms) in rows {
        children_by_parent
            .entry(*ppid)
            .or_default()
            .push((*pid, *start_time_ms));
        start_time_by_pid.insert(*pid, *start_time_ms);
    }

    let mut tracked = HashSet::new();
    let mut visited_identities = HashSet::new();
    let mut queue = roots
        .iter()
        .filter_map(|pid| {
            start_time_by_pid
                .get(pid)
                .map(|start_time_ms| (*pid, *start_time_ms))
        })
        .collect::<VecDeque<_>>();

    while let Some((pid, start_time_ms)) = queue.pop_front() {
        if !visited_identities.insert((pid, start_time_ms)) {
            continue;
        }
        tracked.insert(pid);
        if let Some(children) = children_by_parent.get(&pid) {
            queue.extend(
                children
                    .iter()
                    .copied()
                    .filter(|(_, child_start_time_ms)| *child_start_time_ms >= start_time_ms),
            );
        }
    }

    tracked
}

fn truncate_utf8(mut value: String, max_bytes: usize) -> String {
    if value.len() <= max_bytes {
        return value;
    }
    let mut boundary = max_bytes;
    while !value.is_char_boundary(boundary) {
        boundary = boundary.saturating_sub(1);
    }
    value.truncate(boundary);
    value
}

fn io_semantics() -> IoSemantics {
    if cfg!(target_os = "windows") {
        IoSemantics::AllIo
    } else {
        IoSemantics::Storage
    }
}

fn unix_time_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn clamp_sample_interval(sample_interval_ms: u64) -> Option<Duration> {
    (sample_interval_ms > 0).then(|| {
        Duration::from_millis(
            sample_interval_ms.clamp(MIN_SAMPLE_INTERVAL_MS, MAX_SAMPLE_INTERVAL_MS),
        )
    })
}

fn spawn_input_reader() -> Receiver<Input> {
    let (sender, receiver) = mpsc::sync_channel(INPUT_QUEUE_CAPACITY);
    thread::spawn(move || {
        let stdin = io::stdin();
        for line in stdin.lock().lines() {
            let line = match line {
                Ok(line) => line,
                Err(error) => {
                    let _ = sender.send(Input::Invalid(format!(
                        "failed reading command stream: {error}"
                    )));
                    return;
                }
            };
            if line.trim().is_empty() {
                continue;
            }
            match serde_json::from_str::<Command>(&line) {
                Ok(command) => {
                    if sender.send(Input::Command(command)).is_err() {
                        return;
                    }
                }
                Err(error) => {
                    if sender
                        .send(Input::Invalid(format!("invalid command: {error}")))
                        .is_err()
                    {
                        return;
                    }
                }
            }
        }
    });
    receiver
}

fn sample_now_deadline(
    current: Option<Instant>,
    interval: Option<Duration>,
    now: Instant,
) -> Option<Instant> {
    current.or_else(|| interval.map(|duration| now + duration))
}

// A syscall, not a spawned `sysctl`: under memory pressure a new process may not start at all.
#[cfg(target_os = "macos")]
fn memory_pressure_level() -> Option<u32> {
    use std::ffi::{c_char, c_int, c_void};
    unsafe extern "C" {
        fn sysctlbyname(
            name: *const c_char,
            oldp: *mut c_void,
            oldlenp: *mut usize,
            newp: *mut c_void,
            newlen: usize,
        ) -> c_int;
    }
    let mut level: c_int = 0;
    let mut size = std::mem::size_of::<c_int>();
    // SAFETY: the name is NUL-terminated and `level` is an int buffer of `size` bytes.
    let status = unsafe {
        sysctlbyname(
            c"kern.memorystatus_vm_pressure_level".as_ptr(),
            (&raw mut level).cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    (status == 0 && level > 0).then_some(level as u32)
}

#[cfg(not(target_os = "macos"))]
fn memory_pressure_level() -> Option<u32> {
    None
}

fn write_event<T: Serialize>(writer: &mut impl Write, event: &T) -> io::Result<()> {
    serde_json::to_writer(&mut *writer, event)?;
    writer.write_all(b"\n")?;
    writer.flush()
}

fn write_event_locked<T: Serialize>(
    writer: &std::sync::Mutex<BufWriter<io::Stdout>>,
    event: &T,
) -> io::Result<()> {
    let mut locked = writer
        .lock()
        .map_err(|_| io::Error::other("stdout lock poisoned"))?;
    write_event(&mut *locked, event)
}

fn write_error_locked(
    writer: &std::sync::Mutex<BufWriter<io::Stdout>>,
    code: &'static str,
    message: impl Into<String>,
    recoverable: bool,
) -> io::Result<()> {
    write_event_locked(
        writer,
        &ErrorEvent {
            version: PROTOCOL_VERSION,
            event_type: "error",
            code,
            message: message.into(),
            recoverable,
        },
    )
}

fn write_history_locked(
    writer: &std::sync::Mutex<BufWriter<io::Stdout>>,
    request_id: &str,
    snapshots: &[SnapshotEvent],
) -> io::Result<()> {
    if snapshots.is_empty() {
        return write_event_locked(
            writer,
            &HistoryChunkEvent {
                version: PROTOCOL_VERSION,
                event_type: "historyChunk",
                request_id,
                done: true,
                snapshots,
            },
        );
    }

    let chunk_count = snapshots.len().div_ceil(HISTORY_CHUNK_SNAPSHOTS);
    for (index, chunk) in snapshots.chunks(HISTORY_CHUNK_SNAPSHOTS).enumerate() {
        write_event_locked(
            writer,
            &HistoryChunkEvent {
                version: PROTOCOL_VERSION,
                event_type: "historyChunk",
                request_id,
                done: index + 1 == chunk_count,
                snapshots: chunk,
            },
        )?;
    }
    Ok(())
}

fn main() -> io::Result<()> {
    let writer = std::sync::Arc::new(std::sync::Mutex::new(BufWriter::new(io::stdout())));
    write_event_locked(
        &writer,
        &HelloEvent {
            version: PROTOCOL_VERSION,
            event_type: "hello",
            sidecar_version: env!("CARGO_PKG_VERSION"),
            sidecar_pid: std::process::id(),
            platform: std::env::consts::OS,
            arch: std::env::consts::ARCH,
            capabilities: Capabilities {
                cumulative_cpu_time: true,
                current_cpu_percent: true,
                resident_memory: true,
                virtual_memory: true,
                io_bytes: true,
                process_start_time: true,
                process_tree: true,
                process_identities: cfg!(target_os = "macos"),
                process_footprints: cfg!(target_os = "macos"),
            },
        },
    )?;

    let receiver = spawn_input_reader();
    #[cfg(target_os = "macos")]
    let mac_guard = MacGuardController::start(std::sync::Arc::clone(&writer));
    let mut collector = Collector::new();
    let mut history = HistoryRecorder::default();
    let mut config: Option<CollectorConfig> = None;
    let mut next_sample_at: Option<Instant> = None;
    let mut streaming_enabled = false;

    loop {
        if next_sample_at.is_some_and(|deadline| deadline <= Instant::now()) {
            if let Some(current) = config.as_ref() {
                if let Some(interval) = current.sample_interval {
                    let event = collector.sample(current, None);
                    history.record(&event);
                    if streaming_enabled {
                        write_event_locked(&writer, &event)?;
                    }
                    next_sample_at = Some(Instant::now() + interval);
                } else {
                    next_sample_at = None;
                }
            } else {
                next_sample_at = None;
            }
            continue;
        }

        let timeout = next_sample_at
            .map(|deadline| deadline.saturating_duration_since(Instant::now()))
            .unwrap_or(Duration::from_secs(60));

        match receiver.recv_timeout(timeout) {
            Ok(Input::Invalid(message)) => {
                write_error_locked(&writer, "invalid-command", message, true)?;
            }
            Ok(Input::Command(command)) => {
                if command.version() != PROTOCOL_VERSION {
                    write_error_locked(
                        &writer,
                        "protocol-mismatch",
                        format!(
                            "unsupported protocol version {}; expected {PROTOCOL_VERSION}",
                            command.version()
                        ),
                        false,
                    )?;
                    continue;
                }

                match command {
                    Command::Configure {
                        root_pid,
                        sample_interval_ms,
                        external_processes,
                        memory_guard: configured_guard,
                        ..
                    } => {
                        let sample_interval = clamp_sample_interval(sample_interval_ms);
                        let external_map: HashMap<u32, Option<u64>> = external_processes
                            .into_iter()
                            .map(|process| (process.pid, process.start_time_ms))
                            .collect();
                        #[cfg(target_os = "macos")]
                        mac_guard.update_config(
                            root_pid,
                            external_map.keys().copied().collect(),
                            configured_guard,
                        );
                        #[cfg(not(target_os = "macos"))]
                        let _ = configured_guard;
                        config = Some(CollectorConfig {
                            root_pid,
                            sample_interval,
                            external_processes: external_map,
                        });
                        if let Some(current) = config.as_ref() {
                            collector.prime_cpu_usage(current);
                        }
                        next_sample_at = sample_interval.map(|_| Instant::now());
                    }
                    Command::SetExternalProcesses { processes, .. } => {
                        if let Some(current) = config.as_mut() {
                            current.external_processes = processes
                                .into_iter()
                                .map(|process| (process.pid, process.start_time_ms))
                                .collect();
                            #[cfg(target_os = "macos")]
                            mac_guard.update_external_processes(
                                current.external_processes.keys().copied().collect(),
                            );
                        } else {
                            write_error_locked(
                                &writer,
                                "not-configured",
                                "configure must be sent before external processes",
                                true,
                            )?;
                        }
                    }
                    Command::SetSampleInterval {
                        sample_interval_ms, ..
                    } => {
                        if let Some(current) = config.as_mut() {
                            current.sample_interval = clamp_sample_interval(sample_interval_ms);
                            next_sample_at = current
                                .sample_interval
                                .map(|interval| Instant::now() + interval);
                        } else {
                            write_error_locked(
                                &writer,
                                "not-configured",
                                "configure must be sent before changing the sample interval",
                                true,
                            )?;
                        }
                    }
                    Command::SetStreaming { enabled, .. } => {
                        streaming_enabled = enabled;
                    }
                    Command::SampleNow { request_id, .. } => {
                        if let Some(current) = config.as_ref() {
                            let event = collector.sample(current, Some(request_id));
                            history.record(&event);
                            write_event_locked(&writer, &event)?;
                            next_sample_at = sample_now_deadline(
                                next_sample_at,
                                current.sample_interval,
                                Instant::now(),
                            );
                        } else {
                            write_error_locked(
                                &writer,
                                "not-configured",
                                "configure must be sent before sampling",
                                true,
                            )?;
                        }
                    }
                    #[cfg(target_os = "macos")]
                    Command::ProcessTable {
                        identities: true,
                        footprints,
                        request_id,
                        ..
                    } => {
                        write_event_locked(
                            &writer,
                            &ProcessTableEvent {
                                version: PROTOCOL_VERSION,
                                event_type: "processTable",
                                request_id: &request_id,
                                processes: if footprints {
                                    config.as_ref().map_or_else(Vec::new, |c| {
                                        mac_process_identities::read(Some(c))
                                    })
                                } else {
                                    mac_process_identities::read(None)
                                },
                            },
                        )?;
                    }
                    Command::ProcessTable { request_id, .. } => {
                        let event = ProcessTableEvent {
                            version: PROTOCOL_VERSION,
                            event_type: "processTable",
                            request_id: &request_id,
                            processes: collector.process_table(),
                        };
                        write_event_locked(&writer, &event)?;
                    }
                    Command::ReadHistory {
                        request_id,
                        window_ms,
                        ..
                    } => {
                        if config.is_some() {
                            let snapshots = history.read(window_ms, unix_time_ms());
                            write_history_locked(&writer, &request_id, &snapshots)?;
                        } else {
                            write_error_locked(
                                &writer,
                                "not-configured",
                                "configure must be sent before reading history",
                                true,
                            )?;
                        }
                    }
                    Command::MemoryPressure { request_id, .. } => {
                        write_event_locked(
                            &writer,
                            &MemoryPressureEvent {
                                version: PROTOCOL_VERSION,
                                event_type: "memoryPressure",
                                request_id: &request_id,
                                level: memory_pressure_level(),
                            },
                        )?;
                    }
                    Command::Shutdown { .. } => return Ok(()),
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_memory_pressure_level_only_on_macos() {
        let command: Command = serde_json::from_str(
            r#"{"version":3,"type":"memoryPressure","requestId":"pressure-1"}"#,
        )
        .unwrap();
        assert!(
            matches!(command, Command::MemoryPressure { ref request_id, .. } if request_id == "pressure-1")
        );

        let level = memory_pressure_level();
        if cfg!(target_os = "macos") {
            assert!(
                matches!(level, Some(1 | 2 | 4)),
                "unexpected level {level:?}"
            );
        } else {
            assert_eq!(level, None);
        }
    }

    #[test]
    fn selects_roots_and_all_descendants() {
        let rows = vec![
            (10, 1, 1_000),
            (11, 10, 1_100),
            (12, 11, 1_200),
            (20, 1, 2_000),
            (21, 20, 2_100),
            (30, 99, 3_000),
        ];
        let tracked = select_tracked_pids(&rows, &HashSet::from([10, 20]));

        assert_eq!(tracked, HashSet::from([10, 11, 12, 20, 21]));
    }

    #[test]
    fn rejects_descendants_older_than_a_reused_parent_pid() {
        let rows = vec![
            (20, 1, 5_000),
            (21, 20, 4_000),
            (22, 20, 5_100),
            (23, 21, 5_200),
        ];
        let tracked = select_tracked_pids(&rows, &HashSet::from([20]));

        assert_eq!(tracked, HashSet::from([20, 22]));
    }

    #[test]
    fn ignores_missing_roots() {
        let rows = vec![(10, 1, 1_000), (11, 10, 1_100)];
        let tracked = select_tracked_pids(&rows, &HashSet::from([99]));

        assert!(tracked.is_empty());
    }

    #[test]
    fn validates_external_process_start_identity() {
        for (actual, expected, matches) in [
            (10_000, None, true),
            (10_000, Some(10_000), true),
            (10_000, Some(10_999), true),
            (10_000, Some(11_000), false),
            (10_000, Some(9_999), false),
            (0, Some(999), true),
            (0, Some(1_000), false),
            (u64::MAX, None, true),
            (u64::MAX, Some(u64::MAX), false),
        ] {
            assert_eq!(matches_external_identity(actual, expected), matches);
        }
    }

    #[test]
    fn loads_details_when_an_existing_process_becomes_selected() {
        let mut collector = Collector::new();
        let mut config = CollectorConfig {
            root_pid: u32::MAX,
            sample_interval: None,
            external_processes: HashMap::new(),
        };
        assert!(collector.sample(&config, None).processes.is_empty());

        config.root_pid = std::process::id();
        let snapshot = collector.sample(&config, None);
        let process = snapshot
            .processes
            .iter()
            .find(|process| process.pid == config.root_pid)
            .expect("selected process");

        assert!(!process.name.is_empty());
        assert_eq!(process.command, process.name);
        assert!(process.resident_bytes > 0);
        assert!(process.cpu_percent.is_finite());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_holds_no_process_outside_the_tracked_tree() {
        let mut collector = Collector::new();
        let config = CollectorConfig {
            root_pid: u32::MAX,
            sample_interval: None,
            external_processes: HashMap::new(),
        };
        let snapshot = collector.sample(&config, None);
        let own_pid = std::process::id();

        assert!(snapshot.scanned_process_count > 1);
        assert_eq!(
            collector
                .system
                .processes()
                .keys()
                .copied()
                .collect::<Vec<_>>(),
            vec![Pid::from_u32(own_pid)]
        );
        assert!(
            collector
                .process_table()
                .iter()
                .any(|process| process.pid == own_pid && process.ppid != 0)
        );
    }

    #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
    #[test]
    fn keeps_command_lines_and_memory_out_of_the_discovery_table() {
        let mut collector = Collector::new();
        let mut config = CollectorConfig {
            root_pid: u32::MAX,
            sample_interval: None,
            external_processes: HashMap::new(),
        };
        assert!(collector.sample(&config, None).processes.is_empty());

        let pid = Pid::from_u32(std::process::id());
        let unselected = collector.system.process(pid).expect("discovered process");
        assert!(unselected.cmd().is_empty());
        assert_eq!(unselected.memory(), 0);
        assert_eq!(unselected.virtual_memory(), 0);

        config.external_processes = [
            (pid.as_u32(), Some(0)),
            (u32::MAX, None),
            (pid.as_u32(), None),
        ]
        .into_iter()
        .collect();
        let snapshot = collector.sample(&config, None);
        let selected = snapshot
            .processes
            .iter()
            .find(|process| process.pid == pid.as_u32())
            .expect("external process details");
        assert!(!selected.command.is_empty());
        assert!(selected.resident_bytes > 0);
        assert!(selected.start_time_ms > 0);
        assert_eq!(
            snapshot
                .external_processes
                .iter()
                .map(|process| (process.pid, process.start_time_ms))
                .collect::<Vec<_>>(),
            vec![(pid.as_u32(), Some(selected.start_time_ms))],
        );

        config.root_pid = pid.as_u32();
        config.external_processes.insert(pid.as_u32(), Some(0));
        let snapshot = collector.sample(&config, None);
        assert!(snapshot.external_processes.is_empty());
        assert_eq!(
            snapshot
                .processes
                .iter()
                .filter(|process| process.pid == pid.as_u32())
                .count(),
            1,
        );

        let retained = collector
            .system
            .process(pid)
            .expect("retained CPU baseline");
        assert!(retained.cmd().is_empty());
        assert_eq!(retained.memory(), 0);
        assert_eq!(retained.virtual_memory(), 0);
    }

    #[test]
    fn accepts_clock_shifts_without_accepting_reused_process_starts() {
        assert!(matches_process_start_time(10_000, 13_600, 3_600));
        assert!(!matches_process_start_time(10_000, 13_601, 3_600));
        assert!(matches_process_start_time(10_000, 6_400, -3_600));
        assert!(!matches_process_start_time(10_000, 6_401, -3_600));
        assert!(matches_process_start_time(10_000, 10_000, 0));
        assert!(!matches_process_start_time(10_000, 10_001, 0));
    }

    #[test]
    fn decodes_protocol_commands() {
        let configure = serde_json::from_str::<Command>(
            r#"{"version":3,"type":"configure","rootPid":42,"sampleIntervalMs":1000,"externalProcesses":[{"pid":7}]}"#,
        )
        .expect("configure command");

        match configure {
            Command::Configure {
                root_pid,
                sample_interval_ms,
                external_processes,
                ..
            } => {
                assert_eq!(root_pid, 42);
                assert_eq!(sample_interval_ms, 1_000);
                assert_eq!(external_processes[0].pid, 7);
                assert_eq!(external_processes[0].start_time_ms, None);
            }
            _ => panic!("unexpected command"),
        }

        let read_history = serde_json::from_str::<Command>(
            r#"{"version":3,"type":"readHistory","requestId":"history-1","windowMs":60000}"#,
        )
        .expect("read history command");
        assert!(matches!(
            read_history,
            Command::ReadHistory {
                request_id,
                window_ms: 60_000,
                ..
            } if request_id == "history-1"
        ));

        let process_table = serde_json::from_str::<Command>(
            r#"{"version":3,"type":"processTable","requestId":"processes-1"}"#,
        )
        .expect("process table command");
        assert!(matches!(
            process_table,
            Command::ProcessTable { request_id, .. } if request_id == "processes-1"
        ));
    }

    #[test]
    fn clamps_sample_interval() {
        assert_eq!(clamp_sample_interval(0), None);
        assert_eq!(clamp_sample_interval(1), Some(Duration::from_millis(250)));
        assert_eq!(
            clamp_sample_interval(100_000),
            Some(Duration::from_millis(60_000))
        );
    }

    #[test]
    fn counts_selected_processes_that_could_not_be_materialized() {
        assert_eq!(inaccessible_process_count(5, 3), 2);
        assert_eq!(inaccessible_process_count(3, 5), 0);
    }

    #[test]
    fn waits_for_a_cpu_measurement_window_after_priming() {
        let baseline = Instant::now();

        assert_eq!(
            remaining_cpu_measurement_delay(Some(baseline), baseline),
            Some(MINIMUM_CPU_UPDATE_INTERVAL)
        );
        assert_eq!(
            remaining_cpu_measurement_delay(Some(baseline), baseline + MINIMUM_CPU_UPDATE_INTERVAL),
            None
        );
        assert_eq!(remaining_cpu_measurement_delay(None, baseline), None);
    }

    #[test]
    fn retains_bounded_history_without_request_ids() {
        let mut history = HistoryRecorder::default();
        for sequence in 0..=MAX_HISTORY_SNAPSHOTS {
            history.record(&SnapshotEvent {
                version: PROTOCOL_VERSION,
                event_type: "snapshot",
                sequence: sequence as u64,
                sampled_at_unix_ms: sequence as u64 * 1_000,
                collection_duration_micros: 1,
                scanned_process_count: 0,
                retained_process_count: 0,
                inaccessible_process_count: 0,
                request_id: Some("request".to_owned()),
                external_processes: vec![ExternalProcess {
                    pid: 7,
                    start_time_ms: Some(1_000),
                }],
                processes: Vec::new(),
            });
        }

        assert_eq!(history.snapshots.len(), MAX_HISTORY_SNAPSHOTS);
        assert!(
            history
                .snapshots
                .iter()
                .all(|snapshot| snapshot.request_id.is_none())
        );
        assert!(history.snapshots.iter().all(|snapshot| {
            snapshot.external_processes.len() == 1
                && snapshot.external_processes[0].pid == 7
                && snapshot.external_processes[0].start_time_ms == Some(1_000)
        }));
        assert_eq!(
            history
                .read(10_000, MAX_HISTORY_SNAPSHOTS as u64 * 1_000)
                .len(),
            11
        );
    }

    #[test]
    fn excludes_and_trims_future_history_after_the_clock_moves_backward() {
        let mut history = HistoryRecorder::default();
        let snapshot = SnapshotEvent {
            version: PROTOCOL_VERSION,
            event_type: "snapshot",
            sequence: 1,
            sampled_at_unix_ms: 2_000,
            collection_duration_micros: 1,
            scanned_process_count: 0,
            retained_process_count: 0,
            inaccessible_process_count: 0,
            request_id: None,
            external_processes: Vec::new(),
            processes: Vec::new(),
        };
        history.record(&snapshot);

        assert!(history.read(0, 1_000).is_empty());

        history.record(&SnapshotEvent {
            sequence: 2,
            sampled_at_unix_ms: 1_000,
            ..snapshot
        });
        assert_eq!(history.snapshots.len(), 1);
        assert_eq!(
            history.snapshots.front().map(|entry| entry.sequence),
            Some(2)
        );
    }

    #[test]
    fn bounds_history_by_estimated_process_bytes() {
        let mut history = HistoryRecorder::default();
        let command = "x".repeat(128);
        let process = ProcessSample {
            pid: 1,
            ppid: 0,
            start_time_ms: 0,
            run_time_ms: 0,
            name: "process".to_owned(),
            command,
            electron_role: None,
            status: "Run".to_owned(),
            cpu_percent: 0.0,
            cpu_time_ms: 0,
            resident_bytes: 0,
            virtual_bytes: 0,
            io_read_bytes: 0,
            io_write_bytes: 0,
            io_semantics: IoSemantics::Storage,
        };
        let snapshot_bytes =
            std::mem::size_of::<SnapshotEvent>() + process.estimated_history_bytes();
        for sequence in 0..3 {
            history.record_with_limits(
                &SnapshotEvent {
                    version: PROTOCOL_VERSION,
                    event_type: "snapshot",
                    sequence,
                    sampled_at_unix_ms: sequence * 1_000,
                    collection_duration_micros: 1,
                    scanned_process_count: 1,
                    retained_process_count: 1,
                    inaccessible_process_count: 0,
                    request_id: None,
                    external_processes: Vec::new(),
                    processes: vec![ProcessSample {
                        pid: sequence as u32 + 1,
                        start_time_ms: sequence * 1_000,
                        ..process.clone()
                    }],
                },
                3,
                3,
                snapshot_bytes * 2,
            );
        }

        assert!(history.retained_bytes <= snapshot_bytes * 2);
        assert_eq!(history.snapshots.len(), 2);
        assert_eq!(
            history.snapshots.front().map(|snapshot| snapshot.sequence),
            Some(1)
        );
    }

    #[test]
    fn counts_external_processes_toward_history_limits() {
        let mut history = HistoryRecorder::default();
        let external_processes = (1..=128)
            .map(|pid| ExternalProcess {
                pid,
                start_time_ms: Some(u64::from(pid) * 1_000),
            })
            .collect::<Vec<_>>();
        let snapshot = SnapshotEvent {
            version: PROTOCOL_VERSION,
            event_type: "snapshot",
            sequence: 0,
            sampled_at_unix_ms: 0,
            collection_duration_micros: 1,
            scanned_process_count: 0,
            retained_process_count: 0,
            inaccessible_process_count: 0,
            request_id: None,
            external_processes,
            processes: Vec::new(),
        };
        let snapshot_bytes = snapshot.estimated_history_bytes();
        let snapshot_entries = snapshot.retained_entry_count();

        for sequence in 0..3 {
            history.record_with_limits(
                &SnapshotEvent {
                    sequence,
                    sampled_at_unix_ms: sequence * 1_000,
                    ..snapshot.clone()
                },
                3,
                snapshot_entries * 2,
                snapshot_bytes * 2,
            );
        }

        assert_eq!(history.retained_entry_count, snapshot_entries * 2);
        assert!(history.retained_bytes <= snapshot_bytes * 2);
        assert_eq!(history.snapshots.len(), 2);
        assert_eq!(
            history.snapshots.front().map(|snapshot| snapshot.sequence),
            Some(1)
        );
    }

    #[test]
    fn truncates_process_strings_at_utf8_boundaries() {
        let value = "é".repeat(MAX_PROCESS_NAME_BYTES);
        let truncated = truncate_utf8(value, MAX_PROCESS_NAME_BYTES - 1);

        assert!(truncated.len() < MAX_PROCESS_NAME_BYTES);
        assert!(truncated.is_char_boundary(truncated.len()));
    }

    #[test]
    fn parses_proc_stat_names_with_spaces_and_parentheses() {
        assert_eq!(
            parse_proc_stat(b"4242 (tmux: server) S 1 4242 4242 0 -1 4194560 3101"),
            Some(("tmux: server".to_owned(), 1))
        );
        assert_eq!(
            parse_proc_stat(b"77 (a) b (c)) R 4242 77 77 34816 77 4194304"),
            Some(("a) b (c)".to_owned(), 4242))
        );
        assert_eq!(parse_proc_stat(b"77 (truncated"), None);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn linux_process_table_reports_own_process_like_sysinfo() {
        let collector = Collector::new();
        let mut system = System::new();
        system.refresh_processes_specifics(
            ProcessesToUpdate::All,
            true,
            ProcessRefreshKind::nothing().without_tasks(),
        );
        let own_pid = std::process::id();
        let table = collector.process_table();
        let own = table
            .iter()
            .find(|process| process.pid == own_pid)
            .expect("own process");
        let expected = system
            .process(Pid::from_u32(own_pid))
            .expect("sysinfo own process");
        assert_eq!(own.ppid, expected.parent().map(Pid::as_u32).unwrap_or(0));
        assert_eq!(own.name, expected.name().to_string_lossy());
        assert!(table.windows(2).all(|pair| pair[0].pid < pair[1].pid));
    }

    #[test]
    fn refreshes_commands_without_enumerating_linux_tasks() {
        let refresh_kind = process_refresh_kind();

        assert_eq!(refresh_kind.cmd(), UpdateKind::Always);
        assert!(!refresh_kind.tasks());
        assert!(refresh_kind.cpu());
        assert!(refresh_kind.memory());
        assert!(refresh_kind.disk_usage());
    }

    #[test]
    fn recognizes_fixed_labels_for_script_providers_and_electron_processes() {
        let args = [
            "node",
            "/opt/node_modules/@anthropic-ai/claude-code/cli.js",
            "--type=renderer",
            "--label=example",
        ]
        .map(std::ffi::OsString::from);

        assert_eq!(script_provider("node.exe", &args), Some("claude"));
        assert_eq!(script_provider("sh", &args), None);
        assert!(matches!(electron_role(&args), Some(ElectronRole::Renderer)));
    }

    #[test]
    fn sample_now_does_not_postpone_an_existing_periodic_deadline() {
        let now = Instant::now();
        let deadline = now + Duration::from_secs(1);

        assert_eq!(
            sample_now_deadline(
                Some(deadline),
                Some(Duration::from_secs(5)),
                now + Duration::from_millis(100)
            ),
            Some(deadline)
        );
    }

    #[test]
    fn guard_descendants_exclude_root_excluded_pids_and_reused_pids() {
        let rows = vec![
            GuardIdentityRow {
                pid: 100,
                ppid: 1,
                start_time_micros: 10_000_000,
                name: "server".into(),
            },
            GuardIdentityRow {
                pid: 101,
                ppid: 100,
                start_time_micros: 11_000_000,
                name: "monitor".into(),
            },
            GuardIdentityRow {
                pid: 102,
                ppid: 100,
                start_time_micros: 12_000_000,
                name: "claude".into(),
            },
            GuardIdentityRow {
                pid: 103,
                ppid: 102,
                start_time_micros: 13_000_000,
                name: "git".into(),
            },
            GuardIdentityRow {
                pid: 104,
                ppid: 100,
                start_time_micros: 1_000_000,
                name: "reused".into(),
            },
            GuardIdentityRow {
                pid: 105,
                ppid: 101,
                start_time_micros: 14_000_000,
                name: "under-monitor".into(),
            },
            GuardIdentityRow {
                pid: 200,
                ppid: 1,
                start_time_micros: 12_000_000,
                name: "electron".into(),
            },
            GuardIdentityRow {
                pid: 201,
                ppid: 200,
                start_time_micros: 13_000_000,
                name: "renderer".into(),
            },
        ];
        let descendants = collect_guard_descendants(&rows, 100, &HashSet::from([101, 200]));
        let summary = descendants
            .into_iter()
            .map(|(row, depth)| (row.pid, depth))
            .collect::<Vec<_>>();
        assert_eq!(summary, vec![(102, 1), (103, 2)]);
    }

    #[test]
    fn guard_selects_heaviest_deep_victims_under_pressure_and_spares_steady_builds() {
        let gib = 1024u64 * 1024 * 1024;
        let mib = 1024u64 * 1024;
        let guard = MemoryGuardConfig {
            max_descendant_bytes: 20 * gib,
            critical_descendant_bytes: 12 * gib,
            min_victim_bytes: 512 * mib,
            check_interval_ms: 500,
        };
        let burst = vec![
            GuardCandidate {
                pid: 10,
                ppid: 1,
                depth: 1,
                start_time_micros: 100,
                name: "claude".into(),
                footprint_bytes: 200 * mib,
            },
            GuardCandidate {
                pid: 11,
                ppid: 10,
                depth: 2,
                start_time_micros: 200,
                name: "git".into(),
                footprint_bytes: 9 * gib,
            },
            GuardCandidate {
                pid: 12,
                ppid: 10,
                depth: 2,
                start_time_micros: 201,
                name: "git".into(),
                footprint_bytes: 8 * gib,
            },
            GuardCandidate {
                pid: 13,
                ppid: 10,
                depth: 2,
                start_time_micros: 202,
                name: "git".into(),
                footprint_bytes: 7 * gib,
            },
            GuardCandidate {
                pid: 14,
                ppid: 10,
                depth: 2,
                start_time_micros: 203,
                name: "git".into(),
                footprint_bytes: 6 * gib,
            },
        ];

        // Normal pressure never triggers kills.
        assert_eq!(select_memory_guard_victims(&burst, 1, &guard, None), None);

        // Above hard cap (30.2 GiB > 20 GiB): sheds 9 GiB + 8 GiB -> 13.2 GiB <= 16 GiB, sparing claude.
        let warn = select_memory_guard_victims(&burst, 2, &guard, None).expect("warn decision");
        assert_eq!(warn.limit_bytes, 20 * gib);
        assert_eq!(
            warn.victims.iter().map(|v| v.pid).collect::<Vec<_>>(),
            vec![11, 12]
        );
        assert!(warn.victims.iter().all(|v| v.pid != 10));

        // Steady legitimate build (8 GiB + 4.5 GiB = 12.5 GiB) under CRITICAL caused by another app is spared.
        let steady_build = vec![
            GuardCandidate {
                pid: 20,
                ppid: 1,
                depth: 1,
                start_time_micros: 100,
                name: "cargo".into(),
                footprint_bytes: 8 * gib,
            },
            GuardCandidate {
                pid: 21,
                ppid: 1,
                depth: 1,
                start_time_micros: 100,
                name: "claude".into(),
                footprint_bytes: 4 * gib + 512 * mib,
            },
        ];
        assert_eq!(
            select_memory_guard_victims(&steady_build, 4, &guard, Some(12 * gib + 512 * mib)),
            None
        );

        // Active surge (+1 GiB) above 12 GiB under CRITICAL terminates the heaviest runaway process.
        let surging = select_memory_guard_victims(&steady_build, 4, &guard, Some(11 * gib))
            .expect("surge decision");
        assert_eq!(surging.limit_bytes, 12 * gib);
        assert_eq!(
            surging.victims.iter().map(|v| v.pid).collect::<Vec<_>>(),
            vec![20]
        );

        // Single process exceeding 50% RAM on its own under CRITICAL is terminated immediately.
        let single_hog = vec![GuardCandidate {
            pid: 30,
            ppid: 1,
            depth: 2,
            start_time_micros: 200,
            name: "git".into(),
            footprint_bytes: 13 * gib,
        }];
        let hog_decision =
            select_memory_guard_victims(&single_hog, 4, &guard, None).expect("single hog");
        assert_eq!(
            hog_decision
                .victims
                .iter()
                .map(|v| v.pid)
                .collect::<Vec<_>>(),
            vec![30]
        );

        // Many mid-sized workers below 512 MiB still get shed via fallback floor when over hard cap.
        let workers = (0..48u32)
            .map(|idx| GuardCandidate {
                pid: 100 + idx,
                ppid: 10,
                depth: 2,
                start_time_micros: 300 + i64::from(idx),
                name: "worker".into(),
                footprint_bytes: 480 * mib,
            })
            .collect::<Vec<_>>();
        let swarm = select_memory_guard_victims(&workers, 2, &guard, None).expect("worker swarm");
        assert!(!swarm.victims.is_empty());

        // Swap exhaustion synthesizes WARN (125% RAM) and CRITICAL (175% RAM) so normal heavy
        // swap (e.g. 12-24 GiB on a 24 GiB Mac) never interrupts legitimate work.
        assert_eq!(effective_guard_pressure_level(Some(1), Some((18 * gib, 24 * gib))), Some(1));
        assert_eq!(effective_guard_pressure_level(Some(1), Some((30 * gib, 24 * gib))), Some(2));
        assert_eq!(effective_guard_pressure_level(Some(1), Some((42 * gib, 24 * gib))), Some(4));

        // Child worker swarm (depth >= 2) triggers immediately on first CRITICAL tick AND sheds
        // depth-2 workers before killing a heavier depth-1 agent host (codex).
        let child_burst = vec![
            GuardCandidate {
                pid: 200,
                ppid: 1,
                depth: 1,
                start_time_micros: 100,
                name: "codex".into(),
                footprint_bytes: 3 * gib,
            },
            GuardCandidate {
                pid: 201,
                ppid: 200,
                depth: 2,
                start_time_micros: 200,
                name: "node".into(),
                footprint_bytes: 2 * gib,
            },
            GuardCandidate {
                pid: 202,
                ppid: 200,
                depth: 2,
                start_time_micros: 201,
                name: "node".into(),
                footprint_bytes: 2 * gib,
            },
            GuardCandidate {
                pid: 203,
                ppid: 200,
                depth: 2,
                start_time_micros: 202,
                name: "node".into(),
                footprint_bytes: 2 * gib,
            },
            GuardCandidate {
                pid: 204,
                ppid: 200,
                depth: 2,
                start_time_micros: 203,
                name: "node".into(),
                footprint_bytes: 2 * gib,
            },
            GuardCandidate {
                pid: 205,
                ppid: 200,
                depth: 2,
                start_time_micros: 204,
                name: "node".into(),
                footprint_bytes: 2 * gib,
            },
        ];
        let child_decision = select_memory_guard_victims(&child_burst, 4, &guard, None)
            .expect("first-tick deep child burst decision");
        assert!(
            child_decision.victims.iter().all(|v| v.pid != 200),
            "depth-1 codex host must be spared while depth-2 node workers satisfy reclaim target"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_guard_reads_footprint_and_kills_only_matching_start_time() {
        use std::process::Command;

        let mut child = Command::new("/bin/sleep")
            .arg("60")
            .spawn()
            .expect("spawn sleep");
        let child_pid = child.id();
        let identity = mac_process_identities::read(None)
            .into_iter()
            .find(|row| row.pid == child_pid as i32)
            .expect("child identity");
        assert!(mac_process_identities::footprint(child_pid).is_some_and(|bytes| bytes > 0));
        // Wrong start time must refuse to signal the child.
        assert!(!mac_process_identities::kill_verified(
            child_pid,
            identity.start_time_micros.saturating_sub(1),
        ));
        assert!(child.try_wait().expect("try_wait").is_none());
        // Exact start time terminates the child immediately.
        assert!(mac_process_identities::kill_verified(
            child_pid,
            identity.start_time_micros,
        ));
        let status = child.wait().expect("wait child");
        assert!(!status.success());
    }
}
