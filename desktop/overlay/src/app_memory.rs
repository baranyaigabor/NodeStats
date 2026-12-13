use std::time::{Duration, Instant};

use crate::render::{MetricLine, MetricStatus};

#[derive(Default)]
pub(crate) struct AppMemory {
    sample: Option<(u32, Instant, Option<u64>)>,
}

impl AppMemory {
    pub(crate) fn update(&mut self, pid: u32) -> bool {
        let previous = self.bytes();
        if pid == 0 {
            self.sample = None;
        } else {
            let now = Instant::now();
            if self.sample.is_none_or(|(last_pid, at, _)| {
                last_pid != pid || now.duration_since(at) >= Duration::from_secs(1)
            }) {
                self.sample = Some((pid, now, physical_footprint(pid)));
            }
        }
        self.bytes() != previous
    }

    #[cfg(target_os = "linux")]
    pub(crate) fn deadline(&self) -> Option<Instant> {
        self.sample.map(|(_, at, _)| at + Duration::from_secs(1))
    }

    pub(crate) fn apply(&self, lines: &mut [MetricLine]) {
        let bytes = self.bytes();
        for line in lines.iter_mut().filter(|line| is_memory_line(line)) {
            set_reading(line, bytes, total_memory());
        }
    }

    fn bytes(&self) -> Option<u64> {
        self.sample.and_then(|(_, _, bytes)| bytes)
    }
}

pub(crate) fn is_memory_line(line: &MetricLine) -> bool {
    matches!(line.metric.as_deref(), Some("memory" | "memoryUsed"))
}

#[cfg(target_os = "macos")]
fn physical_footprint(pid: u32) -> Option<u64> {
    let pid = libc::pid_t::try_from(pid).ok()?;
    let mut usage = std::mem::MaybeUninit::<libc::rusage_info_v2>::uninit();
    // On success proc_pid_rusage fills the buffer for the requested flavor.
    unsafe {
        let result = libc::proc_pid_rusage(pid, libc::RUSAGE_INFO_V2, usage.as_mut_ptr().cast());
        (result == 0).then(|| usage.assume_init().ri_phys_footprint)
    }
}

#[cfg(target_os = "linux")]
fn physical_footprint(pid: u32) -> Option<u64> {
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

#[cfg(windows)]
fn physical_footprint(pid: u32) -> Option<u64> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::ProcessStatus::{
        K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if process.is_null() {
        return None;
    }
    let mut counters = PROCESS_MEMORY_COUNTERS {
        cb: std::mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32,
        ..Default::default()
    };
    let success = unsafe { K32GetProcessMemoryInfo(process, &mut counters, counters.cb) };
    unsafe { CloseHandle(process) };
    (success != 0).then_some(counters.WorkingSetSize as u64)
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn physical_footprint(_pid: u32) -> Option<u64> {
    None
}

fn total_memory() -> u64 {
    static TOTAL: std::sync::OnceLock<u64> = std::sync::OnceLock::new();
    *TOTAL.get_or_init(system_memory)
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn system_memory() -> u64 {
    unsafe {
        let pages = libc::sysconf(libc::_SC_PHYS_PAGES);
        let page_size = libc::sysconf(libc::_SC_PAGESIZE);
        u64::try_from(pages).unwrap_or(0) * u64::try_from(page_size).unwrap_or(0)
    }
}

#[cfg(windows)]
fn system_memory() -> u64 {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    let mut status = MEMORYSTATUSEX {
        dwLength: std::mem::size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    if unsafe { GlobalMemoryStatusEx(&mut status) } != 0 {
        status.ullTotalPhys
    } else {
        0
    }
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
fn system_memory() -> u64 {
    0
}

fn set_reading(line: &mut MetricLine, bytes: Option<u64>, total: u64) {
    const MIB: u64 = 1024 * 1024;
    const GIB: u64 = 1024 * MIB;

    let percentage = bytes
        .filter(|_| total > 0)
        .map(|bytes| bytes as f64 / total as f64 * 100.0);
    let (value, unit) = if line.metric.as_deref() == Some("memory") {
        (
            percentage.map_or_else(|| "--".to_owned(), |value| format!("{value:.1}")),
            "%",
        )
    } else {
        match bytes {
            Some(bytes) if bytes < GIB => (format!("{:.0}", bytes as f64 / MIB as f64), "MB"),
            Some(bytes) => (format!("{:.1}", bytes as f64 / GIB as f64), "GB"),
            None => ("--".to_owned(), "GB"),
        }
    };
    line.status = Some(match percentage {
        Some(percent) => {
            MetricStatus::infer(Some("memory"), &line.label, &percent.to_string(), "%")
        }
        None => MetricStatus::infer(line.metric.as_deref(), &line.label, &value, unit),
    });
    line.value = value;
    line.unit = unit.to_owned();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn selected_app_ram_uses_its_footprint_for_both_rows() {
        let mut lines = crate::parse_message(
            r#"{"type":"frame","lines":[{"metric":"memory","label":"RAM","value":"60","unit":"%","status":"overloaded"},{"metric":"memoryUsed","label":"MEM","value":"19.2","unit":"GB","status":"overloaded"}]}"#,
        )
        .and_then(|message| match message {
            crate::IncomingMessage::Frame { lines, .. } => Some(lines),
            _ => None,
        })
        .unwrap();
        assert!(lines.iter().all(is_memory_line));
        let bytes = 512 * 1024 * 1024;
        let total = 32 * 1024 * 1024 * 1024;
        set_reading(&mut lines[0], Some(bytes), total);
        set_reading(&mut lines[1], Some(bytes), total);
        assert_eq!(
            (lines[0].value.as_str(), lines[0].unit.as_str()),
            ("1.6", "%")
        );
        assert_eq!(
            (lines[1].value.as_str(), lines[1].unit.as_str()),
            ("512", "MB")
        );
        assert_eq!(lines[0].status, Some(MetricStatus::Good));
        assert_eq!(lines[1].status, Some(MetricStatus::Good));
        set_reading(&mut lines[1], Some(total), total);
        assert_eq!(lines[1].status, Some(MetricStatus::Overloaded));

        AppMemory::default().apply(&mut lines);
        assert!(lines
            .iter()
            .all(|line| line.value == "--" && line.status == Some(MetricStatus::Unknown)));
    }

    #[test]
    fn reads_process_footprint_and_clears_it_when_tracking_stops() {
        let mut memory = AppMemory::default();
        assert!(memory.update(std::process::id()));
        assert!(memory.bytes().is_some_and(|bytes| bytes > 0));
        assert!(total_memory() > 0);
        assert!(!memory.update(std::process::id()));
        assert!(memory.update(0));
        assert_eq!(memory.bytes(), None);
    }
}
