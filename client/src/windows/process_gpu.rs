use std::{
    collections::HashMap,
    ptr,
    sync::{Arc, Mutex, mpsc},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use windows_sys::Win32::System::Performance::{
    PDH_CSTATUS_NEW_DATA, PDH_CSTATUS_VALID_DATA, PDH_FMT_COUNTERVALUE_ITEM_W, PDH_FMT_DOUBLE,
    PDH_HCOUNTER, PDH_HQUERY, PDH_MORE_DATA, PdhAddEnglishCounterW, PdhCloseQuery,
    PdhCollectQueryData, PdhGetFormattedCounterArrayW, PdhOpenQueryW,
};

const SAMPLE_INTERVAL: Duration = Duration::from_secs(1);
const MAX_SAMPLE_AGE: Duration = Duration::from_secs(3);
const ACTIVE_FOR: Duration = Duration::from_secs(65);
const RETRY_DELAY: Duration = Duration::from_secs(30);
const MAX_COUNTER_BYTES: u32 = 4 * 1024 * 1024;
const GPU_ENGINE_PATH: &str = r"\GPU Engine(*)\Utilization Percentage";

type Cache = Arc<Mutex<Option<Arc<GpuSnapshot>>>>;

#[derive(Default)]
pub(crate) struct ProcessGpu {
    worker: Option<Worker>,
}

pub(crate) struct GpuSnapshot {
    usage: HashMap<u32, f32>,
    started_at: u64,
    collected_at: Instant,
}

impl GpuSnapshot {
    pub(crate) fn usage(&self, pid: u32, process_started_at: u64) -> Option<f32> {
        // An instance name contains a PID but no creation timestamp. Only use
        // samples covering an interval that began after this process started.
        if process_started_at == 0 || process_started_at >= self.started_at {
            return None;
        }
        self.usage.get(&pid).copied()
    }
}

impl ProcessGpu {
    pub(crate) fn read(&mut self) -> Option<Arc<GpuSnapshot>> {
        let worker = self.worker.get_or_insert_with(Worker::start);
        let _ = worker.requests.try_send(());
        worker
            .latest
            .lock()
            .unwrap()
            .as_ref()
            .filter(|snapshot| snapshot.collected_at.elapsed() < MAX_SAMPLE_AGE)
            .cloned()
    }
}

struct Worker {
    requests: mpsc::SyncSender<()>,
    latest: Cache,
}

impl Worker {
    fn start() -> Self {
        let (requests, receiver) = mpsc::sync_channel(1);
        let latest = Cache::default();
        let output = latest.clone();
        thread::spawn(move || {
            while receiver.recv().is_ok() {
                if !Self::collect_while_active(&receiver, &output) {
                    break;
                }
            }
        });
        Self { requests, latest }
    }

    fn collect_while_active(receiver: &mpsc::Receiver<()>, output: &Cache) -> bool {
        let mut active_until = Instant::now() + ACTIVE_FOR;
        let mut query = Query::open();
        let mut previous_time = None;
        loop {
            let started = Instant::now();
            let sample_time = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .ok()
                .map(|elapsed| elapsed.as_secs());
            let collected = query.as_ref().is_some_and(Query::collect);
            let snapshot = match (collected, previous_time, query.as_ref()) {
                (true, Some(started_at), Some(query)) => query.usage().map(|usage| {
                    Arc::new(GpuSnapshot {
                        usage,
                        started_at,
                        collected_at: started,
                    })
                }),
                _ => None,
            };
            previous_time = if collected { sample_time } else { None };
            *output.lock().unwrap() = snapshot;
            let next = if query.is_some() {
                started + SAMPLE_INTERVAL
            } else {
                started + RETRY_DELAY
            };
            loop {
                let wake_at = next.min(active_until);
                match receiver.recv_timeout(wake_at.saturating_duration_since(Instant::now())) {
                    Ok(()) => active_until = Instant::now() + ACTIVE_FOR,
                    Err(mpsc::RecvTimeoutError::Disconnected) => return false,
                    Err(mpsc::RecvTimeoutError::Timeout) => break,
                }
                if Instant::now() >= wake_at {
                    break;
                }
            }
            if Instant::now() >= active_until {
                *output.lock().unwrap() = None;
                return true;
            }
            query = query.or_else(Query::open);
        }
    }
}

struct Query {
    handle: PDH_HQUERY,
    counter: PDH_HCOUNTER,
}

impl Drop for Query {
    fn drop(&mut self) {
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
            counter: ptr::null_mut(),
        };
        let path: Vec<u16> = GPU_ENGINE_PATH.encode_utf16().chain([0]).collect();
        (unsafe { PdhAddEnglishCounterW(handle, path.as_ptr(), 0, &mut query.counter) } == 0)
            .then_some(query)
    }

    fn collect(&self) -> bool {
        unsafe { PdhCollectQueryData(self.handle) == 0 }
    }

    fn usage(&self) -> Option<HashMap<u32, f32>> {
        let (mut bytes, mut count) = (0, 0);
        unsafe {
            if PdhGetFormattedCounterArrayW(
                self.counter,
                PDH_FMT_DOUBLE,
                &mut bytes,
                &mut count,
                ptr::null_mut(),
            ) != PDH_MORE_DATA
                || bytes == 0
                || bytes > MAX_COUNTER_BYTES
            {
                return None;
            }
            // PDH writes aligned rows followed by null-terminated UTF-16 names.
            type Row = PDH_FMT_COUNTERVALUE_ITEM_W;
            let mut rows = vec![Row::default(); (bytes as usize).div_ceil(size_of::<Row>())];
            if PdhGetFormattedCounterArrayW(
                self.counter,
                PDH_FMT_DOUBLE,
                &mut bytes,
                &mut count,
                rows.as_mut_ptr(),
            ) != 0
                || bytes as usize > std::mem::size_of_val(rows.as_slice())
                || count as usize > bytes as usize / size_of::<Row>()
            {
                return None;
            }

            let start = rows.as_ptr() as usize;
            let end = start + bytes as usize;
            let mut usage = HashMap::new();
            for row in &rows[..count as usize] {
                let address = row.szName as usize;
                if !matches!(
                    row.FmtValue.CStatus,
                    PDH_CSTATUS_VALID_DATA | PDH_CSTATUS_NEW_DATA
                ) || !(start + count as usize * size_of::<Row>()..end).contains(&address)
                    || !address.is_multiple_of(align_of::<u16>())
                {
                    continue;
                }
                let name =
                    std::slice::from_raw_parts(row.szName, (end - address) / size_of::<u16>());
                if let Some(len) = name.iter().position(|&c| c == 0) {
                    record_engine(
                        &mut usage,
                        &String::from_utf16_lossy(&name[..len]),
                        row.FmtValue.Anonymous.doubleValue,
                    );
                }
            }
            Some(usage)
        }
    }
}

