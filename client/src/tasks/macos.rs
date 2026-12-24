use super::{ProcessReading, platform};
use crate::platform::probe_runtime;
use serde::Deserialize;
use std::{
    collections::HashMap,
    ffi::c_void,
    sync::{Arc, Mutex, Weak},
    thread,
    time::{Duration, Instant},
};

const INTERVAL: Duration = Duration::from_secs(1);
const LOCAL_IDLE: Duration = Duration::from_secs(5);
const REMOTE_IDLE: Duration = Duration::from_secs(65);
const MAX_READING_AGE: Duration = Duration::from_secs(4);
const MAX_JS_SAFE_INT: u64 = (1 << 53) - 1;

#[derive(Default)]
pub(super) struct Collector {
    shared: Arc<Mutex<State>>,
    remote: bool,
}

#[derive(Default)]
struct State {
    requested: Option<Instant>,
    processes: Vec<(u32, u64)>,
    latest: Option<Snapshot>,
    polling: bool,
}

struct Snapshot {
    at: Instant,
    readings: HashMap<u32, (u64, ProcessReading)>,
}

impl Collector {
    pub(super) fn keep_warm(&mut self) {
        self.remote = true;
    }

    pub(super) fn read(&mut self, pids: &[(u32, u64)]) -> HashMap<u32, ProcessReading> {
        let mut state = self.shared.lock().unwrap();
        state.requested = Some(Instant::now());
        state.processes.clear();
        state.processes.extend_from_slice(pids);
        if !state.polling && !pids.is_empty() {
            let shared = Arc::downgrade(&self.shared);
            let idle = if self.remote { REMOTE_IDLE } else { LOCAL_IDLE };
            state.polling = thread::Builder::new()
                .name("nodestats-task-macos".into())
                .spawn(move || poll(shared, idle))
                .is_ok();
        }
        let Some(snapshot) = &state.latest else {
            return HashMap::new();
        };
        if snapshot.at.elapsed() > MAX_READING_AGE {
            return HashMap::new();
        }
        pids.iter()
            .filter_map(|(pid, start)| {
                let (sample_start, reading) = snapshot.readings.get(pid)?;
                (sample_start == start).then_some((*pid, *reading))
            })
            .collect()
    }
}

fn poll(shared: Weak<Mutex<State>>, idle: Duration) {
    let has_agx = probe_runtime(
        "/usr/sbin/ioreg",
        &["-a", "-r", "-d", "1", "-c", "AGXAccelerator", "-w0"],
        Duration::from_millis(450),
        false,
    )
    .is_some_and(|bytes| !bytes.is_empty());
    loop {
        let mut processes = {
            let Some(shared) = shared.upgrade() else {
                return;
            };
            let mut state = shared.lock().unwrap();
            if state.processes.is_empty() || state.requested.is_none_or(|at| at.elapsed() >= idle) {
                state.polling = false;
                return;
            }
            state.processes.clone()
        };
        processes.retain(|&(pid, start)| platform::identity(pid) == Some(start));

        let before_gpu = has_agx.then(gpu_snapshot).unwrap_or_default();
        let before_at = Instant::now();
        let network = network_sample();
        thread::sleep(INTERVAL.saturating_sub(before_at.elapsed()));
        let after_gpu = has_agx.then(gpu_snapshot).unwrap_or_default();
        let after_at = Instant::now();
        let elapsed = after_at.duration_since(before_at);
        let readings = processes
            .into_iter()
            .filter(|&(pid, start)| platform::identity(pid) == Some(start))
            .map(|(pid, start)| {
                let (received, sent) = network.get(&pid).copied().unwrap_or_default();
                let reading = ProcessReading {
                    gpu_percent: gpu_percent(before_gpu.get(&pid), after_gpu.get(&pid), elapsed),
                    network_received_per_sec: received,
                    network_sent_per_sec: sent,
                };
                (pid, (start, reading))
            })
            .collect();
        if let Some(shared) = shared.upgrade() {
            shared.lock().unwrap().latest = Some(Snapshot {
                at: after_at,
                readings,
            });
        }
    }
}

