//! Zero-spawn process-tree RAM & CPU sampler for `metricScope == App`.

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use crate::render::{MetricLine, MetricStatus};

const SAMPLE_INTERVAL: Duration = Duration::from_secs(1);

#[derive(Debug, Clone, PartialEq)]
pub struct AppSnapshot {
    pub pid_count: usize,
    pub memory_bytes: u64,
    pub memory_percent: f64,
    pub cpu_percent: Option<f64>,
}

#[derive(Default)]
pub struct AppMetricsSampler {
    root_pid: u32,
    last_sample_at: Option<Instant>,
    last_cpu_ns: Option<u64>,
    snapshot: Option<AppSnapshot>,
    cached_pids: Vec<u32>,
    cached_pids_root: u32,
    cached_pids_at: Option<Instant>,
}

impl AppMetricsSampler {
    pub fn reset(&mut self) {
        self.root_pid = 0;
        self.last_sample_at = None;
        self.last_cpu_ns = None;
        self.snapshot = None;
        self.cached_pids.clear();
        self.cached_pids_root = 0;
        self.cached_pids_at = None;
    }

    #[cfg(target_os = "linux")]
    pub fn deadline(&self) -> Option<Instant> {
        self.last_sample_at.map(|at| at + SAMPLE_INTERVAL)
    }

    /// Returns cached descendant PIDs for `root_pid`, refreshing at most once per second.
    pub fn cached_descendants(&mut self, root_pid: u32) -> &[u32] {
        if root_pid == 0 {
            self.cached_pids.clear();
            self.cached_pids_root = 0;
            self.cached_pids_at = None;
            return &self.cached_pids;
        }
        let now = Instant::now();
        let stale = self.cached_pids_root != root_pid
            || self
                .cached_pids_at
                .is_none_or(|at| now.duration_since(at) >= SAMPLE_INTERVAL);
        if stale {
            self.cached_pids = descendant_pids(root_pid);
            self.cached_pids_root = root_pid;
            self.cached_pids_at = Some(now);
        }
        &self.cached_pids
    }

    /// Samples the process tree at most once per second.
    /// Returns `true` if the displayed snapshot values changed.
    pub fn update(&mut self, root_pid: u32) -> bool {
        let prev_key = self.display_key();
        let _ = self.sample(root_pid);
        self.display_key() != prev_key
    }

    fn display_key(&self) -> Option<(u64, Option<i64>)> {
        self.snapshot.as_ref().map(|snap| {
            let cpu_tenth = snap.cpu_percent.map(|v| (v * 10.0).round() as i64);
            (snap.memory_bytes / (1024 * 1024), cpu_tenth)
        })
    }

    pub fn sample(&mut self, root_pid: u32) -> Option<&AppSnapshot> {
        if root_pid == 0 {
            self.reset();
            return None;
        }
        let now = Instant::now();
        let root_changed = self.root_pid != root_pid;
        let due = root_changed
            || self
                .last_sample_at
                .is_none_or(|at| now.duration_since(at) >= SAMPLE_INTERVAL);
        if !due {
            return self.snapshot.as_ref();
        }

        let wall_delta_ns = if root_changed {
            self.last_cpu_ns = None;
            None
        } else {
            self.last_sample_at
                .and_then(|at| u64::try_from(now.duration_since(at).as_nanos()).ok())
        };

        let pids = descendant_pids(root_pid);
        let mut total_mem: u64 = 0;
        let mut any_mem = false;
        let mut total_cpu_ns: u64 = 0;
        let mut any_cpu = false;

        for &pid in &pids {
            if let Some(bytes) = process_memory_bytes(pid) {
                total_mem = total_mem.saturating_add(bytes);
                any_mem = true;
            }
            if let Some(cpu_ns) = process_cpu_time_ns(pid) {
                total_cpu_ns = total_cpu_ns.saturating_add(cpu_ns);
                any_cpu = true;
            }
        }

        let cpu_percent = if any_cpu {
            let pct = match (self.last_cpu_ns, wall_delta_ns) {
                (Some(prev_ns), Some(delta_wall_ns)) if delta_wall_ns > 0 => {
                    let delta_cpu_ns = total_cpu_ns.saturating_sub(prev_ns);
                    compute_cpu_percent(delta_cpu_ns, delta_wall_ns, logical_cpus())
                }
                _ => None,
            };
            self.last_cpu_ns = Some(total_cpu_ns);
            pct
        } else {
            self.last_cpu_ns = None;
            None
        };

        let total = total_memory();
        let memory_bytes = if any_mem { total_mem } else { 0 };
        let memory_percent = if any_mem && total > 0 {
            (memory_bytes as f64 / total as f64 * 100.0).clamp(0.0, 100.0)
        } else {
            0.0
        };

        self.root_pid = root_pid;
        self.last_sample_at = Some(now);
        self.cached_pids = pids;
        self.cached_pids_root = root_pid;
        self.cached_pids_at = Some(now);
        self.snapshot = Some(AppSnapshot {
            pid_count: self.cached_pids.len(),
            memory_bytes,
            memory_percent,
            cpu_percent,
        });
        self.snapshot.as_ref()
    }

