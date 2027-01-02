use crate::{
    metrics::{Metric, id},
    platform::probe,
};
use plist::{Dictionary, Value};
use std::{
    collections::HashMap,
    ffi::{CStr, c_char, c_void},
    io::{self, BufRead, BufReader, Write},
    process::{Child, Command, Stdio},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

type CfRef = *const c_void;
type CfTypeId = usize;

const CF_UTF8_ENCODING: u32 = 0x0800_0100;
const CF_NUMBER_SINT8: isize = 1;
const CF_NUMBER_SINT16: isize = 2;
const CF_NUMBER_SINT32: isize = 3;
const CF_NUMBER_SINT64: isize = 4;
const CF_NUMBER_FLOAT32: isize = 5;
const CF_NUMBER_FLOAT64: isize = 6;
const CF_NUMBER_CHAR: isize = 7;
const CF_NUMBER_SHORT: isize = 8;
const CF_NUMBER_INT: isize = 9;
const CF_NUMBER_LONG: isize = 10;
const CF_NUMBER_LONG_LONG: isize = 11;
const CF_NUMBER_FLOAT: isize = 12;
const CF_NUMBER_DOUBLE: isize = 13;
const CF_NUMBER_CF_INDEX: isize = 14;
const CF_NUMBER_NS_INTEGER: isize = 15;
const CF_NUMBER_CG_FLOAT: isize = 16;
const MAX_CF_DEPTH: usize = 16;
const MAX_CF_ENTRIES: isize = 4096;

#[link(name = "IOKit", kind = "framework")]
unsafe extern "C" {
    fn IOServiceMatching(name: *const c_char) -> CfRef;
    fn IOServiceGetMatchingServices(port: u32, matching: CfRef, iterator: *mut u32) -> i32;
    fn IORegistryEntrySearchCFProperty(
        entry: u32,
        plane: *const c_char,
        key: CfRef,
        allocator: CfRef,
        options: u32,
    ) -> CfRef;
    fn IOIteratorNext(iterator: u32) -> u32;
    fn IOObjectRelease(object: u32) -> i32;
    fn IORegistryEntryCreateCFProperties(
        entry: u32,
        properties: *mut CfRef,
        allocator: CfRef,
        options: u32,
    ) -> i32;
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    fn CFGetTypeID(object: CfRef) -> CfTypeId;
    fn CFRelease(object: CfRef);
    fn CFStringGetTypeID() -> CfTypeId;
    fn CFStringGetLength(string: CfRef) -> isize;
    fn CFStringGetMaximumSizeForEncoding(length: isize, encoding: u32) -> isize;
    fn CFStringGetCString(string: CfRef, buffer: *mut c_char, size: isize, encoding: u32) -> bool;
    fn CFStringCreateWithCString(allocator: CfRef, text: *const c_char, encoding: u32) -> CfRef;
    fn CFDictionaryGetTypeID() -> CfTypeId;
    fn CFDictionaryGetCount(dictionary: CfRef) -> isize;
    fn CFDictionaryGetValue(dictionary: CfRef, key: CfRef) -> CfRef;
    fn CFDictionaryGetKeysAndValues(dictionary: CfRef, keys: *mut CfRef, values: *mut CfRef);
    fn CFArrayGetTypeID() -> CfTypeId;
    fn CFArrayGetCount(array: CfRef) -> isize;
    fn CFArrayGetValueAtIndex(array: CfRef, index: isize) -> CfRef;
    fn CFNumberGetTypeID() -> CfTypeId;
    fn CFNumberGetType(number: CfRef) -> isize;
    fn CFNumberIsFloatType(number: CfRef) -> bool;
    fn CFNumberGetValue(number: CfRef, number_type: isize, value_ptr: *mut c_void) -> bool;
    fn CFBooleanGetTypeID() -> CfTypeId;
    fn CFBooleanGetValue(boolean: CfRef) -> bool;
    fn CFDataGetTypeID() -> CfTypeId;
    fn CFDataGetLength(data: CfRef) -> isize;
    fn CFDataGetBytePtr(data: CfRef) -> *const u8;
}

unsafe fn cf_string_to_rust(string: CfRef) -> Option<String> {
    if string.is_null() {
        return None;
    }
    let len = unsafe { CFStringGetLength(string) };
    if !(0..=64 * 1024).contains(&len) {
        return None;
    }
    let max_bytes = unsafe { CFStringGetMaximumSizeForEncoding(len, CF_UTF8_ENCODING) }
        .checked_add(1)?;
    if max_bytes <= 0 || max_bytes > 256 * 1024 {
        return None;
    }
    let mut stack = [0u8; 256];
    if (max_bytes as usize) <= stack.len() {
        let ok = unsafe {
            CFStringGetCString(
                string,
                stack.as_mut_ptr().cast::<c_char>(),
                stack.len() as isize,
                CF_UTF8_ENCODING,
            )
        };
        if ok {
            let cstr = unsafe { CStr::from_ptr(stack.as_ptr().cast::<c_char>()) };
            return Some(cstr.to_string_lossy().into_owned());
        }
        return None;
    }
    let mut buf = vec![0u8; max_bytes as usize];
    let ok = unsafe {
        CFStringGetCString(
            string,
            buf.as_mut_ptr().cast::<c_char>(),
            buf.len() as isize,
            CF_UTF8_ENCODING,
        )
    };
    if !ok {
        return None;
    }
    let cstr = unsafe { CStr::from_ptr(buf.as_ptr().cast::<c_char>()) };
    Some(cstr.to_string_lossy().into_owned())
}

unsafe fn cf_to_plist(value: CfRef, depth: usize) -> Option<Value> {
    if value.is_null() || depth > MAX_CF_DEPTH {
        return None;
    }
    let type_id = unsafe { CFGetTypeID(value) };
    if type_id == unsafe { CFNumberGetTypeID() } {
        if unsafe { CFNumberIsFloatType(value) } {
            let mut out = 0.0f64;
            if unsafe { CFNumberGetValue(value, CF_NUMBER_FLOAT64, (&raw mut out).cast()) } {
                return Some(Value::Real(out));
            }
            return None;
        }
        let num_type = unsafe { CFNumberGetType(value) };
        match num_type {
            CF_NUMBER_SINT8
            | CF_NUMBER_SINT16
            | CF_NUMBER_SINT32
            | CF_NUMBER_SINT64
            | CF_NUMBER_CHAR
            | CF_NUMBER_SHORT
            | CF_NUMBER_INT
            | CF_NUMBER_LONG
            | CF_NUMBER_LONG_LONG
            | CF_NUMBER_CF_INDEX
            | CF_NUMBER_NS_INTEGER => {
                let mut out = 0i64;
                if unsafe { CFNumberGetValue(value, CF_NUMBER_SINT64, (&raw mut out).cast()) } {
                    return Some(Value::Integer(out.into()));
                }
            }
            CF_NUMBER_FLOAT32 | CF_NUMBER_FLOAT64 | CF_NUMBER_FLOAT | CF_NUMBER_DOUBLE
            | CF_NUMBER_CG_FLOAT => {
                let mut out = 0.0f64;
                if unsafe { CFNumberGetValue(value, CF_NUMBER_FLOAT64, (&raw mut out).cast()) } {
                    return Some(Value::Real(out));
                }
            }
            _ => {
                let mut out = 0i64;
                if unsafe { CFNumberGetValue(value, CF_NUMBER_SINT64, (&raw mut out).cast()) } {
                    return Some(Value::Integer(out.into()));
                }
            }
        }
        return None;
    }
    if type_id == unsafe { CFBooleanGetTypeID() } {
        return Some(Value::Boolean(unsafe { CFBooleanGetValue(value) }));
    }
    if type_id == unsafe { CFStringGetTypeID() } {
        return unsafe { cf_string_to_rust(value) }.map(Value::String);
    }
    if type_id == unsafe { CFDictionaryGetTypeID() } {
        let count = unsafe { CFDictionaryGetCount(value) };
        if !(0..=MAX_CF_ENTRIES).contains(&count) {
            return None;
        }
        let n = count as usize;
        let mut keys = vec![std::ptr::null(); n];
        let mut vals = vec![std::ptr::null(); n];
        if n > 0 {
            unsafe { CFDictionaryGetKeysAndValues(value, keys.as_mut_ptr(), vals.as_mut_ptr()) };
        }
        let mut dict = Dictionary::new();
        for i in 0..n {
            if keys[i].is_null() || unsafe { CFGetTypeID(keys[i]) != CFStringGetTypeID() } {
                continue;
            }
            let Some(k) = (unsafe { cf_string_to_rust(keys[i]) }) else {
                continue;
            };
            if let Some(v) = unsafe { cf_to_plist(vals[i], depth + 1) } {
                dict.insert(k, v);
            }
        }
        return Some(Value::Dictionary(dict));
    }
    if type_id == unsafe { CFArrayGetTypeID() } {
        let count = unsafe { CFArrayGetCount(value) };
        if !(0..=MAX_CF_ENTRIES).contains(&count) {
            return None;
        }
        let mut items = Vec::with_capacity(count as usize);
        for i in 0..count {
            let item = unsafe { CFArrayGetValueAtIndex(value, i) };
            if let Some(v) = unsafe { cf_to_plist(item, depth + 1) } {
                items.push(v);
            }
        }
        return Some(Value::Array(items));
    }
    if type_id == unsafe { CFDataGetTypeID() } {
        let len = unsafe { CFDataGetLength(value) };
        if !(0..=1024 * 1024).contains(&len) {
            return None;
        }
        let ptr = unsafe { CFDataGetBytePtr(value) };
        if ptr.is_null() {
            return Some(Value::Data(Vec::new()));
        }
        let bytes = unsafe { std::slice::from_raw_parts(ptr, len as usize) };
        return Some(Value::Data(bytes.to_vec()));
    }
    None
}

struct CfOwned(CfRef);
impl CfOwned {
    fn new(reference: CfRef) -> Option<Self> {
        (!reference.is_null()).then(|| Self(reference))
    }
}
impl Drop for CfOwned {
    fn drop(&mut self) {
        // Each wrapper owns one Create-rule reference.
        unsafe { CFRelease(self.0) }
    }
}
struct IoObject(u32);
impl Drop for IoObject {
    fn drop(&mut self) {
        // Iterators and every nonzero result of IOIteratorNext are owned handles.
        unsafe { IOObjectRelease(self.0) };
    }
}

pub(crate) fn native_registry(class: &CStr, keys: &[(&str, &CStr)]) -> Option<Vec<Dictionary>> {
    let null = std::ptr::null();
    // Matching consumes the dictionary, including on failure. All other references
    // stay alive until their values have been copied into owned Rust data.
    unsafe {
        let matching = IOServiceMatching(class.as_ptr());
        if matching.is_null() {
            return None;
        }
        let mut handle = 0;
        if IOServiceGetMatchingServices(0, matching, &mut handle) != 0 || handle == 0 {
            return None;
        }
        let iterator = IoObject(handle);
        let mut devices = Vec::new();
        loop {
            let entry = IOIteratorNext(iterator.0);
            if entry == 0 {
                break;
            }
            let entry = IoObject(entry);
            let storage = class == c"IOBlockStorageDriver";
            if !storage && !devices.is_empty() {
                // Retain ioreg's ordering for stable indexed GPU keys.
                return None;
            }
            let mut properties = null;
            if IORegistryEntryCreateCFProperties(entry.0, &mut properties, null, 0) != 0 {
                return None;
            }
            let properties = CfOwned::new(properties)?;
            let mut device = Dictionary::new();
            if storage {
                let key = CfOwned::new(CFStringCreateWithCString(
                    null,
                    c"BSD Name".as_ptr(),
                    0x0800_0100,
                ))?;
                // Search this driver and its media children in the service plane.
                let Some(name) = CfOwned::new(IORegistryEntrySearchCFProperty(
                    entry.0,
                    c"IOService".as_ptr(),
                    key.0,
                    null,
                    1,
                )) else {
                    continue;
                };
                let mut bytes = [0; 256];
                if !CFStringGetCString(name.0, bytes.as_mut_ptr(), 256, 0x0800_0100) {
                    continue;
                }
                device.insert(
                    "BSD Name".into(),
                    Value::String(
                        CStr::from_ptr(bytes.as_ptr())
                            .to_string_lossy()
                            .into_owned(),
                    ),
                );
            }
            for (name, key) in keys {
                let key =
                    CfOwned::new(CFStringCreateWithCString(null, key.as_ptr(), CF_UTF8_ENCODING))?;
                let value = CFDictionaryGetValue(properties.0, key.0);
                if value.is_null() {
                    continue;
                }
                if let Some(parsed) = cf_to_plist(value, 0) {
                    device.insert((*name).into(), parsed);
                }
            }
            if device.is_empty() {
                return None;
            }
            devices.push(device);
        }
        (!devices.is_empty()).then_some(devices)
    }
}

const GRAPHICS_KEYS: &[(&str, &CStr)] = &[("PerformanceStatistics", c"PerformanceStatistics")];
const BATTERY_KEYS: &[(&str, &CStr)] = &[
    ("PowerTelemetryData", c"PowerTelemetryData"),
    ("CurrentCapacity", c"CurrentCapacity"),
    ("InstantAmperage", c"InstantAmperage"),
    ("Voltage", c"Voltage"),
];

pub(crate) fn registry(class: &str) -> Vec<Dictionary> {
    probe("/usr/sbin/ioreg", &["-rc", class, "-d", "1", "-a"])
        .and_then(|b| Value::from_reader_xml(b.as_slice()).ok())
        .and_then(Value::into_array)
        .unwrap_or_default()
        .into_iter()
        .filter_map(Value::into_dictionary)
        .collect()
}
fn number(v: &Value) -> Option<f64> {
    v.as_real()
        .or_else(|| v.as_signed_integer().map(|i| i as f64))
        .or_else(|| v.as_unsigned_integer().map(|i| i as f64))
}
pub fn sensors() -> Vec<Metric> {
    let mut m = Vec::new();
    for (i, dev) in native_registry(c"IOAccelerator", GRAPHICS_KEYS)
        .unwrap_or_else(|| registry("IOAccelerator"))
        .iter()
        .enumerate()
    {
        let Some(stats) = dev
            .get("PerformanceStatistics")
            .and_then(Value::as_dictionary)
        else {
            continue;
        };
        for (prop, key, label, unit) in [
            ("Device Utilization %", "usage", "GPU utilization", "%"),
            ("Renderer Utilization %", "renderer", "Renderer engine", "%"),
            ("Tiler Utilization %", "tiler", "Tiler engine", "%"),
            ("In use system memory", "memory", "GPU memory in use", "B"),
            (
                "Alloc system memory",
                "allocated",
                "GPU memory allocated",
                "B",
            ),
        ] {
            if let Some(v) = stats.get(prop).and_then(number) {
                m.push(Metric::new(
                    format!("gpu.{i}.{key}"),
                    label,
                    "gpu",
                    unit,
                    v,
                    "host GPU",
                ));
            }
        }
    }
    for b in native_registry(c"AppleSmartBattery", BATTERY_KEYS)
        .unwrap_or_else(|| registry("AppleSmartBattery"))
    {
        if let Some(stats) = b.get("PowerTelemetryData").and_then(Value::as_dictionary) {
            for (prop, key, label) in [
                ("SystemPowerIn", "input", "System input power"),
                ("SystemLoad", "load", "System load power"),
            ] {
                if let Some(v) = stats
                    .get(prop)
                    .and_then(number)
                    .filter(|v| *v >= 0. && *v < 2_000_000.)
                {
                    m.push(Metric::new(
                        format!("power.system.{key}"),
                        label,
                        "power",
                        "W",
                        v / 1000.,
                        "host",
                    ));
                }
            }
        }
        if let Some(v) = b
            .get("CurrentCapacity")
            .and_then(number)
            .filter(|v| *v <= 100.)
        {
            m.push(Metric::new(
                "system.battery",
                "Battery charge",
                "system",
                "%",
                v,
                "battery",
            ));
        }
        if let Some(v) = b.get("Voltage").and_then(number) {
            m.push(Metric::new(
                "power.battery.voltage",
                "Battery voltage",
                "power",
                "V",
                v / 1000.,
                "battery",
            ));
        }
        if let (Some(ma), Some(mv)) = (
            b.get("InstantAmperage").and_then(|v| {
                v.as_unsigned_integer()
                    .map(|i| i as i64)
                    .or_else(|| v.as_signed_integer())
            }),
            b.get("Voltage").and_then(number),
        ) {
            m.push(Metric::new(
                "power.battery.flow",
                "Battery power (+ charging)",
                "power",
                "W",
                ma as f64 * mv / 1e6,
                "battery",
            ));
        }
    }
    m
}

#[derive(Clone, Copy, Debug, PartialEq, serde::Serialize)]
pub(crate) struct MetalFrameRate {
    pub pid: i32,
    pub value: f64,
    pub at: i64,
}

const METAL_FPS_STALE_AFTER: Duration = Duration::from_secs(5);
const METAL_HUD_PREDICATE: &str = r#"subsystem == "com.apple.metal.hud" AND category == "Logging" AND eventMessage BEGINSWITH "metal-HUD:""#;

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct MetalLogEntry<'a> {
    #[serde(rename = "processID")]
    process_id: i32,
    timestamp: &'a str,
    event_message: &'a str,
}