type NetworkReading = (Option<u64>, Option<u64>);

fn network_sample() -> HashMap<u32, NetworkReading> {
    // The first logger frame is cumulative. Delta mode's second frame also
    // captures traffic from TCP/UDP sockets that closed within the second.
    probe_runtime(
        "/usr/bin/nettop",
        &[
            "-P",
            "-L",
            "2",
            "-n",
            "-x",
            "-d",
            "-s",
            "1",
            "-J",
            "bytes_in,bytes_out",
        ],
        Duration::from_millis(2500),
        false,
    )
    .and_then(|bytes| std::str::from_utf8(&bytes).ok().map(network_rates))
    .unwrap_or_default()
}

fn network_rates(csv: &str) -> HashMap<u32, NetworkReading> {
    let mut frames = 0;
    let mut receive_first = true;
    let mut readings = HashMap::new();
    for line in csv.lines() {
        let columns = line.strip_suffix(',').unwrap_or(line);
        if columns == ",bytes_in,bytes_out" || columns == ",bytes_out,bytes_in" {
            frames += 1;
            receive_first = columns.starts_with(",bytes_in");
            readings.clear();
            continue;
        }
        if frames != 2 {
            continue;
        }
        // Split from the end since an executable name can contain commas.
        let mut parts = columns.rsplitn(3, ',');
        let (Some(second), Some(first), Some(label)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        let Some(pid) = label
            .trim_matches('"')
            .rsplit_once('.')
            .and_then(|(_, pid)| pid.parse::<u32>().ok())
            .filter(|&pid| pid != 0)
        else {
            continue;
        };
        let read = |value: &str| {
            value
                .trim()
                .parse::<u64>()
                .ok()
                .map(|n| n.min(MAX_JS_SAFE_INT))
        };
        let pair = if receive_first {
            (read(first), read(second))
        } else {
            (read(second), read(first))
        };
        readings
            .entry(pid)
            .and_modify(|pair| *pair = (None, None))
            .or_insert(pair);
    }
    readings
}

#[derive(Deserialize)]
struct GpuUsage {
    #[serde(rename = "accumulatedGPUTime")]
    total_ns: u64,
}

#[derive(Deserialize)]
struct GpuClient {
    #[serde(rename = "IORegistryEntryID")]
    id: u64,
    #[serde(rename = "IOUserClientCreator")]
    creator: Option<String>,
    #[serde(rename = "AppUsage")]
    usage: Option<Vec<GpuUsage>>,
}

type GpuCounters = HashMap<u32, HashMap<u64, (usize, u64)>>;

fn gpu_snapshot() -> GpuCounters {
    probe_runtime(
        "/usr/sbin/ioreg",
        &["-a", "-r", "-d", "1", "-c", "AGXDeviceUserClient", "-w0"],
        Duration::from_millis(450),
        false,
    )
    .and_then(|bytes| plist::from_bytes::<Vec<GpuClient>>(&bytes).ok())
    .map(gpu_counters)
    .unwrap_or_default()
}

fn gpu_counters(clients: Vec<GpuClient>) -> GpuCounters {
    let mut counters = GpuCounters::new();
    for client in clients {
        let pid = client.creator.as_deref().and_then(|creator| {
            let (pid, _) = creator.strip_prefix("pid ")?.split_once(',')?;
            pid.parse::<u32>().ok().filter(|&pid| pid != 0)
        });
        if let (Some(pid), Some(usage)) = (pid, client.usage) {
            let total = usage
                .iter()
                .map(|entry| entry.total_ns)
                .fold(0, u64::saturating_add);
            counters
                .entry(pid)
                .or_default()
                .insert(client.id, (usage.len(), total));
        }
    }
    counters
}

fn gpu_percent(
    before: Option<&HashMap<u64, (usize, u64)>>,
    after: Option<&HashMap<u64, (usize, u64)>>,
    elapsed: Duration,
) -> Option<f64> {
    let (before, after) = before.zip(after)?;
    if before.is_empty() || before.len() != after.len() || elapsed.is_zero() {
        return None;
    }
    // AGX reports accumulated execution time in ns for its command queues.
    // Avoid calculating a rate across a disappearing client or a queue reset.
    let time = after.iter().try_fold(0_u64, |sum, (id, (queues, now))| {
        let (last_queues, last) = before.get(id)?;
        if queues != last_queues {
            return None;
        }
        sum.checked_add(now.checked_sub(*last)?)
    })?;
    Some((time as f64 / (elapsed.as_secs_f64() * 1_000_000_000.0) * 100.0).clamp(0.0, 100.0))
}

/// Result of attempting a graceful quit on macOS via `NSRunningApplication.terminate`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum AppTerminateOutcome {
    /// LaunchServices accepted the polite quit request for this GUI application.
    Requested,
    /// The PID does not correspond to a running GUI application (use `SIGTERM`).
    NotGuiApp,
    /// The process identity changed before the request was sent.
    Unavailable,
}

