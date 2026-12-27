use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

#[cfg(target_os = "windows")]
use std::{sync::mpsc, thread};

/// Fixed ETW session name so a leftover session from a prior crash can be stopped on startup.
pub(crate) const SESSION_NAME: &str = "NodeStatsProcessNetwork";

/// Canonical UUID of the `Microsoft-Windows-Kernel-Network` ETW provider.
/// Must be verified on Windows 11 before relying on runtime counts.
pub(crate) const PROVIDER_GUID_U128: u128 = 0x7dd42a49_5329_4832_8dfd_43d979153a88;

/// `KERNEL_NETWORK_KEYWORD_IPV4` and `KERNEL_NETWORK_KEYWORD_IPV6`.
#[cfg(target_os = "windows")]
const KEYWORD_IPV4: u64 = 0x10;
#[cfg(target_os = "windows")]
const KEYWORD_IPV6: u64 = 0x20;

const SAMPLE_INTERVAL: Duration = Duration::from_secs(1);
const MAX_SAMPLE_AGE: Duration = Duration::from_secs(3);
const ACTIVE_FOR: Duration = Duration::from_secs(65);
const RETRY_DELAY: Duration = Duration::from_secs(30);
const MAX_JS_SAFE_INT: u64 = (1 << 53) - 1;

/// User-facing explanation when the process lacks privileges to start a real-time ETW session.
pub(crate) const NEEDS_ADMIN_REASON: &str = "Needs administrator rights";

/// Win32 error codes mapped to [`UnavailableReason::NeedsAdmin`].
pub(crate) const ERROR_ACCESS_DENIED: u32 = 5;
pub(crate) const ERROR_PRIVILEGE_NOT_HELD: u32 = 1314;

/// A measured per-process network rate in bytes per second.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct NetworkRate {
    pub(crate) received_per_sec: u64,
    pub(crate) sent_per_sec: u64,
}

/// Snapshot of per-process network rates produced from one ETW sampling interval.
#[derive(Debug)]
pub(crate) struct NetworkSnapshot {
    rates: HashMap<(u32, u64), NetworkRate>,
    partial: bool,
    lost_events: u64,
    collected_at: Instant,
}

impl NetworkSnapshot {
    /// Returns the measured rate for `(pid, started)` only when both PID and start identity match.
    ///
    /// Never attributes traffic across a reused PID or to an unknown identity (`0`).
    pub(crate) fn rate(&self, pid: u32, started: u64) -> Option<NetworkRate> {
        if pid == 0 || started == 0 {
            return None;
        }
        self.rates.get(&(pid, started)).copied()
    }

    /// True when ETW reported lost events or lost buffers during this interval.
    pub(crate) fn partial(&self) -> bool {
        self.partial
    }

    /// Number of lost events/buffers observed during this interval.
    pub(crate) fn lost_events(&self) -> u64 {
        self.lost_events
    }
}

/// Why the Windows ETW per-process network session is currently unavailable.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum UnavailableReason {
    NeedsAdmin,
    SessionError(u32),
}

impl UnavailableReason {
    pub(crate) fn message(&self) -> String {
        match self {
            Self::NeedsAdmin => String::from(NEEDS_ADMIN_REASON),
            Self::SessionError(code) => format!("ETW session unavailable (error {code})"),
        }
    }
}

/// Current availability of the ETW collector.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) enum Availability {
    #[default]
    Unknown,
    Available,
    Unavailable(UnavailableReason),
}

impl Availability {
    pub(crate) fn unavailable_reason(&self) -> Option<String> {
        match self {
            Self::Unavailable(reason) => Some(reason.message()),
            Self::Unknown | Self::Available => None,
        }
    }
}

#[derive(Default)]
struct Shared {
    identities: Mutex<HashMap<u32, u64>>,
    latest: Mutex<Option<Arc<NetworkSnapshot>>>,
    availability: Mutex<Availability>,
}

/// Lazily started Windows ETW per-process network collector.
///
/// Mirrors [`crate::windows::process_gpu::ProcessGpu`]: starts on the first read, stops cleanly
/// after [`ACTIVE_FOR`] without reads, and stops any leftover session with [`SESSION_NAME`] before
/// starting a new one.
#[derive(Default)]
pub(crate) struct ProcessNetwork {
    shared: Arc<Shared>,
    #[cfg(target_os = "windows")]
    worker: Option<Worker>,
}

impl ProcessNetwork {
    /// Updates the live `(pid, started)` table, keeps the collector active, and returns the most
    /// recent fresh snapshot when available.
    pub(crate) fn read(&mut self, identities: &[(u32, u64)]) -> Option<Arc<NetworkSnapshot>> {
        {
            let mut live = self
                .shared
                .identities
                .lock()
                .unwrap_or_else(|e| e.into_inner());
            live.clear();
            for &(pid, started) in identities {
                if pid != 0 && started != 0 {
                    live.insert(pid, started);
                }
            }
        }
        #[cfg(target_os = "windows")]
        {
            let worker = self
                .worker
                .get_or_insert_with(|| Worker::start(Arc::clone(&self.shared)));
            if let Some(requests) = &worker.requests {
                let _ = requests.try_send(());
            }
        }
        self.shared
            .latest
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .filter(|snapshot| snapshot.collected_at.elapsed() < MAX_SAMPLE_AGE)
            .cloned()
    }