    /// Applies app-scoped RAM (`memory`, `memoryUsed`) and CPU (`cpu`) readings.
    /// Hardware-only metrics (`temperature`, `power`, `network`, `displayHz`, `gpu`, `fps`)
    /// are never modified.
    pub fn apply(&mut self, root_pid: u32, lines: &mut [MetricLine]) {
        let total = total_memory();
        let snap = self.sample(root_pid);
        let mem_bytes = snap.map(|s| s.memory_bytes).filter(|_| snap.is_some());
        let cpu_pct = snap.and_then(|s| s.cpu_percent);
        for line in lines.iter_mut() {
            match line.metric.as_deref() {
                Some("memory" | "memoryUsed") => set_memory_reading(line, mem_bytes, total),
                Some("cpu") => set_cpu_reading(line, cpu_pct),
                _ => {}
            }
        }
    }
}

pub(crate) fn is_scoped_line(line: &MetricLine) -> bool {
    matches!(line.metric.as_deref(), Some("memory" | "memoryUsed" | "cpu"))
}

/// Pure BFS descendant collector over `(pid, ppid)` pairs.
/// Handles cycles safely and always includes `root_pid` when non-zero.
pub(crate) fn collect_descendants(root_pid: u32, pairs: &[(u32, u32)]) -> Vec<u32> {
    if root_pid == 0 {
        return Vec::new();
    }
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for &(pid, ppid) in pairs {
        if pid != 0 && ppid != 0 && pid != ppid {
            children.entry(ppid).or_default().push(pid);
        }
    }
    let mut result = Vec::new();
    let mut visited = HashSet::new();
    let mut queue = VecDeque::new();
    visited.insert(root_pid);
    queue.push_back(root_pid);
    while let Some(current) = queue.pop_front() {
        result.push(current);
        if let Some(kids) = children.get(&current) {
            for &kid in kids {
                if visited.insert(kid) {
                    queue.push_back(kid);
                }
            }
        }
    }
    result
}

/// Computes CPU usage percentage normalized to total logical CPU cores, clamped to `0.0..=100.0`.
pub(crate) fn compute_cpu_percent(
    delta_cpu_ns: u64,
    delta_wall_ns: u64,
    logical_cpus: usize,
) -> Option<f64> {
    if delta_wall_ns == 0 || logical_cpus == 0 {
        return None;
    }
    let capacity_ns = delta_wall_ns as f64 * logical_cpus as f64;
    let pct = (delta_cpu_ns as f64 / capacity_ns) * 100.0;
    pct.is_finite().then(|| pct.clamp(0.0, 100.0))
}

fn set_memory_reading(line: &mut MetricLine, bytes: Option<u64>, total: u64) {
    const MIB: u64 = 1024 * 1024;
    const GIB: u64 = 1024 * MIB;

    let percentage = bytes
        .filter(|_| total > 0)
        .map(|b| (b as f64 / total as f64 * 100.0).clamp(0.0, 100.0));
    let (value, unit) = if line.metric.as_deref() == Some("memory") {
        (
            percentage.map_or_else(|| "--".to_owned(), |v| format!("{v:.1}")),
            "%",
        )
    } else {
        match bytes {
            Some(b) if b < GIB => (format!("{:.0}", b as f64 / MIB as f64), "MB"),
            Some(b) => (format!("{:.1}", b as f64 / GIB as f64), "GB"),
            None => ("--".to_owned(), "GB"),
        }
    };
    line.status = Some(match percentage {
        Some(pct) => MetricStatus::infer(Some("memory"), &line.label, &pct.to_string(), "%"),
        None => MetricStatus::infer(line.metric.as_deref(), &line.label, &value, unit),
    });
    line.value = value;
    line.unit = unit.to_owned();
}

