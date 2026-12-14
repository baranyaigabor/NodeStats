use crate::{
    io_metrics::{History, Snapshot},
    metrics::Metric,
};
use std::{
    ptr,
    sync::{Arc, Mutex, mpsc},
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::System::Performance::*;

type Cache = Arc<Mutex<Option<(Instant, Vec<Metric>)>>>;

pub(crate) struct DiskLatency {
    poll: mpsc::SyncSender<Duration>,
    cache: Cache,
}

pub(crate) fn start() -> DiskLatency {
    let (poll, requests) = mpsc::sync_channel(0);
    let cache = Cache::default();
    let latest = Arc::clone(&cache);
    thread::spawn(move || {
        let mut query = None;
        let mut history = History::default();
        let mut retry_at = Instant::now();
        while let Ok(gap_limit) = requests.recv() {
            history.set_gap_limit(gap_limit);
            let started = Instant::now();
            if query.is_none() && started >= retry_at {
                query = Query::open();
                retry_at = started + Duration::from_secs(60);
            }
            let mut snapshot = Snapshot::default();
            if let Some(open) = &query
                && !open.collect(&mut snapshot)
            {
                query = None;
            }
            let metrics = history.update(snapshot, started);
            *latest.lock().unwrap() = Some((started, metrics));
        }
    });
    DiskLatency { poll, cache }
}

impl DiskLatency {
    pub(crate) fn read(&self, max_age: Duration) -> Vec<Metric> {
        // Never queue a second query behind a blocked provider. The mutex only
        // protects completed results, and stale disk data expires independently.
        let _ = self.poll.try_send(max_age);
        self.cache
            .lock()
            .unwrap()
            .as_ref()
            .filter(|(at, _)| at.elapsed() < max_age)
            .map(|(_, values)| values.clone())
            .unwrap_or_default()
    }
}

/// What a counter of the query measures.
#[derive(Clone, Copy)]
enum Series {
    /// The average service time of one direction.
    Latency(&'static str),
    /// The time weighted queue length, which PDH accumulates in time base ticks.
    QueueAverage,
    /// The queue length at the moment of the query.
    InFlight,
}

struct Query {
    handle: PDH_HQUERY,
    counters: Vec<(Series, PDH_HCOUNTER)>,
}

impl Drop for Query {
    fn drop(&mut self) {
        // Closing the query releases its counters as well.
        unsafe { PdhCloseQuery(self.handle) };
    }
}

impl Query {
    fn open() -> Option<Self> {
        let mut handle = ptr::null_mut();
        if unsafe { PdhOpenQueryW(ptr::null(), 0, &mut handle) } != 0 {
            return None;
        }
        let mut query = Self {
            handle,
            counters: Vec::new(),
        };
        for (series, path) in [
            (
                Series::Latency("read"),
                r"\PhysicalDisk(*)\Avg. Disk sec/Read",
            ),
            (
                Series::Latency("write"),
                r"\PhysicalDisk(*)\Avg. Disk sec/Write",
            ),
            (
                Series::QueueAverage,
                r"\PhysicalDisk(*)\Avg. Disk Queue Length",
            ),
            (
                Series::InFlight,
                r"\PhysicalDisk(*)\Current Disk Queue Length",
            ),
        ] {
            let path: Vec<u16> = path.encode_utf16().chain([0]).collect();
            let mut counter = ptr::null_mut();
            if unsafe { PdhAddEnglishCounterW(handle, path.as_ptr(), 0, &mut counter) } == 0 {
                query.counters.push((series, counter));
            }
        }
        (!query.counters.is_empty()).then_some(query)
    }

    fn collect(&self, snapshot: &mut Snapshot) -> bool {
        if unsafe { PdhCollectQueryData(self.handle) } != 0 {
            return false;
        }
        for &(series, counter) in &self.counters {
            let mut frequency = 0;
            let (mut bytes, mut count) = (0, 0);
            // Keep the wildcard unexpanded. The array API supplies all current
            // instances, including disks attached after the query was opened.
            unsafe {
                let timed = !matches!(series, Series::InFlight);
                if (timed
                    && (PdhGetCounterTimeBase(counter, &mut frequency) != 0 || frequency <= 0))
                    || PdhGetRawCounterArrayW(counter, &mut bytes, &mut count, ptr::null_mut())
                        != PDH_MORE_DATA
                    || bytes == 0
                    || bytes > 4 * 1024 * 1024
                {
                    continue;
                }
                // The PDH buffer contains aligned rows followed by UTF-16 names.
                let mut storage = vec![
                    PDH_RAW_COUNTER_ITEM_W::default();
                    (bytes as usize)
                        .div_ceil(size_of::<PDH_RAW_COUNTER_ITEM_W>())
                ];
                if PdhGetRawCounterArrayW(counter, &mut bytes, &mut count, storage.as_mut_ptr())
                    != 0
                    || bytes as usize > std::mem::size_of_val(storage.as_slice())
                    || count as usize > bytes as usize / size_of::<PDH_RAW_COUNTER_ITEM_W>()
                {
                    continue;
                }
                let end = storage.as_ptr() as usize + bytes as usize;
                for item in &storage[..count as usize] {
                    let row = item.RawValue;
                    let addr = item.szName as usize;
                    if !matches!(row.CStatus, PDH_CSTATUS_VALID_DATA | PDH_CSTATUS_NEW_DATA)
                        || addr < storage.as_ptr() as usize
                        || addr >= end
                        || !addr.is_multiple_of(2)
                    {
                        continue;
                    }
                    let name = std::slice::from_raw_parts(item.szName, (end - addr) / 2);
                    let Some(len) = name.iter().position(|&c| c == 0) else {
                        continue;
                    };
                    let name = String::from_utf16_lossy(&name[..len]);
                    if name.is_empty() || name.eq_ignore_ascii_case("_Total") {
                        continue;
                    }
                    match series {
                        Series::Latency(direction) => {
                            if let (Ok(ticks), Ok(ops)) = (
                                u64::try_from(row.FirstValue),
                                u64::try_from(row.SecondValue),
                            ) {
                                snapshot.disk(
                                    &name,
                                    direction,
                                    ticks,
                                    ops,
                                    1000. / frequency as f64,
                                );
                            }
                        }
                        Series::QueueAverage => {
                            if let Ok(ticks) = u64::try_from(row.FirstValue) {
                                snapshot.disk_queue(&name, ticks, 1. / frequency as f64);
                            }
                        }
                        Series::InFlight => {
                            if let Ok(count) = u64::try_from(row.FirstValue) {
                                snapshot.disk_inflight(&name, count);
                            }
                        }
                    }
                }
            }
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn busy_provider_serves_only_fresh_results_without_queueing_requests() {
        let (poll, receiver) = mpsc::sync_channel(0);
        let metric = Metric::new(
            "storage.disk.latency.read",
            "Disk read latency",
            "storage",
            "ms",
            2.,
            "host",
        );
        let probe = DiskLatency {
            poll,
            cache: Arc::new(Mutex::new(Some((Instant::now(), vec![metric])))),
        };
        // A live receiver outside recv() represents a worker busy in PDH.
        assert_eq!(probe.read(Duration::from_secs(60))[0].value, Some(2.));
        assert!(probe.read(Duration::ZERO).is_empty());
        assert_eq!(receiver.try_recv(), Err(mpsc::TryRecvError::Empty));
    }
}