    /// Returns the human-readable reason when ETW collection is unavailable (for example,
    /// `"Needs administrator rights"` when run without elevation or Performance Log Users).
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn unavailable_reason(&self) -> Option<String> {
        self.shared
            .availability
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .unavailable_reason()
    }
}

/// Platform-independent parser for `Microsoft-Windows-Kernel-Network` ETW event records.
pub(crate) mod parser {
    use super::PROVIDER_GUID_U128;

    /// TCP/IPv4 send and receive event IDs (must be verified on Windows 11).
    pub(crate) const EVENT_TCP_IPV4_SEND: u16 = 10;
    pub(crate) const EVENT_TCP_IPV4_RECV: u16 = 11;
    /// TCP/IPv6 send and receive event IDs (must be verified on Windows 11).
    pub(crate) const EVENT_TCP_IPV6_SEND: u16 = 26;
    pub(crate) const EVENT_TCP_IPV6_RECV: u16 = 27;
    /// UDP/IPv4 send and receive event IDs (must be verified on Windows 11).
    pub(crate) const EVENT_UDP_IPV4_SEND: u16 = 42;
    pub(crate) const EVENT_UDP_IPV4_RECV: u16 = 43;
    /// UDP/IPv6 send and receive event IDs (must be verified on Windows 11).
    pub(crate) const EVENT_UDP_IPV6_SEND: u16 = 58;
    pub(crate) const EVENT_UDP_IPV6_RECV: u16 = 59;

    /// Minimum payload bytes required to decode `PID` (u32 at offset 0) and `size` (u32 at offset 4).
    pub(crate) const MIN_PAYLOAD_LEN: usize = 8;

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub(crate) enum Direction {
        Sent,
        Received,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub(crate) struct NetworkEvent {
        pub(crate) pid: u32,
        pub(crate) bytes: u64,
        pub(crate) direction: Direction,
        /// Event timestamp in 100 ns `FILETIME` ticks when `ClientContext = 2`.
        pub(crate) timestamp_100ns: u64,
    }

    /// Classifies an event ID from `Microsoft-Windows-Kernel-Network` into send/receive direction.
    ///
    /// Control events (connect, disconnect, accept, retransmit, etc.) return `None` so traffic is
    /// not double-counted.
    pub(crate) fn classify_event_id(event_id: u16) -> Option<Direction> {
        match event_id {
            EVENT_TCP_IPV4_SEND | EVENT_TCP_IPV6_SEND | EVENT_UDP_IPV4_SEND
            | EVENT_UDP_IPV6_SEND => Some(Direction::Sent),
            EVENT_TCP_IPV4_RECV | EVENT_TCP_IPV6_RECV | EVENT_UDP_IPV4_RECV
            | EVENT_UDP_IPV6_RECV => Some(Direction::Received),
            _ => None,
        }
    }

    /// Parses one raw ETW event record from `Microsoft-Windows-Kernel-Network`.
    ///
    /// Expects the standard payload prefix: little-endian `PID: u32` at offset 0 and
    /// `size: u32` at offset 4. Rejects non-matching providers, control events, truncated payloads,
    /// PID 0, and zero-byte events.
    pub(crate) fn parse_event(
        provider_guid_u128: u128,
        event_id: u16,
        timestamp_100ns: i64,
        user_data: &[u8],
    ) -> Option<NetworkEvent> {
        if provider_guid_u128 != PROVIDER_GUID_U128 {
            return None;
        }
        let direction = classify_event_id(event_id)?;
        if user_data.len() < MIN_PAYLOAD_LEN {
            return None;
        }
        let pid = u32::from_le_bytes(user_data[0..4].try_into().ok()?);
        let size = u32::from_le_bytes(user_data[4..8].try_into().ok()?);
        if pid == 0 || size == 0 {
            return None;
        }
        let timestamp_100ns = u64::try_from(timestamp_100ns).ok().unwrap_or(0);
        Some(NetworkEvent {
            pid,
            bytes: u64::from(size),
            direction,
            timestamp_100ns,
        })
    }
}

/// Platform-independent permission state machine, lost-event tracking, and identity-keyed rate
/// accumulator.
pub(crate) mod state {
    use super::{
        Availability, ERROR_ACCESS_DENIED, ERROR_PRIVILEGE_NOT_HELD, MAX_JS_SAFE_INT, NetworkRate,
        NetworkSnapshot, UnavailableReason,
        parser::{Direction, NetworkEvent},
    };
    use std::{
        collections::HashMap,
        time::{Duration, Instant},
    };

    /// Maps a Win32 error code from ETW session control/start into [`UnavailableReason`].
    pub(crate) fn reason_for_error(error: u32) -> UnavailableReason {
        match error {
            ERROR_ACCESS_DENIED | ERROR_PRIVILEGE_NOT_HELD => UnavailableReason::NeedsAdmin,
            other => UnavailableReason::SessionError(other),
        }
    }

    /// Tracks availability transitions so diagnostic logs fire once per state change.
    #[derive(Clone, Debug, Default)]
    pub(crate) struct PermissionState {
        current: Availability,
    }

    impl PermissionState {
        pub(crate) fn current(&self) -> &Availability {
            &self.current
        }