fn metal_timestamp_format() -> Option<&'static [time::format_description::BorrowedFormatItem<'static>]> {
    static FORMAT: OnceLock<Option<Vec<time::format_description::BorrowedFormatItem<'static>>>> =
        OnceLock::new();
    FORMAT
        .get_or_init(|| {
            time::format_description::parse_borrowed::<2>(
                "[year]-[month]-[day] [hour]:[minute]:[second].[subsecond][offset_hour sign:mandatory][offset_minute]",
            )
            .ok()
        })
        .as_deref()
}

fn parse_metal_log_line(
    line: &[u8],
    format: &[time::format_description::BorrowedFormatItem<'_>],
    previous: &mut HashMap<i32, (time::OffsetDateTime, u64)>,
) -> Option<MetalFrameRate> {
    let entry = serde_json::from_slice::<MetalLogEntry>(line).ok()?;
    if entry.process_id <= 0 {
        return None;
    }
    let frame = entry
        .event_message
        .strip_prefix("metal-HUD: ")
        .and_then(|message| message.split_once(','))
        .and_then(|(frame, _)| frame.parse::<u64>().ok())?;
    let at = time::OffsetDateTime::parse(entry.timestamp, format).ok()?;
    let (old_at, old_frame) = previous.insert(entry.process_id, (at, frame))?;
    let elapsed = (at - old_at).as_seconds_f64();
    let frames = frame.checked_sub(old_frame)?;
    if frames == 0 || !(0.25..=2.5).contains(&elapsed) {
        return None;
    }
    let timestamp = i64::try_from(at.unix_timestamp_nanos() / 1_000_000).ok()?;
    Some(MetalFrameRate {
        pid: entry.process_id,
        value: frames as f64 / elapsed,
        at: timestamp,
    })
}

/// Parses Metal HUD NDJSON lines into a per-PID map of the latest frame rate for each process.
fn metal_fps_by_pid(log: &[u8]) -> HashMap<i32, MetalFrameRate> {
    let Some(format) = metal_timestamp_format() else {
        return HashMap::new();
    };
    let mut previous = HashMap::new();
    let mut rates: HashMap<i32, MetalFrameRate> = HashMap::new();
    for line in log.split(|byte| *byte == b'\n') {
        if let Some(reading) = parse_metal_log_line(line, format, &mut previous) {
            rates
                .entry(reading.pid)
                .and_modify(|existing| {
                    if reading.at >= existing.at {
                        *existing = reading;
                    }
                })
                .or_insert(reading);
        }
    }
    rates
}

/// Metal HUD logs expose the first frame number of each batch even when macOS
/// redacts the per-frame timings. Compare consecutive batches from the same process.
#[cfg(test)]
fn metal_fps(log: &[u8]) -> Option<MetalFrameRate> {
    metal_fps_by_pid(log)
        .into_values()
        .max_by_key(|reading| reading.at)
}

#[derive(Default)]
struct MetalFpsState {
    rates: HashMap<i32, (Instant, MetalFrameRate)>,
}

impl MetalFpsState {
    fn record(&mut self, reading: MetalFrameRate, now: Instant) {
        self.rates.insert(reading.pid, (now, reading));
    }

    fn prune(&mut self, now: Instant) {
        self.rates
            .retain(|_, (seen_at, _)| now.saturating_duration_since(*seen_at) <= METAL_FPS_STALE_AFTER);
    }

    fn latest(&mut self, now: Instant) -> Option<MetalFrameRate> {
        self.prune(now);
        self.rates
            .values()
            .map(|(_, reading)| *reading)
            .max_by_key(|reading| reading.at)
    }

    #[allow(dead_code)]
    fn active(&mut self, now: Instant) -> Vec<MetalFrameRate> {
        self.prune(now);
        self.rates.values().map(|(_, reading)| *reading).collect()
    }
}

/// Persistent background reader running `/usr/bin/log stream` for Metal HUD events.
/// Avoids spawning `/usr/bin/log show --last 4s` every second.
pub(crate) struct MetalFpsStream {
    state: Arc<Mutex<MetalFpsState>>,
    stop: Arc<AtomicBool>,
    child: Arc<Mutex<Option<Child>>>,
}

impl MetalFpsStream {
    fn start() -> Self {
        let state = Arc::new(Mutex::new(MetalFpsState::default()));
        let stop = Arc::new(AtomicBool::new(false));
        let child_slot: Arc<Mutex<Option<Child>>> = Arc::new(Mutex::new(None));

        let state_bg = Arc::clone(&state);
        let stop_bg = Arc::clone(&stop);
        let child_bg = Arc::clone(&child_slot);

        let _ = thread::Builder::new()
            .name("nodestats-metal-hud".into())
            .spawn(move || {
                let Some(format) = metal_timestamp_format() else {
                    return;
                };
                let mut backoff = Duration::from_secs(1);
                let mut previous = HashMap::new();
                while !stop_bg.load(Ordering::Relaxed) {
                    let spawned = Command::new("/usr/bin/log")
                        .args([
                            "stream",
                            "--info",
                            "--style",
                            "ndjson",
                            "--predicate",
                            METAL_HUD_PREDICATE,
                        ])
                        .stdin(Stdio::null())
                        .stdout(Stdio::piped())
                        .stderr(Stdio::null())
                        .spawn();
                    let Ok(mut child) = spawned else {
                        thread::sleep(backoff);
                        backoff = (backoff * 2).min(Duration::from_secs(15));
                        continue;
                    };
                    let stdout = child.stdout.take();
                    *child_bg.lock().unwrap_or_else(|e| e.into_inner()) = Some(child);
                    let started_at = Instant::now();
                    if let Some(stdout) = stdout {
                        let mut reader = BufReader::new(stdout);
                        let mut line = Vec::with_capacity(512);
                        while !stop_bg.load(Ordering::Relaxed) {
                            line.clear();
                            match reader.read_until(b'\n', &mut line) {
                                Ok(0) | Err(_) => break,
                                Ok(_) => {
                                    if let Some(reading) =
                                        parse_metal_log_line(&line, format, &mut previous)
                                    {
                                        let mut guard =
                                            state_bg.lock().unwrap_or_else(|e| e.into_inner());
                                        let now = Instant::now();
                                        guard.prune(now);
                                        guard.record(reading, now);
                                    }
                                }
                            }
                        }
                    }
                    if let Some(mut old) = child_bg
                        .lock()
                        .unwrap_or_else(|e| e.into_inner())
                        .take()
                    {
                        let _ = old.kill();
                        let _ = old.wait();
                    }
                    previous.clear();
                    if stop_bg.load(Ordering::Relaxed) {
                        break;
                    }
                    if started_at.elapsed() >= Duration::from_secs(10) {
                        backoff = Duration::from_secs(1);
                    }
                    thread::sleep(backoff);
                    backoff = (backoff * 2).min(Duration::from_secs(15));
                }
            });

        Self {
            state,
            stop,
            child: child_slot,
        }
    }

    fn latest(&self) -> Option<MetalFrameRate> {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .latest(Instant::now())
    }

    #[allow(dead_code)]
    fn active(&self) -> Vec<MetalFrameRate> {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .active(Instant::now())
    }
}

impl Drop for MetalFpsStream {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(mut child) = self
            .child
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

fn metal_fps_stream() -> &'static MetalFpsStream {
    static STREAM: OnceLock<MetalFpsStream> = OnceLock::new();
    STREAM.get_or_init(MetalFpsStream::start)
}

#[allow(dead_code)]
pub(crate) fn metal_fps_readings() -> Vec<MetalFrameRate> {
    metal_fps_stream().active()
}

pub(crate) fn fps_reading() -> (Metric, Option<MetalFrameRate>) {
    let fps = metal_fps_stream().latest();
    let scope = "Most recent app reporting Metal HUD frames";
    let metric = if let Some(fps) = fps {
        Metric::new(
            "gpu.metal.fps",
            "Metal app FPS",
            "gpu",
            "FPS",
            fps.value,
            scope,
        )
    } else {
        Metric::missing(
            "gpu.metal.fps",
            "Metal app FPS",
            "gpu",
            "FPS",
            scope,
            "Waiting for an app launched with Metal HUD logging enabled.",
        )
    };
    (metric, fps)
}

type PowerCache = Arc<Mutex<HashMap<String, (Instant, Metric)>>>;
pub struct Power {
    cache: PowerCache,
    declined: bool,
}
impl Power {
    pub fn start(interactive: bool, interval: Duration) -> Self {
        Self::start_with_input(interactive, interval, io::stdin().lock())
    }
    fn start_with_input(interactive: bool, interval: Duration, mut input: impl BufRead) -> Self {
        let cache = PowerCache::default();
        if interactive {
            eprint!(
                "Allow macOS to request administrator permission for CPU and GPU power readings? [Y/n] "
            );
            let _ = io::stderr().flush();
            let mut answer = String::new();
            let agreed = matches!(input.read_line(&mut answer), Ok(n) if n > 0)
                && matches!(
                    answer.trim().to_ascii_lowercase().as_str(),
                    "" | "y" | "yes"
                );
            if !agreed {
                return Self {
                    cache,
                    declined: true,
                };
            }
        }
        let mut cmd = Command::new("/usr/bin/sudo");
        if !interactive {
            cmd.arg("-n");
        }
        let out = Arc::downgrade(&cache);
        let interval_ms = interval.as_millis().clamp(1000, 5000).to_string();
        thread::spawn(move || {
            let mut cmd = cmd;
            cmd.args([
                "/usr/bin/powermetrics",
                "-b",
                "1",
                "-i",
                &interval_ms,
                "-s",
                "cpu_power,gpu_power",
            ])
            .stdout(Stdio::piped());
            if !interactive {
                cmd.stderr(Stdio::null());
            }
            let Ok(mut child) = cmd.spawn() else {
                return;
            };
            if let Some(stdout) = child.stdout.take() {
                for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                    let Some(cache) = out.upgrade() else { break };
                    if let Some(metric) = power_line(&line) {
                        cache
                            .lock()
                            .unwrap()
                            .insert(metric.key.clone(), (Instant::now(), metric));
                    }
                }
            }
            let _ = child.kill();
            let _ = child.wait();
        });
        Self {
            cache,
            declined: false,
        }
    }
    pub fn read(&self) -> Vec<Metric> {
        let mut m = self
            .cache
            .lock()
            .unwrap()
            .values()
            .filter(|(t, _)| t.elapsed() < Duration::from_secs(12))
            .map(|(_, m)| m.clone())
            .collect::<Vec<_>>();
        if m.is_empty() {
            let reason = if self.declined {
                "Administrator permission for chip power readings was declined."
            } else {
                "The macOS powermetrics sampler needs administrator approval and compatible hardware."
            };
            m.push(Metric::missing(
                "power.soc",
                "Chip power",
                "power",
                "W",
                "host",
                reason,
            ));
        }
        m
    }
}
fn power_line(line: &str) -> Option<Metric> {
    let (label, reading) = line.trim().split_once(':')?;
    if ![
        "CPU Power",
        "GPU Power",
        "ANE Power",
        "Package Power",
        "Combined Power (CPU + GPU + ANE)",
    ]
    .contains(&label)
    {
        return None;
    }
    let mut parts = reading.split_whitespace();
    let amount: f64 = parts.next()?.parse().ok()?;
    let watts = match parts.next()? {
        "mW" => amount / 1000.,
        "W" => amount,
        _ => return None,
    };
    Some(Metric::new(
        format!("power.soc.{}", id(label)),
        label,
        "power",
        "W",
        watts,
        "host chip",
    ))
}

