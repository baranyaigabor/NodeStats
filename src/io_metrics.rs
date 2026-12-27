use crate::metrics::{Metric, id};
use std::{
    collections::BTreeMap,
    time::{Duration, Instant},
};

#[derive(Default)]
pub(crate) struct Snapshot {
    values: Vec<Metric>,
    counters: BTreeMap<String, Counter>,
    totals: BTreeMap<String, Total>,
    interfaces: BTreeMap<String, [Option<u64>; 4]>,
}

struct Counter {
    label: String,
    group: &'static str,
    unit: &'static str,
    total: u64,
    // A denominator counter gives an average per completed operation.
    operations: Option<u64>,
    scale: f64,
}

/// A count the device keeps since it was attached, such as its read errors. It is published as it is.
struct Total {
    label: String,
    unit: &'static str,
    value: u64,
}

impl Snapshot {
    pub(crate) fn disk(
        &mut self,
        name: &str,
        direction: &str,
        ticks: u64,
        operations: u64,
        ms_per_tick: f64,
    ) {
        self.counters.insert(
            format!("storage.{}.latency.{direction}", id(name)),
            Counter {
                label: format!("{name} {direction} latency"),
                group: "storage",
                unit: "ms",
                total: ticks,
                operations: Some(operations),
                scale: ms_per_tick,
            },
        );
        self.disk_operations(name, direction, operations);
    }

    /// Records the completed operations of one direction. Their rate is the delta over the elapsed time, so an idle
    /// disk reads as zero. A device that has never done any I/O reports no rate at all.
    fn disk_operations(&mut self, name: &str, direction: &str, operations: u64) {
        if operations == 0 {
            return;
        }
        self.counters.insert(
            format!("storage.{}.iops.{direction}", id(name)),
            Counter {
                label: format!("{name} {direction} operations per second"),
                group: "storage",
                unit: "ops/s",
                total: operations,
                operations: None,
                scale: 1.,
            },
        );
    }

    /// Records a count the device keeps since it was attached, such as `errors` or `retries` for one direction.
    #[cfg(any(target_os = "macos", all(test, unix)))]
    pub(crate) fn disk_total(&mut self, name: &str, field: &str, direction: &str, value: u64) {
        self.totals.insert(
            format!("storage.{}.{field}.{direction}", id(name)),
            Total {
                label: format!("{name} {direction} {field}"),
                unit: "count",
                value,
            },
        );
    }

    #[cfg(any(target_os = "linux", windows, test))]
    /// Records the time weighted I/O counter of a disk. The delta of the counter divided by the
    /// elapsed time is the average number of operations in flight, the queue depth. `seconds_per_tick`
    /// converts one counter tick to seconds.
    pub(crate) fn disk_queue(&mut self, name: &str, ticks: u64, seconds_per_tick: f64) {
        self.counters.insert(
            format!("storage.{}.queue_depth", id(name)),
            Counter {
                label: format!("{name} average queue depth"),
                group: "storage",
                unit: "ops",
                total: ticks,
                operations: None,
                scale: seconds_per_tick,
            },
        );
    }

    #[cfg(any(target_os = "linux", windows, test))]
    /// Records the number of operations in flight at this moment. It needs no earlier sample.
    pub(crate) fn disk_inflight(&mut self, name: &str, operations: u64) {
        self.values.push(Metric::new(
            format!("storage.{}.inflight", id(name)),
            format!("{name} operations in flight"),
            "storage",
            "ops",
            operations as f64,
            "host",
        ));
    }

    /// Records the major page faults since boot, which are pages read in from storage. Published as a
    /// rate per second, so the first reading gives no value.
    #[cfg(any(target_os = "linux", target_os = "macos", all(test, unix)))]
    fn major_faults(&mut self, total: u64) {
        self.counters.insert(
            "memory.faults.major".to_owned(),
            Counter {
                label: "Major page faults".to_owned(),
                group: "memory",
                unit: "/s",
                total,
                operations: None,
                scale: 1.,
            },
        );
    }

    #[cfg(unix)]
    fn swap(&mut self, direction: &str, pages: u64, page_size: i64) {
        if page_size > 0 {
            self.counters.insert(
                format!("memory.swap.{direction}"),
                Counter {
                    label: format!("Swap {direction}"),
                    group: "memory",
                    unit: "B/s",
                    total: pages,
                    operations: None,
                    scale: page_size as f64,
                },
            );
        }
    }

