//! The graphics time of each process on macOS, from the `AGXDeviceUserClient` entries of the I/O
//! registry.
//!
//! Every client of the graphics driver publishes `AppUsage`, one entry per API with the nanoseconds
//! the adapter spent on it for that client. The share of a process is the growth of that time over
//! the time between two readings, summed over the process's clients. The first reading, a client
//! that is new, a client whose process changed and a counter that fell give no figure rather than a
//! guessed one.

use crate::iokit;
use plist::Value;
use std::{
    collections::{BTreeMap, HashMap},
    ffi::CStr,
    time::Instant,
};

/// The name of this source in the `sources` lists of the section.
pub(crate) const SOURCE: &str = "ioregistryUsage";

const ACCELERATOR_CLASS: &CStr = c"IOAccelerator";
const CLIENT_CLASS: &CStr = c"AGXDeviceUserClient";
/// How deep the walk below an accelerator looks for clients.
const MAX_DEPTH: u32 = 8;
const CREATOR_KEY: &CStr = c"IOUserClientCreator";
const USAGE_KEY: &CStr = c"AppUsage";
const TIME_KEY: &str = "accumulatedGPUTime";
const CREATOR_PREFIX: &str = "pid ";
const MAX_PERCENT: f64 = 100.0;

/// One client of the graphics driver: its registry id, its process and the nanoseconds it has used.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Client {
    pub(crate) id: u64,
    pub(crate) pid: u32,
    pub(crate) accumulated_ns: u64,
}

/// The process id that a creator text names, such as `pid 123, name`.
pub(crate) fn creator_pid(creator: &str) -> Option<u32> {
    creator
        .strip_prefix(CREATOR_PREFIX)?
        .split(',')
        .next()?
        .trim()
        .parse()
        .ok()
}

/// The nanoseconds of all `AppUsage` entries of one client. `None` when an entry lacks the time, so
/// a client with an unreadable entry is left out instead of counted short.
pub(crate) fn accumulated_time(usage: &[Value]) -> Option<u64> {
    let mut total: u64 = 0;
    for entry in usage {
        let time = entry
            .as_dictionary()?
            .get(TIME_KEY)?
            .as_unsigned_integer()?;
        total = total.checked_add(time)?;
    }
    Some(total)
}

/// Every graphics client with a readable process and usage. The clients are children of the
/// accelerators in the registry, so the walk starts at each accelerator. A client without a readable
/// process or usage is left out.
#[cfg(target_os = "macos")]
pub(crate) fn read_clients() -> Vec<Client> {
    let mut clients = Vec::new();
    for accelerator in iokit::services(ACCELERATOR_CLASS) {
        collect_clients(&accelerator, 0, &mut clients);
    }
    clients
}

#[cfg(target_os = "macos")]
fn collect_clients(entry: &iokit::Object, depth: u32, clients: &mut Vec<Client>) {
    if depth > MAX_DEPTH {
        return;
    }
    for child in entry.children() {
        if child.conforms_to(CLIENT_CLASS)
            && let Some(client) = client_of(&child)
        {
            clients.push(client);
        }
        collect_clients(&child, depth + 1, clients);
    }
}

#[cfg(target_os = "macos")]
fn client_of(entry: &iokit::Object) -> Option<Client> {
    let id = entry.registry_id()?;
    let creator = entry.property(CREATOR_KEY)?;
    let pid = creator.as_string().and_then(creator_pid)?;
    let usage = entry.property(USAGE_KEY)?;
    let accumulated_ns = accumulated_time(usage.as_array()?)?;
    Some(Client {
        id,
        pid,
        accumulated_ns,
    })
}

/// Remembers the previous reading of every client and turns two readings into shares.
#[derive(Default)]
pub(crate) struct Tracker {
    previous: HashMap<u64, (u32, u64)>,
    taken: Option<Instant>,
}

impl Tracker {
    /// The share of the time per process since the previous call, in percent and clamped to 0..=100.
    /// Empty on the first call, and for a process whose clients are all new, restarted or fell back.
    pub(crate) fn shares(&mut self, clients: &[Client], now: Instant) -> BTreeMap<u32, f64> {
        let elapsed_ns = self
            .taken
            .replace(now)
            .map(|before| now.duration_since(before).as_nanos() as f64);
        let previous = std::mem::take(&mut self.previous);
        self.previous = clients
            .iter()
            .map(|client| (client.id, (client.pid, client.accumulated_ns)))
            .collect();
        let Some(elapsed_ns) = elapsed_ns.filter(|elapsed| *elapsed > 0.0) else {
            return BTreeMap::new();
        };
        let mut shares: BTreeMap<u32, f64> = BTreeMap::new();
        for client in clients {
            let Some(&(pid, before)) = previous.get(&client.id) else {
                continue;
            };
            if pid != client.pid {
                continue;
            }
            let Some(growth) = client.accumulated_ns.checked_sub(before) else {
                continue;
            };
            *shares.entry(client.pid).or_default() += growth as f64 / elapsed_ns * 100.0;
        }
        for share in shares.values_mut() {
            *share = share.clamp(0.0, MAX_PERCENT);
        }
        shares
    }
}

#[cfg(test)]
mod tests;