        #[cfg_attr(not(test), allow(dead_code))]
        pub(crate) fn unavailable_reason(&self) -> Option<String> {
            self.current.unavailable_reason()
        }

        /// Transitions to [`Availability::Available`]. Returns `true` if the state changed.
        pub(crate) fn mark_available(&mut self) -> bool {
            self.set(Availability::Available)
        }

        /// Transitions to [`Availability::Unavailable`] based on a Win32 error code.
        /// Returns `true` if the state changed.
        pub(crate) fn mark_error(&mut self, error: u32) -> bool {
            self.set(Availability::Unavailable(reason_for_error(error)))
        }

        /// Resets to [`Availability::Unknown`] after a clean idle shutdown.
        /// Returns `true` if the state changed.
        pub(crate) fn mark_idle(&mut self) -> bool {
            self.set(Availability::Unknown)
        }

        fn set(&mut self, next: Availability) -> bool {
            if self.current == next {
                return false;
            }
            self.current = next;
            true
        }
    }

    /// Computes per-interval lost-event deltas from cumulative ETW session counters.
    #[derive(Clone, Debug, Default)]
    pub(crate) struct LostEventTracker {
        previous_total: Option<u64>,
    }

    impl LostEventTracker {
        /// Updates the tracker with the current cumulative lost count and returns the delta for
        /// this interval.
        ///
        /// Handles non-monotonic resets (for example after a session restart) gracefully.
        pub(crate) fn update(&mut self, current_total: u64) -> u64 {
            let delta = match self.previous_total {
                None => current_total,
                Some(prev) if current_total >= prev => current_total - prev,
                // Counter reset (e.g., restarted ETW session): report current count as lost.
                Some(_) => current_total,
            };
            self.previous_total = Some(current_total);
            delta
        }

        pub(crate) fn reset(&mut self) {
            self.previous_total = None;
        }
    }

    #[derive(Clone, Copy, Debug, Default)]
    struct ByteTotals {
        received: u64,
        sent: u64,
    }

    /// Accumulates per-process network bytes keyed by `(pid, started)` to prevent attribution
    /// across reused PIDs.
    #[derive(Debug, Default)]
    pub(crate) struct RateAccumulator {
        buckets: HashMap<(u32, u64), ByteTotals>,
    }

    impl RateAccumulator {
        /// Records one parsed ETW event against `live_identities`.
        ///
        /// Drops events for unknown PIDs, unknown start identities (`0`), missing timestamps
        /// (`0`), or events whose timestamp precedes the current process's creation `FILETIME`
        /// (which guards against delayed events from a previous process that held the same PID).
        pub(crate) fn record(&mut self, event: NetworkEvent, live_identities: &HashMap<u32, u64>) {
            let Some(&started) = live_identities.get(&event.pid) else {
                return;
            };
            if started == 0 || event.timestamp_100ns == 0 || event.timestamp_100ns < started {
                return;
            }
            let entry = self.buckets.entry((event.pid, started)).or_default();
            match event.direction {
                Direction::Received => entry.received = entry.received.saturating_add(event.bytes),
                Direction::Sent => entry.sent = entry.sent.saturating_add(event.bytes),
            }
        }

        /// Converts accumulated bytes into bytes/sec, filters out stale identities, clears the
        /// buckets for the next interval, and attaches lost-event partial state.
        pub(crate) fn flush(
            &mut self,
            elapsed: Duration,
            lost_events: u64,
            live_identities: &HashMap<u32, u64>,
            collected_at: Instant,
        ) -> NetworkSnapshot {
            let buckets = std::mem::take(&mut self.buckets);
            let secs = elapsed.as_secs_f64();
            let mut rates = HashMap::new();
            if secs.is_finite() && secs > 0.0 {
                for ((pid, started), totals) in buckets {
                    if live_identities.get(&pid) != Some(&started) {
                        continue;
                    }
                    rates.insert(
                        (pid, started),
                        NetworkRate {
                            received_per_sec: bytes_per_sec(totals.received, secs),
                            sent_per_sec: bytes_per_sec(totals.sent, secs),
                        },
                    );
                }
            }
            NetworkSnapshot {
                rates,
                partial: lost_events > 0,
                lost_events,
                collected_at,
            }
        }

        pub(crate) fn clear(&mut self) {
            self.buckets.clear();
        }
    }