fn record_engine(usage: &mut HashMap<u32, f32>, name: &str, value: f64) {
    if !value.is_finite() || value < 0.0 {
        return;
    }
    let Some((pid, _)) = name
        .strip_prefix("pid_")
        .and_then(|name| name.split_once("_luid_"))
    else {
        return;
    };
    let Ok(pid @ 1..) = pid.parse::<u32>() else {
        return;
    };
    let value = value.min(100.0) as f32;
    // Load on different GPU engines can overlap. Use the busiest engine.
    let peak = usage.entry(pid).or_insert(value);
    *peak = peak.max(value);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tracks_busiest_engine_per_process_and_preserves_a_measured_zero() {
        let mut usage = HashMap::new();
        record_engine(
            &mut usage,
            "pid_25_luid_0x0_0xac_phys_0_eng_0_engtype_3D",
            74.0,
        );
        record_engine(
            &mut usage,
            "pid_25_luid_0x0_0xad_phys_0_eng_2_engtype_Copy",
            45.0,
        );
        record_engine(
            &mut usage,
            "pid_40_luid_0x0_0xac_phys_0_eng_0_engtype_3D",
            0.0,
        );
        record_engine(
            &mut usage,
            "pid_68_luid_0x0_0xac_phys_0_eng_0_engtype_3D",
            105.0,
        );
        record_engine(
            &mut usage,
            "pid_70_luid_0x0_0xac_phys_0_eng_0_engtype_3D",
            -1.0,
        );
        record_engine(
            &mut usage,
            "pid_71_luid_0x0_0xac_phys_0_eng_0_engtype_3D",
            f64::NAN,
        );
        record_engine(&mut usage, "_Total", 74.0);
        assert_eq!(usage, HashMap::from([(25, 74.0), (40, 0.0), (68, 100.0)]));
    }

    #[test]
    fn does_not_attach_a_sample_to_a_reused_or_unknown_pid_identity() {
        let snapshot = GpuSnapshot {
            usage: HashMap::from([(25, 30.0)]),
            started_at: 300,
            collected_at: Instant::now(),
        };
        assert_eq!(snapshot.usage(25, 299), Some(30.0));
        assert_eq!(snapshot.usage(25, 300), None);
        assert_eq!(snapshot.usage(25, 301), None);
        assert_eq!(snapshot.usage(25, 0), None);
        assert_eq!(snapshot.usage(26, 299), None);
    }
}
