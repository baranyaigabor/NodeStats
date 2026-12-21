//! The macOS thermal pressure level from the notification center.
//!
//! The state behind `com.apple.system.thermalpressurelevel` is what `ProcessInfo.thermalState`
//! reports: 0 nominal, 1 moderate (fair), 2 heavy (serious), 3 trapping and above (critical). It
//! is readable without special rights.

use std::{
    ffi::{CStr, c_char, c_int},
    ptr,
};

const NOTIFICATION: &CStr = c"com.apple.system.thermalpressurelevel";
const STATUS_OK: u32 = 0;
const HIGHEST_LEVEL: u64 = 3;

unsafe extern "C" {
    fn notify_register_check(name: *const c_char, token: *mut c_int) -> u32;
    fn notify_get_state(token: c_int, state: *mut u64) -> u32;
    fn notify_cancel(token: c_int) -> u32;
}

/// Reads the thermal pressure level, clamped to 3. `None` when the notification is unavailable.
pub(super) fn level() -> Option<u8> {
    let mut token: c_int = 0;
    let mut state: u64 = 0;
    let registered = unsafe { notify_register_check(NOTIFICATION.as_ptr(), &raw mut token) };
    if registered != STATUS_OK {
        return None;
    }
    let read = unsafe { notify_get_state(token, ptr::from_mut(&mut state)) };
    unsafe { notify_cancel(token) };
    (read == STATUS_OK).then(|| u8::try_from(state.min(HIGHEST_LEVEL)).unwrap_or(0))
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_level_of_this_mac_is_readable_and_in_range() {
        let level = super::level().expect("the notification center answers");
        assert!(level <= 3);
    }
}
