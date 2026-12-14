//! The Windows source: the established TCP connections of the machine, counted from the native
//! connection tables.
//!
//! `GetExtendedTcpTable` lists the connections of the machine with their owning process. The
//! containers of Docker Desktop live in a virtual machine and Windows containers use their own
//! virtual network, so no row can be attributed to a workload. The count stays useful as the
//! traffic the summary could not attribute. The raw tables are decoded by pure functions over
//! bytes, which keeps the layout testable on any platform.

use super::model::{Attribution, Method, Reading, Source, Support, Wanted};
use crate::engine_access::Access;
#[cfg(windows)]
use std::ffi::c_void;
#[cfg(windows)]
use windows_sys::Win32::{
    Foundation::{ERROR_INSUFFICIENT_BUFFER, NO_ERROR},
    NetworkManagement::IpHelper::{GetExtendedTcpTable, TCP_TABLE_OWNER_PID_CONNECTIONS},
};

const WORD: usize = 4;
const IPV6_BYTES: usize = 16;
const ESTABLISHED_STATE: u32 = 5;
const TCP4_ROW_BYTES: usize = 6 * WORD;
const TCP4_STATE_OFFSET: usize = 0;
const TCP6_ROW_BYTES: usize = 2 * IPV6_BYTES + 6 * WORD;
const TCP6_STATE_OFFSET: usize = 2 * IPV6_BYTES + 4 * WORD;
#[cfg(windows)]
const AF_INET: u32 = 2;
#[cfg(windows)]
const AF_INET6: u32 = 23;
#[cfg(windows)]
const MAX_TABLE_ATTEMPTS: usize = 5;
#[cfg(windows)]
const MAX_TABLE_BYTES: u32 = 16 * 1024 * 1024;

/// The row layout of one connection table.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Family {
    Ipv4,
    Ipv6,
}

impl Family {
    const fn row_bytes(self) -> usize {
        match self {
            Self::Ipv4 => TCP4_ROW_BYTES,
            Self::Ipv6 => TCP6_ROW_BYTES,
        }
    }

    const fn state_offset(self) -> usize {
        match self {
            Self::Ipv4 => TCP4_STATE_OFFSET,
            Self::Ipv6 => TCP6_STATE_OFFSET,
        }
    }
}

fn word(bytes: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_ne_bytes(
        bytes.get(at..at + WORD)?.try_into().ok()?,
    ))
}

/// Counts the established rows of a `MIB_TCPTABLE_OWNER_PID` or `MIB_TCP6TABLE_OWNER_PID` table.
///
/// A table whose header promises more rows than its bytes hold is read as far as it goes.
pub(super) fn count_established(table: &[u8], family: Family) -> u32 {
    let Some(announced) = word(table, 0) else {
        return 0;
    };
    let rows = table.get(WORD..).unwrap_or_default();
    let count = rows
        .chunks_exact(family.row_bytes())
        .take(announced as usize)
        .filter(|row| word(row, family.state_offset()) == Some(ESTABLISHED_STATE))
        .count();
    u32::try_from(count).unwrap_or(u32::MAX)
}

#[cfg(windows)]
fn read_table(family: Family) -> Result<Vec<u8>, Access> {
    let address_family = match family {
        Family::Ipv4 => AF_INET,
        Family::Ipv6 => AF_INET6,
    };
    let mut size = 0_u32;
    for _ in 0..MAX_TABLE_ATTEMPTS {
        let mut buffer = vec![0_u32; (size as usize).div_ceil(WORD)];
        let status = unsafe {
            GetExtendedTcpTable(
                buffer.as_mut_ptr().cast::<c_void>(),
                &mut size,
                0,
                address_family,
                TCP_TABLE_OWNER_PID_CONNECTIONS,
                0,
            )
        };
        match status {
            NO_ERROR => {
                return Ok(buffer.iter().flat_map(|word| word.to_ne_bytes()).collect());
            }
            ERROR_INSUFFICIENT_BUFFER if size <= MAX_TABLE_BYTES => {}
            _ => return Err(Access::Unknown),
        }
    }
    Err(Access::Unknown)
}

/// Counts the connections of the machine with the native connection tables.
#[derive(Default)]
pub(super) struct ExtendedTcpTable;

impl Source for ExtendedTcpTable {
    fn support(&self) -> Support {
        Support {
            method: Method::ExtendedTcpTable,
            attribution: Attribution::Unsupported,
        }
    }

    #[cfg(windows)]
    fn read(&self, _wanted: &[Wanted]) -> Result<Reading, Access> {
        let mut host_connections = 0_u32;
        for family in [Family::Ipv4, Family::Ipv6] {
            host_connections =
                host_connections.saturating_add(count_established(&read_table(family)?, family));
        }
        Ok(Reading {
            host_connections,
            ..Reading::default()
        })
    }

    #[cfg(not(windows))]
    fn read(&self, _wanted: &[Wanted]) -> Result<Reading, Access> {
        Err(Access::Unsupported)
    }
}