fn set_cpu_reading(line: &mut MetricLine, percent: Option<f64>) {
    match percent {
        Some(pct) if pct.is_finite() => {
            let clamped = pct.clamp(0.0, 100.0);
            line.value = format!("{clamped:.0}");
            line.unit = "%".to_owned();
            line.status = Some(MetricStatus::infer(Some("cpu"), &line.label, &line.value, "%"));
        }
        _ => {
            line.value = "--".to_owned();
            line.unit = "%".to_owned();
            line.status = Some(MetricStatus::Unknown);
        }
    }
}

pub fn descendant_pids(root_pid: u32) -> Vec<u32> {
    if root_pid == 0 {
        return Vec::new();
    }
    let pairs = list_process_pairs();
    if pairs.is_empty() {
        return vec![root_pid];
    }
    collect_descendants(root_pid, &pairs)
}

#[cfg(target_os = "macos")]
fn list_process_pairs() -> Vec<(u32, u32)> {
    // First query required count of PIDs.
    let estimated = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    if estimated <= 0 {
        return Vec::new();
    }
    let capacity = (estimated as usize).saturating_add(64);
    let mut pids: Vec<libc::pid_t> = vec![0; capacity];
    let byte_len = (pids.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int;
    let count = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), byte_len) };
    if count <= 0 {
        return Vec::new();
    }
    let valid_count = (count as usize).min(pids.len());
    let mut pairs = Vec::with_capacity(valid_count);
    for &pid in &pids[..valid_count] {
        if pid <= 0 {
            continue;
        }
        let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::uninit();
        let expected = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        let ret = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDTBSDINFO,
                0,
                info.as_mut_ptr().cast(),
                expected,
            )
        };
        if ret == expected {
            let ppid = unsafe { info.assume_init().pbi_ppid };
            if let Ok(pid_u32) = u32::try_from(pid) {
                pairs.push((pid_u32, ppid));
            }
        }
    }
    pairs
}

#[cfg(target_os = "macos")]
fn mach_timebase() -> (u64, u64) {
    static TIMEBASE: OnceLock<(u64, u64)> = OnceLock::new();
    *TIMEBASE.get_or_init(|| {
        #[repr(C)]
        struct MachTimebaseInfo {
            numer: u32,
            denom: u32,
        }
        extern "C" {
            fn mach_timebase_info(info: *mut MachTimebaseInfo) -> i32;
        }
        let mut info = MachTimebaseInfo { numer: 1, denom: 1 };
        let kr = unsafe { mach_timebase_info(&raw mut info) };
        if kr == 0 && info.denom > 0 {
            (u64::from(info.numer), u64::from(info.denom))
        } else {
            (1, 1)
        }
    })
}

#[cfg(target_os = "macos")]
fn process_memory_bytes(pid: u32) -> Option<u64> {
    let pid = libc::pid_t::try_from(pid).ok()?;
    let mut usage = std::mem::MaybeUninit::<libc::rusage_info_v2>::uninit();
    let result =
        unsafe { libc::proc_pid_rusage(pid, libc::RUSAGE_INFO_V2, usage.as_mut_ptr().cast()) };
    (result == 0).then(|| unsafe { usage.assume_init().ri_phys_footprint })
}

#[cfg(target_os = "macos")]
fn process_cpu_time_ns(pid: u32) -> Option<u64> {
    let pid = libc::pid_t::try_from(pid).ok()?;
    let mut info = std::mem::MaybeUninit::<libc::proc_taskinfo>::uninit();
    let expected = std::mem::size_of::<libc::proc_taskinfo>() as libc::c_int;
    let ret = unsafe {
        libc::proc_pidinfo(
            pid,
            libc::PROC_PIDTASKINFO,
            0,
            info.as_mut_ptr().cast(),
            expected,
        )
    };
    if ret != expected {
        return None;
    }
    let task = unsafe { info.assume_init() };
    let total_ticks = task.pti_total_user.saturating_add(task.pti_total_system);
    let (numer, denom) = mach_timebase();
    let ns = (u128::from(total_ticks) * u128::from(numer)) / u128::from(denom.max(1));
    u64::try_from(ns).ok()
}