    fn finish(&mut self, previous: Option<&Self>, seconds: f64) -> Vec<Metric> {
        let mut values = std::mem::take(&mut self.values);
        if let Some(previous) = previous.filter(|_| seconds > 0.) {
            for (name, totals) in &self.interfaces {
                let Some(old) = previous.interfaces.get(name) else {
                    continue;
                };
                for (i, field) in ["rx_errors", "tx_errors", "rx_drops", "tx_drops"]
                    .iter()
                    .enumerate()
                {
                    // Track quiet channels locally to detect their first fault.
                    // Publish zeros only once the channel has recorded an event.
                    let Some(total) = totals[i].filter(|n| *n > 0) else {
                        continue;
                    };
                    if let Some(delta) = old[i].and_then(|before| total.checked_sub(before)) {
                        values.push(Metric::new(
                            format!("network.{}.{field}", id(name)),
                            format!("{name} {}", field.replace('_', " ")),
                            "network",
                            "events/s",
                            delta as f64 / seconds,
                            "host",
                        ));
                    }
                }
            }
        }
        for (key, counter) in &self.counters {
            let value = previous
                .and_then(|prev| prev.counters.get(key))
                .and_then(|old| {
                    let delta = counter.total.checked_sub(old.total)?;
                    let divisor = match (counter.operations, old.operations) {
                        (Some(new), Some(old)) => new.checked_sub(old)? as f64,
                        (None, None) => seconds,
                        _ => return None,
                    };
                    (divisor > 0. && counter.scale == old.scale)
                        .then_some(delta as f64 * counter.scale / divisor)
                });
            // An idle disk has no observed service time. A reset or a new device
            // also has no valid interval until the next pair of samples.
            if let Some(value) = value {
                values.push(Metric::new(
                    key,
                    &counter.label,
                    counter.group,
                    counter.unit,
                    value,
                    "host",
                ));
            }
        }
        for (key, total) in &self.totals {
            // The count is shown only when the earlier sample has the same device. A lower count means the
            // device restarted its counts, so the new count is a gap until the next sample.
            let value = previous
                .and_then(|prev| prev.totals.get(key))
                .filter(|old| total.value >= old.value)
                .map(|_| total.value as f64);
            if let Some(value) = value {
                values.push(Metric::new(
                    key,
                    &total.label,
                    "storage",
                    total.unit,
                    value,
                    "host",
                ));
            }
        }
        values
    }
}

/// The device a reading of this module names in its label, such as `disk0` for `disk0 read latency`.
/// The labels are the ones [`Snapshot`] writes, so a reading can be traced to its device without the key.
pub(crate) fn device_name(label: &str) -> Option<&str> {
    [
        "read latency",
        "write latency",
        "read operations per second",
        "write operations per second",
        "average queue depth",
        "operations in flight",
        "read errors",
        "write errors",
        "read retries",
        "write retries",
    ]
    .iter()
    .find_map(|suffix| label.strip_suffix(suffix)?.strip_suffix(' '))
}

/// The previous snapshot of a source and the longest interval that still counts as a sample.
///
/// A snapshot older than the limit, for example after the machine slept or the collector stalled,
/// is not a baseline: counters that cover such a gap would dilute the rates and time averages, so
/// every interval based value stays unknown until the next pair of samples.
#[derive(Default)]
pub(crate) struct History {
    previous: Option<(Instant, Snapshot)>,
    gap_limit: Option<Duration>,
}
impl History {
    /// Sets the longest interval between two snapshots that still produces values.
    pub(crate) fn set_gap_limit(&mut self, limit: Duration) {
        self.gap_limit = Some(limit);
    }

    pub(crate) fn sample(&mut self, mut snap: Snapshot) -> Vec<Metric> {
        #[cfg(target_os = "linux")]
        linux(&mut snap);
        #[cfg(target_os = "macos")]
        mac(&mut snap);
        #[cfg(windows)]
        windows_network(&mut snap);
        self.update(snap, Instant::now())
    }

