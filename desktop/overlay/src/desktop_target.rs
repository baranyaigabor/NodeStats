use std::collections::BTreeMap;

#[cfg(target_os = "linux")]
#[path = "desktop_target/x11.rs"]
mod imp;
#[cfg(windows)]
#[path = "desktop_target/windows.rs"]
mod imp;

pub(crate) use imp::{watch_focus, ForegroundTracker};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct FrameTarget {
    pub pid: u32,
    pub window: u64,
}

pub(crate) struct Foreground {
    pub id: String,
    pub target: FrameTarget,
    pub center: Option<(i32, i32)>,
}

pub(crate) fn list_apps() -> BTreeMap<String, String> {
    imp::list_apps().unwrap_or_default()
}