#[cfg(target_os = "linux")]
fn parse_linux_stat(stat: &str) -> Option<(u32, u64)> {
    let rparen = stat.rfind(')')?;
    let fields: Vec<&str> = stat.get(rparen + 1..)?.split_ascii_whitespace().collect();
    // After ')': 0=state, 1=ppid, ..., 11=utime, 12=stime
    let ppid = fields.get(1)?.parse::<u32>().ok()?;
    let utime = fields.get(11)?.parse::<u64>().ok()?;
    let stime = fields.get(12)?.parse::<u64>().ok()?;
    Some((ppid, utime.saturating_add(stime)))
}

#[cfg(target_os = "linux")]
fn list_process_pairs() -> Vec<(u32, u32)> {
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return Vec::new();
    };
    let mut pairs = Vec::new();
    for entry in entries.flatten() {
        let Some(pid) = entry
            .file_name()
            .to_str()
            .and_then(|s| s.parse::<u32>().ok())
        else {
            continue;
        };
        if let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) {
            if let Some((ppid, _)) = parse_linux_stat(&stat) {
                pairs.push((pid, ppid));
            }
        }
    }
    pairs
}

#[cfg(target_os = "linux")]
fn process_memory_bytes(pid: u32) -> Option<u64> {
    if let Ok(rollup) = std::fs::read_to_string(format!("/proc/{pid}/smaps_rollup")) {
        if let Some(bytes) = rollup.lines().find_map(|line| {
            let value = line.strip_prefix("Pss:")?;
            value
                .split_ascii_whitespace()
                .next()?
                .parse::<u64>()
                .ok()?
                .checked_mul(1024)
        }) {
            return Some(bytes);
        }
    }
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    status.lines().find_map(|line| {
        let value = line.strip_prefix("VmRSS:")?;
        value
            .split_ascii_whitespace()
            .next()?
            .parse::<u64>()
            .ok()?
            .checked_mul(1024)
    })
}

#[cfg(target_os = "linux")]
fn process_cpu_time_ns(pid: u32) -> Option<u64> {
    static CLK_TCK: OnceLock<u64> = OnceLock::new();
    let hz = *CLK_TCK.get_or_init(|| {
        let ticks = unsafe { libc::sysconf(libc::_SC_CLK_TCK) };
        u64::try_from(ticks).unwrap_or(100).max(1)
    });
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let (_, total_ticks) = parse_linux_stat(&stat)?;
    let ns = (u128::from(total_ticks) * 1_000_000_000u128) / u128::from(hz);
    u64::try_from(ns).ok()
}

#[cfg(windows)]
fn list_process_pairs() -> Vec<(u32, u32)> {
    use windows_sys::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    #[repr(C)]
    struct ProcessEntry32W {
        dw_size: u32,
        cnt_usage: u32,
        th32_process_id: u32,
        th32_default_heap_id: usize,
        th32_module_id: u32,
        cnt_threads: u32,
        th32_parent_process_id: u32,
        pc_pri_class_base: i32,
        dw_flags: u32,
        sz_exe_file: [u16; 260],
    }
    extern "system" {
        fn CreateToolhelp32Snapshot(dw_flags: u32, th32_process_id: u32) -> HANDLE;
        fn Process32FirstW(h_snapshot: HANDLE, lppe: *mut ProcessEntry32W) -> i32;
        fn Process32NextW(h_snapshot: HANDLE, lppe: *mut ProcessEntry32W) -> i32;
    }

    let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snap == INVALID_HANDLE_VALUE || snap.is_null() {
        return Vec::new();
    }
    let mut entry = ProcessEntry32W {
        dw_size: std::mem::size_of::<ProcessEntry32W>() as u32,
        cnt_usage: 0,
        th32_process_id: 0,
        th32_default_heap_id: 0,
        th32_module_id: 0,
        cnt_threads: 0,
        th32_parent_process_id: 0,
        pc_pri_class_base: 0,
        dw_flags: 0,
        sz_exe_file: [0; 260],
    };
    let mut pairs = Vec::new();
    if unsafe { Process32FirstW(snap, &raw mut entry) } != 0 {
        loop {
            pairs.push((entry.th32_process_id, entry.th32_parent_process_id));
            if unsafe { Process32NextW(snap, &raw mut entry) } == 0 {
                break;
            }
        }
    }
    unsafe { CloseHandle(snap) };
    pairs
}