pub(crate) fn disk_times(snap: &mut crate::io_metrics::Snapshot) {
    for device in native_registry(c"IOBlockStorageDriver", &[("Statistics", c"Statistics")])
        .unwrap_or_default()
    {
        let Some(name) = device.get("BSD Name").and_then(Value::as_string) else {
            continue;
        };
        let Some(stats) = device.get("Statistics").and_then(Value::as_dictionary) else {
            continue;
        };
        for (direction, time, count) in [
            ("read", "Total Time (Read)", "Operations (Read)"),
            ("write", "Total Time (Write)", "Operations (Write)"),
        ] {
            if let (Some(ns), Some(ops)) = (
                stats.get(time).and_then(Value::as_unsigned_integer),
                stats.get(count).and_then(Value::as_unsigned_integer),
            ) {
                snap.disk(name, direction, ns, ops, 0.000001);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn metal_fps_by_pid_retains_interleaved_rates_for_multiple_pids() {
        let log = br#"
            {"processID":4,"timestamp":"2026-11-23 19:00:00.000000+0100","eventMessage":"metal-HUD: 30,3,175<private>"}
            {"processID":5,"timestamp":"2026-11-23 19:00:00.000000+0100","eventMessage":"metal-HUD: 100,3,175<private>"}
            {"processID":4,"timestamp":"2026-11-23 19:00:01.000000+0100","eventMessage":"metal-HUD: 60,3,175<private>"}
            {"processID":5,"timestamp":"2026-11-23 19:00:01.000000+0100","eventMessage":"metal-HUD: 160,3,175<private>"}
        "#;
        let rates = super::metal_fps_by_pid(log);
        assert_eq!(rates.len(), 2);
        assert_eq!(rates[&4].pid, 4);
        assert_eq!(rates[&4].value, 30.0);
        assert_eq!(rates[&5].pid, 5);
        assert_eq!(rates[&5].value, 60.0);
        // Latest overall returns PID 5 or 4 (same timestamp)
        let mut state = super::MetalFpsState::default();
        let now = std::time::Instant::now();
        state.record(rates[&4], now - std::time::Duration::from_secs(6));
        state.record(rates[&5], now);
        let latest = state.latest(now).unwrap();
        assert_eq!(latest.pid, 5);
        assert_eq!(state.active(now).len(), 1);
    }

    #[test]
    fn calculates_metal_fps_from_redacted_batches_per_process() {
        let log = br#"
            {"processID":4,"timestamp":"2026-11-23 19:00:00.000000+0100","eventMessage":"metal-HUD: 30,3,175<private>"}
            {"processID":5,"timestamp":"2026-11-23 19:00:00.500000+0100","eventMessage":"metal-HUD: 90,3,175<private>"}
            {"processID":4,"timestamp":"2026-11-23 19:00:01.000000+0100","eventMessage":"metal-HUD: 60,3,175<private>"}
        "#;
        let reading = super::metal_fps(log).unwrap();
        assert_eq!(reading.pid, 4);
        assert_eq!(reading.value, 30.0);
        assert_eq!(reading.at, 1_795_456_801_000);
        assert_eq!(super::metal_fps(b""), None);
        assert_eq!(
            super::metal_fps(log.split(|byte| *byte == b'\n').nth(1).unwrap()),
            None
        );
    }

    #[test]
    fn declined_or_missing_input_skips_privileged_sampler() {
        for input in ["n\n", "no\n", "invalid\n", ""] {
            let power = super::Power::start_with_input(
                true,
                std::time::Duration::from_secs(1),
                input.as_bytes(),
            );
            assert!(power.declined);
            assert!(power.read()[0].reason.unwrap().contains("declined"));
        }
    }
    #[test]
    fn converts_milliwatts() {
        assert_eq!(
            super::power_line("CPU Power: 987 mW").unwrap().value,
            Some(0.987)
        );
    }
}