/// Attempts to gracefully quit a macOS GUI application via `NSRunningApplication.terminate`
/// without invoking Apple Events / Automation prompts.
///
/// Falls back to [`AppTerminateOutcome::NotGuiApp`] when AppKit or the runtime lookup cannot find
/// a registered GUI application for `pid`, so the caller can send `SIGTERM` instead.
pub(super) fn request_app_terminate(pid: u32, expected: u64) -> AppTerminateOutcome {
    type ObjcGetClassFn = unsafe extern "C" fn(*const std::ffi::c_char) -> *mut c_void;
    type SelRegisterNameFn = unsafe extern "C" fn(*const std::ffi::c_char) -> *mut c_void;
    type MsgSendPidFn = unsafe extern "C" fn(*mut c_void, *mut c_void, i32) -> *mut c_void;
    type MsgSendBoolFn = unsafe extern "C" fn(*mut c_void, *mut c_void) -> i8;
    type MsgSendIntFn = unsafe extern "C" fn(*mut c_void, *mut c_void) -> isize;

    if platform::identity(pid) != Some(expected) {
        return AppTerminateOutcome::Unavailable;
    }

    // SAFETY: Loading system frameworks and invoking standard Objective-C selectors on
    // `NSRunningApplication` with validated signatures. AppKit is kept loaded for the call.
    unsafe {
        let Ok(_appkit) =
            libloading::Library::new("/System/Library/Frameworks/AppKit.framework/AppKit")
        else {
            return AppTerminateOutcome::NotGuiApp;
        };
        let Ok(objc) = libloading::Library::new("/usr/lib/libobjc.A.dylib") else {
            return AppTerminateOutcome::NotGuiApp;
        };
        let Ok(objc_get_class) = objc.get::<ObjcGetClassFn>(b"objc_getClass\0") else {
            return AppTerminateOutcome::NotGuiApp;
        };
        let Ok(sel_register_name) = objc.get::<SelRegisterNameFn>(b"sel_registerName\0") else {
            return AppTerminateOutcome::NotGuiApp;
        };
        let Ok(objc_msg_send) = objc.get::<*const c_void>(b"objc_msgSend\0") else {
            return AppTerminateOutcome::NotGuiApp;
        };
        let msg_send_addr = *objc_msg_send;
        if msg_send_addr.is_null() {
            return AppTerminateOutcome::NotGuiApp;
        }

        let cls = objc_get_class(c"NSRunningApplication".as_ptr());
        if cls.is_null() {
            return AppTerminateOutcome::NotGuiApp;
        }
        let sel_lookup = sel_register_name(c"runningApplicationWithProcessIdentifier:".as_ptr());
        let sel_policy = sel_register_name(c"activationPolicy".as_ptr());
        let sel_terminate = sel_register_name(c"terminate".as_ptr());
        if sel_lookup.is_null() || sel_policy.is_null() || sel_terminate.is_null() {
            return AppTerminateOutcome::NotGuiApp;
        }

        let msg_send_pid: MsgSendPidFn = std::mem::transmute(msg_send_addr);
        let app = msg_send_pid(cls, sel_lookup, pid as i32);
        if app.is_null() {
            return AppTerminateOutcome::NotGuiApp;
        }

        // Only use the AppKit quit path for regular/accessory GUI apps. Prohibited helper
        // processes (activationPolicy == 2) are better signaled with SIGTERM.
        let msg_send_int: MsgSendIntFn = std::mem::transmute(msg_send_addr);
        let policy = msg_send_int(app, sel_policy);
        if policy == 2 {
            return AppTerminateOutcome::NotGuiApp;
        }

        if platform::identity(pid) != Some(expected) {
            return AppTerminateOutcome::Unavailable;
        }

        let msg_send_bool: MsgSendBoolFn = std::mem::transmute(msg_send_addr);
        if msg_send_bool(app, sel_terminate) != 0 {
            AppTerminateOutcome::Requested
        } else {
            AppTerminateOutcome::NotGuiApp
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nettop_uses_only_delta_frame_and_matches_columns_by_name() {
        let output = concat!(
            ",bytes_in,bytes_out,\n",
            "Background.13,10000000,20000000,\n",
            "Browser.124,999,999,\n",
            ",bytes_out,bytes_in,\n",
            "Browser, Helper.124,1024,0,\n",
            "Background.13,-1,22,\n",
            "Partial.601,,72,\n",
            "Unknown.44,wrong,2,\n",
            "Unknown.44,wrong,4,\n",
        );
        let rates = network_rates(output);
        assert_eq!(rates[&124], (Some(0), Some(1024)));
        assert_eq!(rates[&13], (Some(22), None));
        assert_eq!(rates[&601], (Some(72), None));
        assert_eq!(rates[&44], (None, None));
        assert!(network_rates(",bytes_in,bytes_out,\nBrowser.12,12,24,\n").is_empty());
    }

    #[test]
    fn gpu_time_counts_only_unchanged_clients_and_queue_sets() {
        let before = HashMap::from([(1, (2, 200_000_000)), (2, (0, 0))]);
        let elapsed = Duration::from_secs(2);
        let gpu =
            |after: &HashMap<u64, (usize, u64)>| gpu_percent(Some(&before), Some(after), elapsed);
        assert_eq!(
            gpu(&HashMap::from([(1, (2, 700_000_000)), (2, (0, 0))])),
            Some(25.0)
        );
        assert_eq!(gpu(&before), Some(0.0));
        assert_eq!(gpu(&HashMap::from([(1, (2, 4)), (2, (0, 0))])), None);
        assert_eq!(
            gpu(&HashMap::from([(1, (3, 700_000_000)), (2, (0, 0))])),
            None
        );
        assert_eq!(
            gpu(&HashMap::from([(1, (2, 700_000_000)), (3, (0, 0))])),
            None
        );
    }

    #[test]
    fn non_gui_process_returns_not_gui_app_without_prompting() {
        let Ok(mut child) = std::process::Command::new("/bin/sleep").arg("30").spawn() else {
            return;
        };
        let started = platform::identity(child.id()).unwrap();
        let outcome = request_app_terminate(child.id(), started);
        assert_eq!(outcome, AppTerminateOutcome::NotGuiApp);
        assert_eq!(
            request_app_terminate(child.id(), started.saturating_add(1)),
            AppTerminateOutcome::Unavailable
        );
        let _ = child.kill();
        let _ = child.wait();
    }
}