#[cfg(windows)]
fn process_memory_bytes(pid: u32) -> Option<u64> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::ProcessStatus::{
        K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if process.is_null() {
        return None;
    }
    let mut counters = PROCESS_MEMORY_COUNTERS_EX {
        cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
        ..Default::default()
    };
    let success = unsafe {
        K32GetProcessMemoryInfo(process, (&raw mut counters).cast(), counters.cb)
    };
    unsafe { CloseHandle(process) };
    (success != 0).then(|| {
        if counters.PrivateUsage > 0 {
            counters.PrivateUsage as u64
        } else {
            counters.WorkingSetSize as u64
        }
    })
}

#[cfg(windows)]
fn process_cpu_time_ns(pid: u32) -> Option<u64> {
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME};
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if process.is_null() {
        return None;
    }
    let mut creation = FILETIME::default();
    let mut exit = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    let ok = unsafe {
        GetProcessTimes(
            process,
            &raw mut creation,
            &raw mut exit,
            &raw mut kernel,
            &raw mut user,
        )
    };
    unsafe { CloseHandle(process) };
    if ok == 0 {
        return None;
    }
    let to_u64 = |ft: FILETIME| ((u64::from(ft.dwHighDateTime)) << 32) | u64::from(ft.dwLowDateTime);
    let total_100ns = to_u64(kernel).saturating_add(to_u64(user));
    total_100ns.checked_mul(100)
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn list_process_pairs() -> Vec<(u32, u32)> {
    Vec::new()
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn process_memory_bytes(_pid: u32) -> Option<u64> {
    None
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn process_cpu_time_ns(_pid: u32) -> Option<u64> {
    None
}

pub(crate) fn total_memory() -> u64 {
    static TOTAL: OnceLock<u64> = OnceLock::new();
    *TOTAL.get_or_init(system_memory)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn system_memory() -> u64 {
    unsafe {
        let pages = libc::sysconf(libc::_SC_PHYS_PAGES);
        let page_size = libc::sysconf(libc::_SC_PAGESIZE);
        u64::try_from(pages)
            .unwrap_or(0)
            .saturating_mul(u64::try_from(page_size).unwrap_or(0))
    }
}

#[cfg(windows)]
fn system_memory() -> u64 {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut status = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    if unsafe { GlobalMemoryStatusEx(&raw mut status) } != 0 {
        status.ullTotalPhys
    } else {
        0
    }
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn system_memory() -> u64 {
    0
}

fn logical_cpus() -> usize {
    static CPUS: OnceLock<usize> = OnceLock::new();
    *CPUS.get_or_init(|| {
        std::thread::available_parallelism()
            .map(std::num::NonZeroUsize::get)
            .unwrap_or(1)
            .max(1)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(metric: &str, label: &str, value: &str, unit: &str) -> MetricLine {
        MetricLine {
            metric: Some(metric.to_owned()),
            label: label.to_owned(),
            value: value.to_owned(),
            unit: unit.to_owned(),
            status: Some(MetricStatus::Good),
        }
    }

    #[test]
    fn collects_descendants_across_tree_and_handles_cycles() {
        let pairs = [
            (100, 1),   // root launcher
            (200, 100), // Wine/game child
            (201, 100), // audio helper
            (300, 200), // renderer grandchild
            (999, 1),   // unrelated process
        ];
        let mut tree = collect_descendants(100, &pairs);
        tree.sort_unstable();
        assert_eq!(tree, vec![100, 200, 201, 300]);

        // Cycle safety: 10 -> 20 -> 10
        let cyclic = [(10, 20), (20, 10), (30, 20)];
        let mut cycle_tree = collect_descendants(10, &cyclic);
        cycle_tree.sort_unstable();
        assert_eq!(cycle_tree, vec![10, 20, 30]);

        assert!(collect_descendants(0, &pairs).is_empty());
    }

    #[test]
    fn formats_memory_percent_and_used_on_48gib_machine() {
        const GIB: u64 = 1024 * 1024 * 1024;
        let total = 48 * GIB;
        let app_bytes = 6 * GIB; // 12.5% of 48 GiB

        let mut mem_pct = line("memory", "RAM", "68.0", "%");
        let mut mem_used = line("memoryUsed", "MEM", "32.6", "GB");
        set_memory_reading(&mut mem_pct, Some(app_bytes), total);
        set_memory_reading(&mut mem_used, Some(app_bytes), total);
        assert_eq!((mem_pct.value.as_str(), mem_pct.unit.as_str()), ("12.5", "%"));
        assert_eq!((mem_used.value.as_str(), mem_used.unit.as_str()), ("6.0", "GB"));
        assert_eq!(mem_pct.status, Some(MetricStatus::Good));
        assert_eq!(mem_used.status, Some(MetricStatus::Good));

        let mut small_used = line("memoryUsed", "MEM", "32.6", "GB");
        set_memory_reading(&mut small_used, Some(512 * 1024 * 1024), total);
        assert_eq!(
            (small_used.value.as_str(), small_used.unit.as_str()),
            ("512", "MB")
        );

        set_memory_reading(&mut mem_pct, None, total);
        assert_eq!(mem_pct.value, "--");
        assert_eq!(mem_pct.status, Some(MetricStatus::Unknown));
    }

    #[test]
    fn normalizes_and_clamps_cpu_delta_across_logical_cores() {
        // 4 cores, 1s wall time, 1s total CPU time => 25.0%
        assert_eq!(
            compute_cpu_percent(1_000_000_000, 1_000_000_000, 4),
            Some(25.0)
        );
        // 8 cores, 1s wall time, 2s total CPU time => 25.0%
        assert_eq!(
            compute_cpu_percent(2_000_000_000, 1_000_000_000, 8),
            Some(25.0)
        );
        // Spike exceeding total capacity clamps cleanly to 100.0%
        assert_eq!(
            compute_cpu_percent(10_000_000_000, 1_000_000_000, 4),
            Some(100.0)
        );
        // Zero wall time or core count returns None
        assert_eq!(compute_cpu_percent(1_000, 0, 4), None);
        assert_eq!(compute_cpu_percent(1_000, 1_000, 0), None);
    }

    #[test]
    fn apply_updates_only_scoped_metrics_and_leaves_hardware_metrics_untouched() {
        let mut sampler = AppMetricsSampler::default();
        let mut lines = vec![
            line("cpu", "CPU", "42", "%"),
            line("memory", "RAM", "68.0", "%"),
            line("memoryUsed", "MEM", "32.6", "GB"),
            line("temperature", "TEMP", "71", "°C"),
            line("power", "PWR", "28", "W"),
            line("network", "DL", "4.2", "MB/s"),
            line("gpu", "GPU", "64", "%"),
            line("displayHz", "HZ", "120", "Hz"),
        ];

        // Baseline tick (pid = current process): RAM updates, CPU is "--" until delta tick,
        // hardware-only metrics remain untouched.
        sampler.apply(std::process::id(), &mut lines);
        assert_eq!(lines[0].value, "--");
        assert_eq!(lines[0].status, Some(MetricStatus::Unknown));
        assert_ne!(lines[1].value, "68.0");
        assert_ne!(lines[2].value, "32.6");
        assert_eq!(lines[3].value, "71");
        assert_eq!(lines[4].value, "28");
        assert_eq!(lines[5].value, "4.2");
        assert_eq!(lines[6].value, "64");
        assert_eq!(lines[7].value, "120");
    }

    #[test]
    fn reads_current_process_tree_and_resets_cleanly() {
        let pid = std::process::id();
        let pids = descendant_pids(pid);
        assert!(pids.contains(&pid));
        assert!(total_memory() > 0);

        let mut sampler = AppMetricsSampler::default();
        assert!(sampler.update(pid));
        let snap = sampler.sample(pid).expect("snapshot available");
        assert!(snap.pid_count >= 1);
        assert!(snap.memory_bytes > 0);
        assert!(snap.memory_percent > 0.0 && snap.memory_percent <= 100.0);
        assert!(!sampler.update(pid)); // throttled within 1s

        sampler.reset();
        assert!(sampler.last_sample_at.is_none());
        assert!(sampler.last_cpu_ns.is_none());
        assert!(sampler.snapshot.is_none());
        assert!(sampler.cached_pids.is_empty());
    }
}
