//! Sessions on Windows, from the Remote Desktop Services session list.
//!
//! The list holds the console session and every remote desktop session next to the services
//! session. Only sessions with a user are reported, because the services session and the idle
//! listeners are not logins. The state is the connection state of the session, so a disconnected
//! remote desktop session is told apart from an active one.

#[cfg(windows)]
use super::Lister;
use super::{Inventory, MAX_SESSIONS, Session, SessionSource, clean};
#[cfg(windows)]
use crate::section_wire::SourceStatus;

const FILETIME_UNIX_EPOCH_SECS: i64 = 11_644_473_600;
const FILETIME_TICKS_PER_SEC: i64 = 10_000_000;
const PROTOCOL_CONSOLE: u16 = 0;
const PROTOCOL_RDP: u16 = 2;

/// The name of a connection state, as the session list reports it.
pub(crate) fn state_name(state: i32) -> &'static str {
    match state {
        0 => "active",
        1 => "connected",
        2 => "connecting",
        3 => "shadow",
        4 => "disconnected",
        5 => "idle",
        6 => "listening",
        7 => "resetting",
        8 => "down",
        9 => "initializing",
        _ => "unknown",
    }
}

/// The kind of a session from its client protocol: the console, remote desktop or something else.
pub(crate) fn kind_name(protocol: u16) -> &'static str {
    match protocol {
        PROTOCOL_CONSOLE => "console",
        PROTOCOL_RDP => "rdp",
        _ => "other",
    }
}

/// Converts a `FILETIME` tick count to seconds since the Unix epoch, or `None` when it is unset.
pub(crate) fn unix_from_filetime(ticks: i64) -> Option<i64> {
    (ticks > 0).then(|| ticks / FILETIME_TICKS_PER_SEC - FILETIME_UNIX_EPOCH_SECS)
}

/// The facts the session API gives about one session.
#[derive(Debug, Default)]
pub(crate) struct Facts {
    pub id: u32,
    pub station: String,
    pub user: String,
    pub client: String,
    pub state: i32,
    pub protocol: u16,
    pub logon_ticks: i64,
}

/// Builds the inventory from the sessions that have a user, newest information first as listed.
pub(crate) fn inventory(facts: Vec<Facts>) -> Inventory {
    let sessions: Vec<Session> = facts
        .into_iter()
        .filter(|facts| !facts.user.is_empty())
        .map(|facts| Session {
            id: facts.id.to_string(),
            kind: Some(kind_name(facts.protocol).to_owned()),
            class: Some("user".to_owned()),
            remote: facts.protocol != PROTOCOL_CONSOLE,
            service: clean(&facts.station),
            state: Some(state_name(facts.state).to_owned()),
            started_at: unix_from_filetime(facts.logon_ticks),
            user: clean(&facts.user),
            remote_host: clean(&facts.client),
        })
        .collect();
    let total = sessions.len();
    Inventory {
        source: SessionSource::Wts,
        total,
        sessions: sessions.into_iter().take(MAX_SESSIONS).collect(),
    }
}

/// The session list of this machine.
#[cfg(windows)]
pub(crate) struct Wts;

#[cfg(windows)]
impl Lister for Wts {
    fn list(&self) -> Result<Inventory, SourceStatus> {
        api::enumerate().map(inventory).ok_or(SourceStatus::Unknown)
    }
}

#[cfg(windows)]
mod api {
    use super::Facts;
    use std::{ffi::c_void, slice};
    use windows_sys::Win32::System::RemoteDesktop::{
        WTS_CURRENT_SERVER_HANDLE, WTS_SESSION_INFOW, WTSClientName, WTSClientProtocolType,
        WTSEnumerateSessionsW, WTSFreeMemory, WTSINFOW, WTSQuerySessionInformationW,
        WTSSessionInfo, WTSUserName, WTSWinStationName,
    };

    const MAX_SESSIONS_READ: usize = 256;

    struct Buffer(*mut c_void);

    impl Drop for Buffer {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { WTSFreeMemory(self.0) };
            }
        }
    }

    fn wide(units: &[u16]) -> String {
        let end = units
            .iter()
            .position(|unit| *unit == 0)
            .unwrap_or(units.len());
        String::from_utf16_lossy(&units[..end])
    }

    /// Reads one information class of a session. The returned buffer is owned by the caller and
    /// freed on drop. `None` means the query failed.
    fn query(session: u32, class: i32) -> Option<(Buffer, usize)> {
        let mut pointer: *mut u16 = std::ptr::null_mut();
        let mut bytes = 0_u32;
        let read = unsafe {
            WTSQuerySessionInformationW(
                WTS_CURRENT_SERVER_HANDLE,
                session,
                class,
                &mut pointer,
                &mut bytes,
            )
        };
        let buffer = Buffer(pointer.cast());
        (read != 0 && !pointer.is_null()).then_some((buffer, bytes as usize))
    }

    fn text(session: u32, class: i32) -> String {
        query(session, class)
            .map(|(buffer, bytes)| {
                let units = unsafe {
                    slice::from_raw_parts(buffer.0.cast::<u16>(), bytes / size_of::<u16>())
                };
                wide(units)
            })
            .unwrap_or_default()
    }

    fn protocol(session: u32) -> u16 {
        query(session, WTSClientProtocolType)
            .filter(|(_, bytes)| *bytes >= size_of::<u16>())
            .map(|(buffer, _)| unsafe { buffer.0.cast::<u16>().read_unaligned() })
            .unwrap_or_default()
    }

    fn info(session: u32) -> Option<WTSINFOW> {
        query(session, WTSSessionInfo)
            .filter(|(_, bytes)| *bytes >= size_of::<WTSINFOW>())
            .map(|(buffer, _)| unsafe { buffer.0.cast::<WTSINFOW>().read_unaligned() })
    }

    /// Lists the sessions of the local machine, or `None` when the session list is unavailable.
    pub(crate) fn enumerate() -> Option<Vec<Facts>> {
        let mut list: *mut WTS_SESSION_INFOW = std::ptr::null_mut();
        let mut count = 0_u32;
        let listed = unsafe {
            WTSEnumerateSessionsW(WTS_CURRENT_SERVER_HANDLE, 0, 1, &mut list, &mut count)
        };
        if listed == 0 {
            return None;
        }
        let guard = Buffer(list.cast());
        let sessions =
            unsafe { slice::from_raw_parts(guard.0.cast::<WTS_SESSION_INFOW>(), count as usize) };
        Some(
            sessions
                .iter()
                .take(MAX_SESSIONS_READ)
                .map(|entry| {
                    let session = entry.SessionId;
                    let details = info(session);
                    Facts {
                        id: session,
                        station: text(session, WTSWinStationName),
                        user: text(session, WTSUserName),
                        client: text(session, WTSClientName),
                        state: entry.State,
                        protocol: protocol(session),
                        logon_ticks: details.map_or(0, |details| details.LogonTime),
                    }
                })
                .collect(),
        )
    }
}