    fn bytes_per_sec(bytes: u64, secs: f64) -> u64 {
        let rate = (bytes as f64 / secs).round();
        if !rate.is_finite() || rate <= 0.0 {
            0
        } else if rate >= MAX_JS_SAFE_INT as f64 {
            MAX_JS_SAFE_INT
        } else {
            rate as u64
        }
    }
}

#[cfg(target_os = "windows")]
struct Worker {
    requests: Option<mpsc::SyncSender<()>>,
    handle: Option<thread::JoinHandle<()>>,
}

#[cfg(target_os = "windows")]
impl Drop for Worker {
    fn drop(&mut self) {
        // Disconnect the channel before joining so the worker exits and tears down ETW cleanly.
        drop(self.requests.take());
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

#[cfg(target_os = "windows")]
impl Worker {
    fn start(shared: Arc<Shared>) -> Self {
        let (requests, receiver) = mpsc::sync_channel(1);
        let handle = thread::Builder::new()
            .name("nodestats-win-etw-net".into())
            .spawn(move || {
                while receiver.recv().is_ok() {
                    if !Self::collect_while_active(&receiver, &shared) {
                        break;
                    }
                }
            })
            .ok();
        Self {
            requests: handle.is_some().then_some(requests),
            handle,
        }
    }

    fn collect_while_active(receiver: &mpsc::Receiver<()>, shared: &Arc<Shared>) -> bool {
        let mut active_until = Instant::now() + ACTIVE_FOR;
        let mut permission = state::PermissionState::default();
        let mut lost_tracker = state::LostEventTracker::default();
        let mut session: Option<etw::Session> = None;
        let mut previous_at: Option<Instant> = None;

        let apply_permission = |permission: &mut state::PermissionState,
                                result: Result<(), u32>| {
            let changed = match result {
                Ok(()) => permission.mark_available(),
                Err(err) => permission.mark_error(err),
            };
            if changed {
                let current = permission.current().clone();
                if let Some(reason) = current.unavailable_reason() {
                    eprintln!("Windows per-process network ETW unavailable: {reason}.");
                }
                *shared
                    .availability
                    .lock()
                    .unwrap_or_else(|e| e.into_inner()) = current;
            }
        };

        loop {
            let now = Instant::now();
            if session.is_none() {
                match etw::Session::start(Arc::clone(shared)) {
                    Ok(started) => {
                        lost_tracker.reset();
                        previous_at = Some(now);
                        apply_permission(&mut permission, Ok(()));
                        session = Some(started);
                    }
                    Err(err) => {
                        previous_at = None;
                        *shared.latest.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        apply_permission(&mut permission, Err(err));
                    }
                }
            } else if let Some(active) = &session {
                let collected_at = Instant::now();
                let elapsed = previous_at
                    .map(|prev| collected_at.saturating_duration_since(prev))
                    .unwrap_or(Duration::ZERO);
                previous_at = Some(collected_at);
                let lost_total = active.total_lost_events();
                let lost_delta = lost_tracker.update(lost_total);
                let snapshot = active.flush_snapshot(elapsed, lost_delta, collected_at);
                if snapshot.partial() {
                    eprintln!(
                        "Windows per-process network ETW lost {} event(s)/buffer(s) in the last interval; readings are partial.",
                        snapshot.lost_events()
                    );
                }
                *shared.latest.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(snapshot));
            }

            let next = if session.is_some() {
                now + SAMPLE_INTERVAL
            } else {
                now + RETRY_DELAY
            };
            loop {
                let wake_at = next.min(active_until);
                match receiver.recv_timeout(wake_at.saturating_duration_since(Instant::now())) {
                    Ok(()) => active_until = Instant::now() + ACTIVE_FOR,
                    Err(mpsc::RecvTimeoutError::Disconnected) => {
                        drop(session);
                        *shared.latest.lock().unwrap_or_else(|e| e.into_inner()) = None;
                        return false;
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => break,
                }
                if Instant::now() >= wake_at {
                    break;
                }
            }
            if Instant::now() >= active_until {
                drop(session);
                *shared.latest.lock().unwrap_or_else(|e| e.into_inner()) = None;
                if permission.mark_idle() {
                    *shared
                        .availability
                        .lock()
                        .unwrap_or_else(|e| e.into_inner()) = permission.current().clone();
                }
                return true;
            }
        }
    }
}

#[cfg(target_os = "windows")]
mod etw {
    use super::{
        KEYWORD_IPV4, KEYWORD_IPV6, PROVIDER_GUID_U128, SESSION_NAME, Shared, parser,
        state::RateAccumulator,
    };
    use std::{
        ffi::c_void,
        mem::size_of,
        ptr,
        sync::{
            Arc, Mutex,
            atomic::{AtomicU32, AtomicU64, Ordering},
        },
        thread,
        time::{Duration, Instant},
    };
    use windows_sys::{
        Win32::{
            Foundation::{ERROR_SUCCESS, ERROR_WMI_INSTANCE_NOT_FOUND},
            System::Diagnostics::Etw::{
                CONTROLTRACE_HANDLE, CloseTrace, ControlTraceW, EVENT_CONTROL_CODE_ENABLE_PROVIDER,
                EVENT_RECORD, EVENT_TRACE_CONTROL_QUERY, EVENT_TRACE_CONTROL_STOP,
                EVENT_TRACE_LOGFILEW, EVENT_TRACE_PROPERTIES, EVENT_TRACE_REAL_TIME_MODE,
                EnableTraceEx2, OpenTraceW, PROCESS_TRACE_MODE_EVENT_RECORD,
                PROCESS_TRACE_MODE_REAL_TIME, PROCESSTRACE_HANDLE, ProcessTrace, StartTraceW,
                TRACE_LEVEL_INFORMATION, WNODE_FLAG_TRACED_GUID,
            },
        },
        core::GUID,
    };

    const INVALID_PROCESSTRACE_HANDLE: u64 = u64::MAX;
    const PROVIDER_GUID: GUID = GUID::from_u128(PROVIDER_GUID_U128);
    /// `WNODE_HEADER.ClientContext = 2` requests system time (`FILETIME`, 100 ns ticks since
    /// 1601-01-01) so `EVENT_HEADER.TimeStamp` matches `GetProcessTimes`.
    const CLIENT_CONTEXT_SYSTEM_TIME: u32 = 2;

    struct PropertiesBuf {
        words: Vec<u64>,
        name_len_bytes: usize,
    }

    impl PropertiesBuf {
        fn new(session_name_w: &[u16]) -> Self {
            let name_len_bytes = std::mem::size_of_val(session_name_w);
            let total_bytes = size_of::<EVENT_TRACE_PROPERTIES>() + name_len_bytes;
            let words = vec![0u64; total_bytes.div_ceil(size_of::<u64>())];
            let mut buf = Self {
                words,
                name_len_bytes,
            };
            buf.reset(session_name_w);
            buf
        }

        fn reset(&mut self, session_name_w: &[u16]) {
            self.words.fill(0);
            let total_bytes = size_of::<EVENT_TRACE_PROPERTIES>() + self.name_len_bytes;
            let ptr = self.as_mut_ptr();
            unsafe {
                (*ptr).Wnode.BufferSize = total_bytes as u32;
                (*ptr).Wnode.Flags = WNODE_FLAG_TRACED_GUID;
                (*ptr).Wnode.ClientContext = CLIENT_CONTEXT_SYSTEM_TIME;
                (*ptr).LogFileMode = EVENT_TRACE_REAL_TIME_MODE;
                (*ptr).FlushTimer = 1;
                (*ptr).LogFileNameOffset = 0;
                (*ptr).LoggerNameOffset = size_of::<EVENT_TRACE_PROPERTIES>() as u32;
                let dst = (ptr as *mut u8).add(size_of::<EVENT_TRACE_PROPERTIES>()) as *mut u16;
                ptr::copy_nonoverlapping(session_name_w.as_ptr(), dst, session_name_w.len());
            }
        }

        fn as_mut_ptr(&mut self) -> *mut EVENT_TRACE_PROPERTIES {
            self.words.as_mut_ptr().cast()
        }

        fn as_ref(&self) -> &EVENT_TRACE_PROPERTIES {
            unsafe { &*self.words.as_ptr().cast::<EVENT_TRACE_PROPERTIES>() }
        }
    }

    struct Sink {
        shared: Arc<Shared>,
        accumulator: Mutex<RateAccumulator>,
        consumer_events_lost: AtomicU32,
    }

    pub(super) struct Session {
        handle: CONTROLTRACE_HANDLE,
        name_w: Vec<u16>,
        trace_handle: Arc<AtomicU64>,
        sink: Arc<Sink>,
        consumer: Option<thread::JoinHandle<()>>,
    }

    impl Session {
        pub(super) fn start(shared: Arc<Shared>) -> Result<Self, u32> {
            let name_w: Vec<u16> = SESSION_NAME.encode_utf16().chain([0]).collect();
            stop_leftover_session(&name_w)?;

            let mut props = PropertiesBuf::new(&name_w);
            let mut handle = CONTROLTRACE_HANDLE::default();
            let rc = unsafe { StartTraceW(&mut handle, name_w.as_ptr(), props.as_mut_ptr()) };
            if rc != ERROR_SUCCESS {
                return Err(rc);
            }

            let sink = Arc::new(Sink {
                shared,
                accumulator: Mutex::new(RateAccumulator::default()),
                consumer_events_lost: AtomicU32::new(0),
            });
            let trace_handle = Arc::new(AtomicU64::new(INVALID_PROCESSTRACE_HANDLE));

            let mut session = Self {
                handle,
                name_w,
                trace_handle: Arc::clone(&trace_handle),
                sink: Arc::clone(&sink),
                consumer: None,
            };

            let rc = unsafe {
                EnableTraceEx2(
                    session.handle,
                    &PROVIDER_GUID,
                    EVENT_CONTROL_CODE_ENABLE_PROVIDER,
                    TRACE_LEVEL_INFORMATION as u8,
                    KEYWORD_IPV4 | KEYWORD_IPV6,
                    0,
                    0,
                    ptr::null(),
                )
            };
            if rc != ERROR_SUCCESS {
                return Err(rc);
            }

            let consumer_name = session.name_w.clone();
            let consumer_sink = Arc::clone(&sink);
            let consumer_handle = Arc::clone(&trace_handle);
            let consumer = thread::Builder::new()
                .name("nodestats-win-etw-consumer".into())
                .spawn(move || consume_loop(consumer_name, consumer_sink, consumer_handle))
                .map_err(|_| 14u32)?;
            session.consumer = Some(consumer);
            Ok(session)
        }

        pub(super) fn total_lost_events(&self) -> u64 {
            let mut props = PropertiesBuf::new(&self.name_w);
            let rc = unsafe {
                ControlTraceW(
                    self.handle,
                    self.name_w.as_ptr(),
                    props.as_mut_ptr(),
                    EVENT_TRACE_CONTROL_QUERY,
                )
            };
            let consumer_lost = self.sink.consumer_events_lost.load(Ordering::Relaxed);
            if rc != ERROR_SUCCESS {
                return u64::from(consumer_lost);
            }
            let p = props.as_ref();
            u64::from(p.EventsLost.max(consumer_lost))
                .saturating_add(u64::from(p.LogBuffersLost))
                .saturating_add(u64::from(p.RealTimeBuffersLost))
        }

        pub(super) fn flush_snapshot(
            &self,
            elapsed: Duration,
            lost_events: u64,
            collected_at: Instant,
        ) -> super::NetworkSnapshot {
            let live = self
                .sink
                .shared
                .identities
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone();
            self.sink
                .accumulator
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .flush(elapsed, lost_events, &live, collected_at)
        }
    }

    impl Drop for Session {
        fn drop(&mut self) {
            let mut props = PropertiesBuf::new(&self.name_w);
            unsafe {
                ControlTraceW(
                    self.handle,
                    self.name_w.as_ptr(),
                    props.as_mut_ptr(),
                    EVENT_TRACE_CONTROL_STOP,
                );
            }
            let raw_trace = self
                .trace_handle
                .swap(INVALID_PROCESSTRACE_HANDLE, Ordering::AcqRel);
            if raw_trace != INVALID_PROCESSTRACE_HANDLE {
                unsafe {
                    CloseTrace(PROCESSTRACE_HANDLE { Value: raw_trace });
                }
            }
            if let Some(consumer) = self.consumer.take() {
                let _ = consumer.join();
            }
            self.sink
                .accumulator
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clear();
        }
    }

    fn stop_leftover_session(name_w: &[u16]) -> Result<(), u32> {
        let mut props = PropertiesBuf::new(name_w);
        let rc = unsafe {
            ControlTraceW(
                CONTROLTRACE_HANDLE { Value: 0 },
                name_w.as_ptr(),
                props.as_mut_ptr(),
                EVENT_TRACE_CONTROL_STOP,
            )
        };
        if rc == ERROR_SUCCESS || rc == ERROR_WMI_INSTANCE_NOT_FOUND {
            Ok(())
        } else {
            Err(rc)
        }
    }

    fn consume_loop(mut name_w: Vec<u16>, sink: Arc<Sink>, trace_handle_slot: Arc<AtomicU64>) {
        let mut logfile = EVENT_TRACE_LOGFILEW {
            LoggerName: name_w.as_mut_ptr(),
            BufferCallback: Some(buffer_callback),
            // `sink` is owned by this thread for the entire duration of `ProcessTrace`, so the raw
            // pointer stays valid for every callback invocation.
            Context: Arc::as_ptr(&sink) as *mut c_void,
            ..Default::default()
        };
        logfile.Anonymous1.ProcessTraceMode =
            PROCESS_TRACE_MODE_REAL_TIME | PROCESS_TRACE_MODE_EVENT_RECORD;
        logfile.Anonymous2.EventRecordCallback = Some(event_record_callback);

        let handle = unsafe { OpenTraceW(&mut logfile) };
        if handle.Value == INVALID_PROCESSTRACE_HANDLE {
            return;
        }
        trace_handle_slot.store(handle.Value, Ordering::Release);
        unsafe {
            ProcessTrace(&handle, 1, ptr::null(), ptr::null());
        }
        let remaining = trace_handle_slot.swap(INVALID_PROCESSTRACE_HANDLE, Ordering::AcqRel);
        if remaining != INVALID_PROCESSTRACE_HANDLE {
            unsafe {
                CloseTrace(PROCESSTRACE_HANDLE { Value: remaining });
            }
        }
    }

    fn guid_to_u128(guid: GUID) -> u128 {
        ((u128::from(guid.data1)) << 96)
            | ((u128::from(guid.data2)) << 80)
            | ((u128::from(guid.data3)) << 64)
            | (u128::from(u64::from_be_bytes(guid.data4)))
    }

    unsafe extern "system" fn buffer_callback(logfile: *mut EVENT_TRACE_LOGFILEW) -> u32 {
        if let Some(logfile) = unsafe { logfile.as_ref() }
            && !logfile.Context.is_null()
        {
            let sink = unsafe { &*(logfile.Context as *const Sink) };
            sink.consumer_events_lost
                .fetch_max(logfile.EventsLost, Ordering::Relaxed);
        }
        1
    }

    unsafe extern "system" fn event_record_callback(record: *mut EVENT_RECORD) {
        let Some(record) = (unsafe { record.as_ref() }) else {
            return;
        };
        if record.UserContext.is_null()
            || record.UserData.is_null()
            || (record.UserDataLength as usize) < parser::MIN_PAYLOAD_LEN
        {
            return;
        }
        let data = unsafe {
            std::slice::from_raw_parts(record.UserData.cast::<u8>(), record.UserDataLength as usize)
        };
        let Some(event) = parser::parse_event(
            guid_to_u128(record.EventHeader.ProviderId),
            record.EventHeader.EventDescriptor.Id,
            record.EventHeader.TimeStamp,
            data,
        ) else {
            return;
        };
        let sink = unsafe { &*(record.UserContext as *const Sink) };
        let live = sink
            .shared
            .identities
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        sink.accumulator
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .record(event, &live);
    }
}

#[cfg(test)]
mod tests {
    use super::{
        Availability, ERROR_ACCESS_DENIED, ERROR_PRIVILEGE_NOT_HELD, MAX_JS_SAFE_INT,
        NEEDS_ADMIN_REASON, NetworkRate, NetworkSnapshot, PROVIDER_GUID_U128, ProcessNetwork,
        UnavailableReason,
        parser::{
            self, Direction, EVENT_TCP_IPV4_RECV, EVENT_TCP_IPV4_SEND, EVENT_TCP_IPV6_RECV,
            EVENT_TCP_IPV6_SEND, EVENT_UDP_IPV4_RECV, EVENT_UDP_IPV4_SEND, EVENT_UDP_IPV6_RECV,
            EVENT_UDP_IPV6_SEND, NetworkEvent,
        },
        state::{LostEventTracker, PermissionState, RateAccumulator},
    };
    use std::{
        collections::HashMap,
        time::{Duration, Instant},
    };

    fn payload(pid: u32, size: u32, extra: &[u8]) -> Vec<u8> {
        let mut buf = Vec::with_capacity(8 + extra.len());
        buf.extend_from_slice(&pid.to_le_bytes());
        buf.extend_from_slice(&size.to_le_bytes());
        buf.extend_from_slice(extra);
        buf
    }

    #[test]
    fn parses_tcp_and_udp_ipv4_ipv6_send_and_receive_events() {
        let cases = [
            (EVENT_TCP_IPV4_SEND, Direction::Sent),
            (EVENT_TCP_IPV4_RECV, Direction::Received),
            (EVENT_TCP_IPV6_SEND, Direction::Sent),
            (EVENT_TCP_IPV6_RECV, Direction::Received),
            (EVENT_UDP_IPV4_SEND, Direction::Sent),
            (EVENT_UDP_IPV4_RECV, Direction::Received),
            (EVENT_UDP_IPV6_SEND, Direction::Sent),
            (EVENT_UDP_IPV6_RECV, Direction::Received),
        ];
        for (event_id, expected_dir) in cases {
            let parsed = parser::parse_event(
                PROVIDER_GUID_U128,
                event_id,
                133_000_000_000_000_000,
                &payload(420, 1460, &[0; 16]),
            );
            assert_eq!(
                parsed,
                Some(NetworkEvent {
                    pid: 420,
                    bytes: 1460,
                    direction: expected_dir,
                    timestamp_100ns: 133_000_000_000_000_000,
                }),
                "event_id={event_id}"
            );
        }
    }

    #[test]
    fn rejects_wrong_provider_control_events_truncated_payloads_and_zero_values() {
        let valid = payload(420, 512, &[]);
        // Wrong provider GUID.
        assert_eq!(
            parser::parse_event(0x1234, EVENT_TCP_IPV4_SEND, 100, &valid),
            None
        );
        // Control/retransmit event IDs (connect=12, disconnect=13, retransmit=14, accept=15).
        for control_id in [12, 13, 14, 15, 16, 17, 18, 99] {
            assert_eq!(
                parser::parse_event(PROVIDER_GUID_U128, control_id, 100, &valid),
                None,
                "control_id={control_id}"
            );
        }
        // Truncated payload (< 8 bytes).
        assert_eq!(
            parser::parse_event(PROVIDER_GUID_U128, EVENT_TCP_IPV4_SEND, 100, &valid[..7]),
            None
        );
        // PID 0 and size 0.
        assert_eq!(
            parser::parse_event(
                PROVIDER_GUID_U128,
                EVENT_TCP_IPV4_SEND,
                100,
                &payload(0, 512, &[])
            ),
            None
        );
        assert_eq!(
            parser::parse_event(
                PROVIDER_GUID_U128,
                EVENT_TCP_IPV4_SEND,
                100,
                &payload(420, 0, &[])
            ),
            None
        );
        // Negative timestamp yields 0 and is rejected later by the identity matcher.
        assert_eq!(
            parser::parse_event(PROVIDER_GUID_U128, EVENT_TCP_IPV4_SEND, -5, &valid)
                .map(|event| event.timestamp_100ns),
            Some(0)
        );
    }

    #[test]
    fn calculates_rates_and_never_attributes_traffic_across_reused_pid() {
        let mut acc = RateAccumulator::default();
        let initial = HashMap::from([(25, 1_000), (40, 500)]);

        // Valid events for pid 25 (started=1000).
        acc.record(
            NetworkEvent {
                pid: 25,
                bytes: 2_000,
                direction: Direction::Received,
                timestamp_100ns: 1_000,
            },
            &initial,
        );
        acc.record(
            NetworkEvent {
                pid: 25,
                bytes: 1_000,
                direction: Direction::Sent,
                timestamp_100ns: 1_200,
            },
            &initial,
        );
        // Event predating process start must be dropped (late event from prior PID owner).
        acc.record(
            NetworkEvent {
                pid: 25,
                bytes: 9_999,
                direction: Direction::Received,
                timestamp_100ns: 999,
            },
            &initial,
        );
        // Missing timestamp or unknown PID must be dropped.
        acc.record(
            NetworkEvent {
                pid: 25,
                bytes: 9_999,
                direction: Direction::Sent,
                timestamp_100ns: 0,
            },
            &initial,
        );
        acc.record(
            NetworkEvent {
                pid: 999,
                bytes: 500,
                direction: Direction::Sent,
                timestamp_100ns: 1_500,
            },
            &initial,
        );

        let snap = acc.flush(Duration::from_secs(2), 0, &initial, Instant::now());
        assert!(!snap.partial());
        assert_eq!(snap.lost_events(), 0);
        assert_eq!(
            snap.rate(25, 1_000),
            Some(NetworkRate {
                received_per_sec: 1_000,
                sent_per_sec: 500,
            })
        );
        // Reused PID (different start identity) or unknown identity must never match.
        assert_eq!(snap.rate(25, 2_000), None);
        assert_eq!(snap.rate(25, 0), None);
        assert_eq!(snap.rate(40, 500), None);

        // If PID 25 is replaced before flush, old-identity buckets are discarded on flush.
        acc.record(
            NetworkEvent {
                pid: 25,
                bytes: 4_000,
                direction: Direction::Received,
                timestamp_100ns: 1_500,
            },
            &initial,
        );
        let replaced = HashMap::from([(25, 2_000)]);
        let after = acc.flush(Duration::from_secs(1), 0, &replaced, Instant::now());
        assert_eq!(after.rate(25, 1_000), None);
        assert_eq!(after.rate(25, 2_000), None);
    }

    #[test]
    fn clamps_extreme_rates_and_ignores_zero_elapsed_intervals() {
        let mut acc = RateAccumulator::default();
        let live = HashMap::from([(7, 100)]);
        acc.record(
            NetworkEvent {
                pid: 7,
                bytes: u64::MAX,
                direction: Direction::Received,
                timestamp_100ns: 200,
            },
            &live,
        );
        let zero_elapsed = acc.flush(Duration::ZERO, 0, &live, Instant::now());
        assert_eq!(zero_elapsed.rate(7, 100), None);

        acc.record(
            NetworkEvent {
                pid: 7,
                bytes: u64::MAX,
                direction: Direction::Sent,
                timestamp_100ns: 200,
            },
            &live,
        );
        let clamped = acc.flush(Duration::from_secs(1), 0, &live, Instant::now());
        assert_eq!(
            clamped.rate(7, 100),
            Some(NetworkRate {
                received_per_sec: 0,
                sent_per_sec: MAX_JS_SAFE_INT,
            })
        );
    }

    #[test]
    fn marks_snapshot_partial_when_events_or_buffers_are_lost_and_handles_resets() {
        let mut tracker = LostEventTracker::default();
        assert_eq!(tracker.update(0), 0);
        assert_eq!(tracker.update(0), 0);
        assert_eq!(tracker.update(5), 5);
        assert_eq!(tracker.update(5), 0);
        assert_eq!(tracker.update(12), 7);
        // Session restarted: cumulative counter dropped from 12 to 2.
        assert_eq!(tracker.update(2), 2);
        tracker.reset();
        assert_eq!(tracker.update(0), 0);

        let mut acc = RateAccumulator::default();
        let live = HashMap::from([(10, 50)]);
        acc.record(
            NetworkEvent {
                pid: 10,
                bytes: 1024,
                direction: Direction::Received,
                timestamp_100ns: 100,
            },
            &live,
        );
        let partial = acc.flush(Duration::from_secs(1), 5, &live, Instant::now());
        assert!(partial.partial());
        assert_eq!(partial.lost_events(), 5);
        assert_eq!(
            partial.rate(10, 50),
            Some(NetworkRate {
                received_per_sec: 1024,
                sent_per_sec: 0,
            })
        );
    }

    #[test]
    fn permission_state_maps_access_denied_to_needs_admin_and_deduplicates_transitions() {
        let mut state = PermissionState::default();
        assert_eq!(state.current(), &Availability::Unknown);
        assert_eq!(state.unavailable_reason(), None);

        assert!(state.mark_error(ERROR_ACCESS_DENIED));
        assert!(!state.mark_error(ERROR_ACCESS_DENIED));
        assert_eq!(
            state.current(),
            &Availability::Unavailable(UnavailableReason::NeedsAdmin)
        );
        assert_eq!(
            state.unavailable_reason().as_deref(),
            Some(NEEDS_ADMIN_REASON)
        );

        // Both access-denied error codes map to NeedsAdmin, so no redundant transition.
        assert!(!state.mark_error(ERROR_PRIVILEGE_NOT_HELD));
        assert_eq!(
            state.unavailable_reason().as_deref(),
            Some("Needs administrator rights")
        );

        assert!(state.mark_error(1450));
        assert_eq!(
            state.unavailable_reason().as_deref(),
            Some("ETW session unavailable (error 1450)")
        );

        assert!(state.mark_available());
        assert!(!state.mark_available());
        assert_eq!(state.unavailable_reason(), None);

        assert!(state.mark_idle());
        assert_eq!(state.current(), &Availability::Unknown);
    }

    #[test]
    fn process_network_exposes_unavailable_reason_and_filters_stale_snapshots() {
        let mut collector = ProcessNetwork::default();
        assert_eq!(collector.unavailable_reason(), None);
        assert!(collector.read(&[(25, 100)]).is_none());

        *collector.shared.availability.lock().unwrap() =
            Availability::Unavailable(UnavailableReason::NeedsAdmin);
        assert_eq!(
            collector.unavailable_reason().as_deref(),
            Some(NEEDS_ADMIN_REASON)
        );

        let mut rates = HashMap::new();
        rates.insert(
            (25, 100),
            NetworkRate {
                received_per_sec: 300,
                sent_per_sec: 150,
            },
        );
        *collector.shared.latest.lock().unwrap() = Some(std::sync::Arc::new(NetworkSnapshot {
            rates,
            partial: false,
            lost_events: 0,
            collected_at: Instant::now() - Duration::from_secs(10),
        }));
        // Stale snapshots (> MAX_SAMPLE_AGE) are not returned.
        assert!(collector.read(&[(25, 100)]).is_none());
    }
}