    pub(crate) fn update(&mut self, mut snap: Snapshot, now: Instant) -> Vec<Metric> {
        let dt = self
            .previous
            .as_ref()
            .map_or(0.0, |(at, _)| now.duration_since(*at).as_secs_f64());
        let baseline = self
            .previous
            .as_ref()
            .filter(|(at, _)| {
                self.gap_limit
                    .is_none_or(|limit| now.duration_since(*at) <= limit)
            })
            .map(|(_, snap)| snap);
        let values = snap.finish(baseline, dt);
        self.previous = Some((now, snap));
        values
    }
}

#[cfg(any(all(test, unix), target_os = "linux"))]
fn linux_files(
    snap: &mut Snapshot,
    pressure: &str,
    vmstat: &str,
    disks: &str,
    nets: &str,
    page_size: i64,
) {
    if let Some(value) = pressure
        .lines()
        .map(str::split_ascii_whitespace)
        .find(|fields| fields.clone().next() == Some("some"))
        .and_then(|mut fields| fields.find_map(|s| s.strip_prefix("avg10=")))
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|v| (0.0..=100.0).contains(v))
    {
        snap.values.push(Metric::new(
            "memory.pressure",
            "Memory stalls (10 s average)",
            "memory",
            "%",
            value,
            "host",
        ));
    }
    for line in vmstat.lines() {
        let mut fields = line.split_ascii_whitespace();
        let direction = match fields.next() {
            Some("pgmajfault") => {
                if let Some(faults) = fields.next().and_then(|s| s.parse().ok()) {
                    snap.major_faults(faults);
                }
                continue;
            }
            Some("pswpin") => "in",
            Some("pswpout") => "out",
            _ => continue,
        };
        if let Some(pages) = fields.next().and_then(|s| s.parse().ok()) {
            snap.swap(direction, pages, page_size);
        }
    }
    for line in disks.lines() {
        let fields: Vec<_> = line.split_ascii_whitespace().collect();
        if fields.len() < 14 {
            continue;
        }
        for (direction, ops, ms) in [("read", 3, 6), ("write", 7, 10)] {
            if let (Ok(ops), Ok(ms)) = (fields[ops].parse(), fields[ms].parse()) {
                snap.disk(fields[2], direction, ms, ops, 1.);
            }
        }
        let used = [3, 7].iter().any(|index| fields[*index] != "0");
        if let (true, Ok(inflight), Ok(weighted)) = (used, fields[11].parse(), fields[13].parse()) {
            snap.disk_inflight(fields[2], inflight);
            snap.disk_queue(fields[2], weighted, 0.001);
        }
    }
    for line in nets.lines() {
        let Some((name, counters)) = line.rsplit_once(':') else {
            continue;
        };
        let fields: Vec<_> = counters.split_ascii_whitespace().collect();
        snap.interfaces.insert(
            name.trim().to_owned(),
            [2, 10, 3, 11].map(|index| fields.get(index).and_then(|s| s.parse().ok())),
        );
    }
}
#[cfg(target_os = "linux")]
fn linux(snap: &mut Snapshot) {
    let read = |file| std::fs::read_to_string(file).unwrap_or_default();
    linux_files(
        snap,
        &read("/proc/pressure/memory"),
        &read("/proc/vmstat"),
        &read("/proc/diskstats"),
        &read("/proc/net/dev"),
        unsafe { libc::sysconf(libc::_SC_PAGESIZE) } as i64,
    );
}

#[cfg(target_os = "macos")]
#[allow(deprecated)] // libc exposes the stable Mach ABI already used by sysinfo.
fn mac(snap: &mut Snapshot) {
    use std::{mem, ptr};
    unsafe extern "C" {
        fn mach_port_deallocate(task: libc::mach_port_t, name: libc::mach_port_t) -> i32;
    }
    // Both calls write into caller-owned storage of the size specified below.
    unsafe {
        let mut level: i32 = 0;
        let mut size = size_of_val(&level);
        if libc::sysctlbyname(
            c"kern.memorystatus_vm_pressure_level".as_ptr(),
            (&raw mut level).cast(),
            &mut size,
            ptr::null_mut(),
            0,
        ) == 0
            && size == size_of_val(&level)
            && matches!(level, 1 | 2 | 4)
        {
            snap.values.push(Metric::new(
                "memory.pressure.level",
                "Memory pressure level",
                "memory",
                "level",
                f64::from(level),
                "host",
            ));
        }
        let host = libc::mach_host_self();
        let mut stats: libc::vm_statistics64 = mem::zeroed();
        let mut count = libc::HOST_VM_INFO64_COUNT;
        let result = libc::host_statistics64(
            host,
            libc::HOST_VM_INFO64,
            (&raw mut stats).cast(),
            &mut count,
        );
        mach_port_deallocate(libc::mach_task_self(), host);
        if result == 0
            && count as usize * size_of::<libc::integer_t>()
                >= mem::offset_of!(libc::vm_statistics64, swapouts) + 8
        {
            let size = libc::sysconf(libc::_SC_PAGESIZE);
            snap.swap("in", stats.swapins, size);
            snap.swap("out", stats.swapouts, size);
            snap.major_faults(stats.pageins);
        }
    }
    mac_network(snap);
    crate::macos::disk_times(snap);
}

