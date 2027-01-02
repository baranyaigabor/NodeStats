use std::collections::BTreeMap;
use std::path::Path;
use std::ptr::{null_mut, NonNull};
use std::sync::OnceLock;

use windows_sys::Win32::Foundation::{CloseHandle, ERROR_INSUFFICIENT_BUFFER, HANDLE, HWND, LPARAM, RECT};
use windows_sys::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows_sys::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    EnumChildWindows, EnumWindows, GetForegroundWindow, GetWindowRect, GetWindowTextLengthW,
    GetWindowThreadProcessId, IsIconic, IsWindowVisible, EVENT_SYSTEM_FOREGROUND,
    WINEVENT_OUTOFCONTEXT,
};
use winit::event_loop::EventLoopProxy;

use super::{Foreground, FrameTarget};
use crate::UserEvent;

pub(super) struct Process(NonNull<std::ffi::c_void>);

impl Process {
    pub(super) fn open(pid: u32) -> Option<Self> {
        // A limited query handle grants access to the target process path and working set.
        NonNull::new(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) }).map(Self)
    }

    pub(super) fn handle(&self) -> HANDLE {
        self.0.as_ptr()
    }
}

impl Drop for Process {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.handle()) };
    }
}

fn process_path(pid: u32) -> Option<String> {
    use windows_sys::Win32::Foundation::GetLastError;

    let process = Process::open(pid)?;
    let mut stack_buf = [0_u16; 1024];
    let mut length = stack_buf.len() as u32;
    let success = unsafe {
        QueryFullProcessImageNameW(process.handle(), 0, stack_buf.as_mut_ptr(), &mut length)
    };
    if success != 0 && length > 0 {
        return Some(String::from_utf16_lossy(&stack_buf[..length as usize]));
    }
    if unsafe { GetLastError() } != ERROR_INSUFFICIENT_BUFFER {
        return None;
    }
    let mut heap_buf = vec![0_u16; 32_768];
    let mut length = heap_buf.len() as u32;
    let success = unsafe {
        QueryFullProcessImageNameW(process.handle(), 0, heap_buf.as_mut_ptr(), &mut length)
    };
    (success != 0 && length > 0).then(|| String::from_utf16_lossy(&heap_buf[..length as usize]))
}

fn process_id(window: HWND) -> Option<u32> {
    let mut pid = 0;
    // The window can close at any point, in which case no process is reported.
    let thread = unsafe { GetWindowThreadProcessId(window, &mut pid) };
    (thread != 0 && pid > 0).then_some(pid)
}

fn window_process(window: HWND) -> Option<(u32, String)> {
    let pid = process_id(window)?;
    let path = process_path(pid)?;
    if !path
        .to_ascii_lowercase()
        .ends_with("\\applicationframehost.exe")
    {
        return Some((pid, path));
    }

    struct ChildSearch {
        host: u32,
        result: Option<(u32, String)>,
    }
    unsafe extern "system" fn find_app(child: HWND, context: LPARAM) -> i32 {
        // EnumChildWindows invokes the callback synchronously with a live ChildSearch.
        let search = unsafe { &mut *(context as *mut ChildSearch) };
        if let Some(pid) = process_id(child).filter(|pid| *pid != search.host) {
            if let Some(path) = process_path(pid) {
                search.result = Some((pid, path));
                return 0;
            }
        }
        1
    }
    let mut search = ChildSearch {
        host: pid,
        result: None,
    };
    unsafe {
        EnumChildWindows(
            window,
            Some(find_app),
            (&mut search as *mut ChildSearch) as LPARAM,
        )
    };
    search.result
}

pub(crate) struct ForegroundTracker;

impl ForegroundTracker {
    pub(crate) fn new() -> Self {
        Self
    }

    pub(crate) fn foreground(&self) -> Option<Foreground> {
        let window = unsafe { GetForegroundWindow() };
        if window.is_null() || unsafe { IsIconic(window) } != 0 {
            return None;
        }
        let (pid, path) = window_process(window)?;
        let mut rect = RECT::default();
        let center = (unsafe { GetWindowRect(window, &mut rect) } != 0).then(|| {
            (
                rect.left + (rect.right - rect.left) / 2,
                rect.top + (rect.bottom - rect.top) / 2,
            )
        });
        Some(Foreground {
            id: path.to_lowercase(),
            target: FrameTarget {
                pid,
                window: window as usize as u64,
            },
            center,
        })
    }
}

pub(super) fn list_apps() -> Option<BTreeMap<String, String>> {
    unsafe extern "system" fn collect(window: HWND, context: LPARAM) -> i32 {
        if unsafe { IsWindowVisible(window) } != 0 && unsafe { GetWindowTextLengthW(window) } > 0 {
            if let Some((_, path)) = window_process(window).filter(|(pid, path)| {
                *pid != std::process::id()
                    && !path
                        .to_ascii_lowercase()
                        .ends_with("\\nodestats-overlay.exe")
            }) {
                let label = Path::new(&path)
                    .file_stem()
                    .and_then(|label| label.to_str())
                    .unwrap_or(&path);
                // EnumWindows calls back synchronously before the map goes out of scope.
                let apps = unsafe { &mut *(context as *mut BTreeMap<String, String>) };
                apps.entry(path.to_lowercase())
                    .or_insert_with(|| label.to_owned());
            }
        }
        1
    }
    let mut apps = BTreeMap::new();
    let result = unsafe {
        EnumWindows(
            Some(collect),
            (&mut apps as *mut BTreeMap<String, String>) as LPARAM,
        )
    };
    (result != 0).then_some(apps)
}

static PROXY: OnceLock<EventLoopProxy<UserEvent>> = OnceLock::new();

pub(crate) struct FocusObserver(HWINEVENTHOOK);

impl Drop for FocusObserver {
    fn drop(&mut self) {
        unsafe { UnhookWinEvent(self.0) };
    }
}

pub(crate) fn watch_focus(proxy: EventLoopProxy<UserEvent>) -> Option<FocusObserver> {
    unsafe extern "system" fn changed(
        _hook: HWINEVENTHOOK,
        _event: u32,
        _window: HWND,
        _object: i32,
        _child: i32,
        _thread: u32,
        _time: u32,
    ) {
        if let Some(proxy) = PROXY.get() {
            let _ = proxy.send_event(UserEvent::ContextChanged);
        }
    }

    PROXY.set(proxy).ok()?;
    // The out-of-context callback is delivered on the registering window event loop.
    let hook = unsafe {
        SetWinEventHook(
            EVENT_SYSTEM_FOREGROUND,
            EVENT_SYSTEM_FOREGROUND,
            null_mut(),
            Some(changed),
            0,
            0,
            WINEVENT_OUTOFCONTEXT,
        )
    };
    (!hook.is_null()).then_some(FocusObserver(hook))
}
