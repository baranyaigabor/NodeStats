//! The vocabulary of the traffic summary.

use crate::engine_access::Access;
use serde::Serialize;
use std::{
    collections::BTreeSet,
    net::{IpAddr, Ipv4Addr, SocketAddr},
};
use time::OffsetDateTime;

const SHARED_ADDRESS_FIRST_OCTET: u8 = 100;
const SHARED_ADDRESS_SECOND_OCTET_MASK: u8 = 0xC0;
const SHARED_ADDRESS_SECOND_OCTET_VALUE: u8 = 0x40;
const LINK_LOCAL_V6_MASK: u16 = 0xffc0;
const LINK_LOCAL_V6_PREFIX: u16 = 0xfe80;
const UNIQUE_LOCAL_V6_MASK: u16 = 0xfe00;
const UNIQUE_LOCAL_V6_PREFIX: u16 = 0xfc00;

/// One established TCP connection as one end of it sees it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub(crate) struct Connection {
    pub local: SocketAddr,
    pub remote: SocketAddr,
}

impl Connection {
    /// The same connection as the other end sees it.
    pub(crate) const fn reversed(self) -> Self {
        Self {
            local: self.remote,
            remote: self.local,
        }
    }
}

/// How the operating system names the owner of a network namespace.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub(crate) enum Owner {
    /// A Docker container, by its runtime id. The short and the full form belong together.
    Container(String),
    /// A Kubernetes Pod, by its uid.
    Pod(String),
}

/// A running workload of the snapshot whose sockets should be read.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Wanted {
    pub node: String,
    pub owner: Owner,
}

/// The sockets one workload has in its own network namespace.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Sockets {
    pub established: Vec<Connection>,
    pub listening: BTreeSet<u16>,
}

/// The sockets of one workload.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Observed {
    pub node: String,
    pub sockets: Sockets,
}

/// What a source read in one pass.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Reading {
    pub workloads: Vec<Observed>,
    /// Established connections of the machine itself, which belong to no workload.
    pub host_connections: u32,
    /// Workloads that were wanted but whose sockets could not be read.
    pub unobserved: u32,
    /// Whether a limit stopped the read before everything was seen.
    pub truncated: bool,
    /// The method that produced this reading, when it differs from the one the source names.
    pub method: Option<Method>,
}

/// Where the connections come from. A platform constructs only the variant of its own source.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub(crate) enum Method {
    /// `/proc/<pid>/net/tcp` of one process of every workload, found through its control group.
    ProcNetTcp,
    /// The system `netstat`.
    Netstat,
    /// The system `lsof`, for a caller to whom the system hides the table `netstat` reads.
    Lsof,
    /// `GetExtendedTcpTable`.
    ExtendedTcpTable,
    /// No source exists on this platform.
    None,
}

/// Whether the connections of a workload can be told from the connections of its machine. A
/// platform constructs only the variant of its own source.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub(crate) enum Attribution {
    /// Every workload has its own sockets that can be read.
    Supported,
    /// The workloads run inside another kernel or the tables do not name them.
    Unsupported,
}

/// What a source can do on this platform.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Support {
    pub method: Method,
    pub attribution: Attribution,
}

/// A place the established connections are read from.
pub(crate) trait Source: Send + Sync {
    /// What the source can do here.
    fn support(&self) -> Support;

    /// Reads the sockets of the wanted workloads. A source without attribution only counts the
    /// connections of the machine.
    fn read(&self, wanted: &[Wanted]) -> Result<Reading, Access>;
}

/// The kind of endpoint outside every known network.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ExternalClass {
    /// Routable on the internet.
    Public,
    /// A private, unique-local or shared address space.
    Private,
    /// An address that is only valid on its own link.
    LinkLocal,
}

impl ExternalClass {
    /// The class of an address that no known workload owns.
    pub(crate) fn of(address: IpAddr) -> Self {
        match address {
            IpAddr::V4(address) => Self::of_v4(address),
            IpAddr::V6(address) => {
                let first = address.segments()[0];
                if first & LINK_LOCAL_V6_MASK == LINK_LOCAL_V6_PREFIX {
                    Self::LinkLocal
                } else if first & UNIQUE_LOCAL_V6_MASK == UNIQUE_LOCAL_V6_PREFIX {
                    Self::Private
                } else {
                    Self::Public
                }
            }
        }
    }

    fn of_v4(address: Ipv4Addr) -> Self {
        let [first, second, ..] = address.octets();
        let shared = first == SHARED_ADDRESS_FIRST_OCTET
            && second & SHARED_ADDRESS_SECOND_OCTET_MASK == SHARED_ADDRESS_SECOND_OCTET_VALUE;
        if address.is_link_local() {
            Self::LinkLocal
        } else if address.is_private() || shared {
            Self::Private
        } else {
            Self::Public
        }
    }

    /// The name used in node identifiers and on the wire.
    pub(crate) const fn name(self) -> &'static str {
        match self {
            Self::Public => "public",
            Self::Private => "private",
            Self::LinkLocal => "linkLocal",
        }
    }
}

/// The moment range the connections were read in.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct Window {
    #[serde(with = "time::serde::rfc3339")]
    pub from: OffsetDateTime,
    #[serde(with = "time::serde::rfc3339")]
    pub to: OffsetDateTime,
}

/// What became of the connections that were read.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct Counters {
    /// Connections that count towards an observed edge.
    pub attributed: u32,
    /// Connections that were counted at the client end.
    pub inbound: u32,
    /// Connections of a workload to itself or over loopback.
    pub internal: u32,
    /// Connections whose ends no workload of the snapshot owns.
    pub unattributed: u32,
    /// Connections whose ends could belong to more than one workload.
    pub ambiguous: u32,
}

/// The `traffic` object of the section: how the observed edges came about and how much of the
/// traffic could not be attributed.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Summary {
    pub method: Method,
    pub attribution: Attribution,
    pub workloads: u32,
    pub unobserved: u32,
    pub connections: u32,
    pub attributed: u32,
    pub inbound: u32,
    pub internal: u32,
    pub unattributed: u32,
    pub ambiguous: u32,
    pub truncated: bool,
}