#[cfg(target_os = "macos")]
fn mac_network(snap: &mut Snapshot) {
    use std::{ffi::CStr, ptr};
    let mut mib = [libc::CTL_NET, libc::PF_ROUTE, 0, 0, libc::NET_RT_IFLIST2, 0];
    let mut len = 0;
    // NET_RT_IFLIST2 returns variable-length routing messages, which need not
    // be naturally aligned. Bound each header by its own message length.
    unsafe {
        if libc::sysctl(
            mib.as_mut_ptr(),
            6,
            ptr::null_mut(),
            &mut len,
            ptr::null_mut(),
            0,
        ) != 0
            || len == 0
        {
            return;
        }
        let mut bytes = vec![0u8; len];
        if libc::sysctl(
            mib.as_mut_ptr(),
            6,
            bytes.as_mut_ptr().cast(),
            &mut len,
            ptr::null_mut(),
            0,
        ) != 0
        {
            return;
        }
        let mut input = &bytes[..len];
        while input.len() >= 4 {
            let size = u16::from_ne_bytes([input[0], input[1]]) as usize;
            if size < 4 || size > input.len() {
                break;
            }
            let (msg, rest) = input.split_at(size);
            input = rest;
            if msg[3] as i32 != libc::RTM_IFINFO2 || size < size_of::<libc::if_msghdr2>() {
                continue;
            }
            let row = msg.as_ptr().cast::<libc::if_msghdr2>().read_unaligned();
            let mut name = [0; libc::IFNAMSIZ];
            if libc::if_indextoname(row.ifm_index.into(), name.as_mut_ptr()).is_null() {
                continue;
            }
            let name = CStr::from_ptr(name.as_ptr()).to_string_lossy();
            snap.interfaces.insert(
                name.into_owned(),
                [
                    Some(row.ifm_data.ifi_ierrors),
                    Some(row.ifm_data.ifi_oerrors),
                    Some(row.ifm_data.ifi_iqdrops),
                    u64::try_from(row.ifm_snd_drops).ok(),
                ],
            );
        }
    }
}

