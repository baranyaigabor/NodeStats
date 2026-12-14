//! Mapping of Security log events to the kinds and services of the section.
//!
//! The ids counted are 4624 (logon), 4625 (failed logon), 4634 and 4647 (logoff) and 1102 (the
//! audit log was cleared). The logon type decides the service. Logons of the system itself, of
//! service, virtual and machine accounts and of the session helper accounts are noise and are
//! left out. Failed logons are always counted, because a failure has no account to judge by.
//! Only numeric fields are used to decide, because the descriptive text of the log is localised.

use super::xml::Record;
use crate::auth_events::classify::{Classified, Kind, Service, user_text};
use std::collections::VecDeque;

/// The event ids that are read from the first moment on: failed logons and a cleared log.
pub(super) const ALERT_IDS: [u32; 2] = [4625, 1102];
/// The ids of ordinary logons and logoffs, which are many.
pub(super) const ACTIVITY_IDS: [u32; 3] = [4624, 4634, 4647];
/// Every id the section counts.
pub(super) const COUNTED_IDS: [u32; 5] = [4624, 4625, 4634, 4647, 1102];

const SUB_STATUS_NO_SUCH_USER: &str = "0xc0000064";
const MAX_INITIATED: usize = 128;
const SYSTEM_SIDS: [&str; 3] = ["S-1-5-18", "S-1-5-19", "S-1-5-20"];
const HELPER_PREFIXES: [&str; 2] = ["UMFD-", "DWM-"];
const SSH_LOGON_PROCESS: &str = "sshd";
const ACCOUNT_SID_PREFIX: &str = "S-1-5-21-";

/// An event of the log, classified and ready to count.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct Counted {
    pub record_id: u64,
    pub at: i64,
    pub event: Classified,
}

/// Remembers the sessions whose logoff was announced by event 4647, so the 4634 that may follow
/// for the same session is not counted again.
#[derive(Debug, Default)]
pub(crate) struct Initiated(VecDeque<String>);

impl Initiated {
    fn announce(&mut self, logon_id: &str) {
        if self.0.len() >= MAX_INITIATED {
            self.0.pop_front();
        }
        self.0.push_back(logon_id.to_owned());
    }

    fn take(&mut self, logon_id: &str) -> bool {
        match self.0.iter().position(|known| known == logon_id) {
            Some(at) => {
                self.0.remove(at);
                true
            }
            None => false,
        }
    }
}

fn service_of(record: &Record) -> Option<Service> {
    match record.logon_type? {
        2 | 7 | 11 | 13 => Some(Service::Console),
        10 | 12 => Some(Service::Rdp),
        3 | 8 => Some(
            if record.logon_process.as_deref() == Some(SSH_LOGON_PROCESS) {
                Service::Sshd
            } else {
                Service::Network
            },
        ),
        4 | 5 => Some(Service::System),
        _ => None,
    }
}

fn is_noise(record: &Record) -> bool {
    let system_sid = record
        .sid
        .as_deref()
        .is_some_and(|sid| SYSTEM_SIDS.contains(&sid));
    let machine_or_helper = record.user.as_deref().is_some_and(|name| {
        name.ends_with('$')
            || HELPER_PREFIXES
                .iter()
                .any(|prefix| name.to_ascii_uppercase().starts_with(prefix))
    });
    system_sid || machine_or_helper
}

fn is_virtual_service_logon(record: &Record) -> bool {
    matches!(record.logon_type, Some(4 | 5))
        && record
            .sid
            .as_deref()
            .is_some_and(|sid| !sid.starts_with(ACCOUNT_SID_PREFIX))
}

fn event(kind: Kind, service: Service, record: &Record) -> Classified {
    Classified {
        kind,
        service,
        user: record.user.as_deref().and_then(user_text),
        address: record.address,
    }
}

fn classify(record: &Record, initiated: &mut Initiated) -> Option<Classified> {
    match record.event_id {
        1102 => Some(Classified {
            kind: Kind::LogCleared,
            service: Service::Other,
            user: None,
            address: None,
        }),
        4624 if !is_noise(record) && !is_virtual_service_logon(record) => {
            Some(event(Kind::LoginSuccess, service_of(record)?, record))
        }
        4625 if !is_noise(record) => {
            let invalid = record
                .sub_status
                .as_deref()
                .is_some_and(|status| status.eq_ignore_ascii_case(SUB_STATUS_NO_SUCH_USER));
            let kind = if invalid {
                Kind::InvalidUser
            } else {
                Kind::LoginFailure
            };
            Some(event(kind, service_of(record)?, record))
        }
        4634 if !is_noise(record) && !is_virtual_service_logon(record) => {
            let service = service_of(record)?;
            let announced = record
                .logon_id
                .as_deref()
                .is_some_and(|logon_id| initiated.take(logon_id));
            (!announced).then(|| event(Kind::Logoff, service, record))
        }
        4647 if !is_noise(record) => {
            if let Some(logon_id) = record.logon_id.as_deref() {
                initiated.announce(logon_id);
            }
            Some(event(Kind::Logoff, Service::Console, record))
        }
        _ => None,
    }
}

/// Classifies the records in the order given and keeps those the section counts.
pub(crate) fn count_worthy(records: &[Record], initiated: &mut Initiated) -> Vec<Counted> {
    records
        .iter()
        .filter_map(|record| {
            classify(record, initiated).map(|event| Counted {
                record_id: record.record_id,
                at: record.at,
                event,
            })
        })
        .collect()
}