#[cfg(windows)]
fn windows_network(snap: &mut Snapshot) {
    use windows_sys::Win32::NetworkManagement::IpHelper::{
        FreeMibTable, GetIfTable2, MIB_IF_TABLE2,
    };
    let mut table: *mut MIB_IF_TABLE2 = std::ptr::null_mut();
    // Windows allocates the table, with NumEntries contiguous rows after its header.
    unsafe {
        if GetIfTable2(&mut table) != 0 || table.is_null() {
            return;
        }
        let rows =
            std::slice::from_raw_parts((*table).Table.as_ptr(), (*table).NumEntries as usize);
        for row in rows {
            let len = row
                .Alias
                .iter()
                .position(|v| *v == 0)
                .unwrap_or(row.Alias.len());
            let name = String::from_utf16_lossy(&row.Alias[..len]);
            snap.interfaces.insert(
                name,
                [row.InErrors, row.OutErrors, row.InDiscards, row.OutDiscards].map(Some),
            );
        }
        FreeMibTable(table.cast());
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    #[test]
    fn quiet_interfaces_keep_a_baseline_without_repeating_empty_channels() {
        let snapshot = |eth_drops| {
            let mut snapshot = Snapshot::default();
            for index in 0..64 {
                snapshot
                    .interfaces
                    .insert(format!("veth{index}"), [Some(0); 4]);
            }
            snapshot
                .interfaces
                .insert("eth0".into(), [Some(0), Some(0), Some(eth_drops), None]);
            snapshot
        };
        let quiet = snapshot(0);
        let mut active = snapshot(3);
        assert!(snapshot(0).finish(Some(&quiet), 1.).is_empty());
        let faults = active.finish(Some(&quiet), 2.);
        assert_eq!(faults.len(), 1);
        assert!(faults[0].key.ends_with("rx_drops"));
        assert_eq!(faults[0].value, Some(1.5));
        assert_eq!(snapshot(3).finish(Some(&active), 2.)[0].value, Some(0.));
        assert!(snapshot(0).finish(Some(&active), 2.).is_empty());
        assert!(
            snapshot(5)
                .finish(Some(&Snapshot::default()), 2.)
                .is_empty()
        );
    }

    fn diskstats(name: &str, reads: u64, writes: u64, inflight: u64, weighted: u64) -> Snapshot {
        let mut snapshot = Snapshot::default();
        let line =
            format!("8 0 {name} {reads} 0 0 {reads} {writes} 0 0 {writes} {inflight} 7 {weighted}");
        linux_files(&mut snapshot, "", "", &line, "", 4096);
        snapshot
    }

    fn value(metrics: &[Metric], suffix: &str) -> Option<f64> {
        metrics
            .iter()
            .find(|metric| metric.key.ends_with(suffix))
            .and_then(|metric| metric.value)
    }

    #[test]
    fn major_faults_are_a_rate_and_the_first_reading_gives_none() {
        let now = Instant::now();
        let mut history = History::default();
        let mut first = Snapshot::default();
        linux_files(&mut first, "", "pgmajfault 1000\npswpin 3\n", "", "", 4096);
        assert_eq!(
            value(&history.update(first, now), "memory.faults.major"),
            None
        );

        let mut second = Snapshot::default();
        linux_files(&mut second, "", "pgmajfault 1500\n", "", "", 4096);
        let metrics = history.update(second, now + Duration::from_secs(2));
        let rate = metrics
            .iter()
            .find(|metric| metric.key == "memory.faults.major")
            .expect("the fault rate after two readings");
        assert_eq!(rate.value, Some(250.0));
        assert_eq!(rate.unit, "/s");
    }

    #[test]
    fn a_fault_counter_that_falls_gives_no_negative_rate() {
        let now = Instant::now();
        let mut history = History::default();
        let mut first = Snapshot::default();
        linux_files(&mut first, "", "pgmajfault 9000\n", "", "", 4096);
        history.update(first, now);
        let mut restarted = Snapshot::default();
        linux_files(&mut restarted, "", "pgmajfault 12\n", "", "", 4096);
        let metrics = history.update(restarted, now + Duration::from_secs(1));
        assert_eq!(value(&metrics, "memory.faults.major"), None);
    }

    #[test]
    fn queue_depth_is_the_weighted_io_time_delta_over_the_elapsed_time() {
        let mut first = diskstats("sda", 10, 10, 2, 1000);
        let mut second = diskstats("sda", 20, 20, 3, 2500);
        first.finish(None, 0.);
        let metrics = second.finish(Some(&first), 3.);
        assert_eq!(value(&metrics, "queue_depth"), Some(0.5));
        assert_eq!(value(&metrics, "inflight"), Some(3.));
        let depth = metrics
            .iter()
            .find(|m| m.key.ends_with("queue_depth"))
            .unwrap();
        assert_eq!((depth.unit, depth.group), ("ops", "storage"));
        assert_eq!(depth.label, "sda average queue depth");
    }

    #[test]
    fn the_instantaneous_count_needs_no_earlier_sample() {
        let metrics = diskstats("sda", 1, 1, 4, 10).finish(None, 0.);
        assert_eq!(value(&metrics, "inflight"), Some(4.));
        assert_eq!(value(&metrics, "queue_depth"), None);
    }

    #[test]
    fn an_idle_interval_is_a_measured_zero_and_not_a_missing_value() {
        let mut first = diskstats("sda", 10, 10, 0, 1000);
        let mut second = diskstats("sda", 10, 10, 0, 1000);
        first.finish(None, 0.);
        let metrics = second.finish(Some(&first), 2.);
        assert_eq!(value(&metrics, "queue_depth"), Some(0.));
        assert_eq!(value(&metrics, "latency.read"), None);
    }

    #[test]
    fn a_device_that_never_did_any_io_reports_nothing() {
        let mut first = diskstats("loop0", 0, 0, 0, 0);
        let mut second = diskstats("loop0", 0, 0, 0, 0);
        first.finish(None, 0.);
        assert!(second.finish(Some(&first), 2.).is_empty());
    }

    #[test]
    fn a_reset_or_a_new_device_leaves_the_queue_depth_unknown() {
        let mut before = diskstats("sda", 10, 10, 1, 9000);
        let mut reset = diskstats("sda", 3, 3, 1, 40);
        before.finish(None, 0.);
        assert_eq!(value(&reset.finish(Some(&before), 2.), "queue_depth"), None);
        let mut other = diskstats("sdb", 5, 5, 1, 400);
        let mut hotplugged = diskstats("sdb", 6, 6, 1, 500);
        other.finish(None, 0.);
        let metrics = hotplugged.finish(Some(&diskstats("sda", 1, 1, 0, 1)), 2.);
        assert_eq!(value(&metrics, "queue_depth"), None);
        assert_eq!(value(&metrics, "inflight"), Some(1.));
    }

    #[test]
    fn rows_with_unreadable_counters_are_skipped() {
        let mut snapshot = Snapshot::default();
        linux_files(
            &mut snapshot,
            "",
            "",
            "8 0 sda 5 0 0 5 5 0 0 5 x 7 y\n8 1 sda1 5 0 0 5\n",
            "",
            4096,
        );
        assert!(snapshot.finish(None, 0.).is_empty());
    }

    #[test]
    fn a_long_gap_between_snapshots_leaves_every_interval_value_unknown() {
        let start = Instant::now();
        let mut history = History::default();
        history.set_gap_limit(Duration::from_secs(10));
        let at = |seconds| start + Duration::from_secs(seconds);
        history.update(diskstats("sda", 10, 10, 1, 1000), at(0));
        let normal = history.update(diskstats("sda", 20, 20, 1, 2000), at(2));
        assert_eq!(value(&normal, "queue_depth"), Some(0.5));
        let after_gap = history.update(diskstats("sda", 30, 30, 2, 3000), at(300));
        assert_eq!(value(&after_gap, "queue_depth"), None);
        assert_eq!(value(&after_gap, "latency.read"), None);
        assert_eq!(value(&after_gap, "inflight"), Some(2.));
        let recovered = history.update(diskstats("sda", 40, 40, 2, 3500), at(301));
        assert_eq!(value(&recovered, "queue_depth"), Some(0.5));
    }

    #[test]
    fn without_a_gap_limit_every_interval_counts() {
        let start = Instant::now();
        let mut history = History::default();
        history.update(diskstats("sda", 10, 10, 1, 1000), start);
        let metrics = history.update(
            diskstats("sda", 20, 20, 1, 2000),
            start + Duration::from_secs(1000),
        );
        assert!(value(&metrics, "queue_depth").is_some());
    }

    #[test]
    fn the_label_of_every_device_reading_names_its_device() {
        let snapshot = |reads: u64| {
            let mut snapshot = Snapshot::default();
            snapshot.disk("0 C: D:", "read", reads, reads, 1.);
            snapshot.disk_queue("sda", reads, 1.);
            snapshot.disk_inflight("1 E:", 1);
            snapshot
        };
        let first = snapshot(1);
        let metrics = snapshot(2).finish(Some(&first), 1.);
        let mut devices: Vec<_> = metrics
            .iter()
            .filter_map(|metric| device_name(&metric.label))
            .collect();
        devices.sort_unstable();
        assert_eq!(devices.len(), metrics.len());
        // The read latency of `0 C: D:` also gives its operations per second.
        assert_eq!(devices, ["0 C: D:", "0 C: D:", "1 E:", "sda"]);
        assert_eq!(device_name("Swap in"), None);
    }

    #[test]
    fn the_operations_per_second_are_the_delta_over_the_interval_and_an_idle_direction_is_zero() {
        let mut first = diskstats("sda", 10, 10, 0, 0);
        let mut second = diskstats("sda", 30, 10, 0, 0);
        first.finish(None, 0.);
        let metrics = second.finish(Some(&first), 2.);
        let read = metrics
            .iter()
            .find(|m| m.key.ends_with("iops.read"))
            .unwrap();
        assert_eq!((read.value, read.unit), (Some(10.), "ops/s"));
        assert_eq!(read.label, "sda read operations per second");
        assert_eq!(value(&metrics, "iops.write"), Some(0.));
    }

    #[test]
    fn a_reset_of_the_operation_counts_is_a_gap_and_never_a_negative_rate() {
        let mut before = diskstats("sda", 100, 100, 0, 0);
        let mut reset = diskstats("sda", 5, 5, 0, 0);
        before.finish(None, 0.);
        let metrics = reset.finish(Some(&before), 1.);
        assert_eq!(value(&metrics, "iops.read"), None);
        assert_eq!(value(&metrics, "iops.write"), None);
    }

    #[test]
    fn counts_since_attach_are_published_only_after_an_earlier_sample_of_the_same_device() {
        let count = |errors: u64| {
            let mut snapshot = Snapshot::default();
            snapshot.disk_total("disk4", "errors", "read", errors);
            snapshot
        };
        let first = count(2);
        assert_eq!(value(&count(2).finish(None, 0.), "errors.read"), None);
        let metrics = count(3).finish(Some(&first), 1.);
        let errors = metrics
            .iter()
            .find(|m| m.key.ends_with("errors.read"))
            .unwrap();
        assert_eq!((errors.value, errors.unit), (Some(3.), "count"));
        assert_eq!(errors.label, "disk4 read errors");
        // A count of zero is a reading the platform gave, so it is published.
        assert_eq!(
            value(&count(0).finish(Some(&count(0)), 1.), "errors.read"),
            Some(0.)
        );
        // A count that went down means the device restarted its counts: a gap, not a value.
        assert_eq!(
            value(&count(1).finish(Some(&first), 1.), "errors.read"),
            None
        );
        // A device that was absent from the earlier sample has no baseline.
        assert_eq!(
            value(
                &count(3).finish(Some(&Snapshot::default()), 1.),
                "errors.read"
            ),
            None
        );
    }

    #[test]
    fn the_label_of_every_count_and_rate_names_its_device() {
        let snapshot = |n: u64| {
            let mut snapshot = Snapshot::default();
            snapshot.disk("disk4", "write", n, n, 1.);
            snapshot.disk_total("disk4", "retries", "write", n);
            snapshot
        };
        let metrics = snapshot(2).finish(Some(&snapshot(1)), 1.);
        let labels: Vec<_> = metrics.iter().map(|m| m.label.as_str()).collect();
        assert!(labels.contains(&"disk4 write operations per second"));
        assert!(labels.contains(&"disk4 write retries"));
        for metric in &metrics {
            assert_eq!(device_name(&metric.label), Some("disk4"));
        }
    }

    #[test]
    fn reads_linux_units_and_directions_and_ignores_invalid_intervals() {
        let mut first = Snapshot::default();
        linux_files(
            &mut first,
            "some avg10=1.25 avg60=2\nfull avg10=0",
            "pswpin 10\npswpout 2",
            "8 0 sda 20 1 4 80 10 0 2 50 0 4 5",
            "eth0: 0 0 2 3 0 0 0 0 0 0 4 5 0 0 0 0",
            16384,
        );
        assert_eq!(first.finish(None, 0.)[0].value, Some(1.25));
        let mut next = Snapshot::default();
        linux_files(
            &mut next,
            "",
            "pswpin 12\npswpout 1",
            "8 0 sda 24 1 4 90 10 0 2 50 0 4 5",
            "eth0: 0 0 6 9 0 0 0 0 0 0 6 13 0 0 0 0",
            16384,
        );
        assert!(
            next.finish(Some(&Snapshot::default()), 3.)
                .iter()
                .all(|m| m.key.ends_with("inflight"))
        );
        let metrics = next.finish(Some(&first), 2.);
        let get = |suffix: &str| {
            metrics
                .iter()
                .find(|m| m.key.ends_with(suffix))
                .map(|m| (m.value.unwrap(), m.unit))
        };
        assert_eq!(get("swap.in"), Some((16384., "B/s")));
        assert_eq!(get("swap.out"), None);
        assert_eq!(get("latency.read"), Some((2.5, "ms")));
        assert_eq!(get("latency.write"), None);
        for (field, rate) in [
            ("rx_errors", 2.),
            ("rx_drops", 3.),
            ("tx_errors", 1.),
            ("tx_drops", 4.),
        ] {
            assert_eq!(get(field), Some((rate, "events/s")));
        }
        assert!(next.finish(Some(&first), 0.).iter().all(|m| m.unit == "ms"));
    }
}
