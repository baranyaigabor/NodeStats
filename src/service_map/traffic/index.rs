//! Maps the addresses of a connection to the workloads of the same snapshot.
//!
//! An address only means something inside one network: two Docker networks may hand out the same
//! address, and a Pod address belongs to its cluster. The index therefore never looks an address up
//! alone. It looks it up in the network of the workload that holds the other end of the connection.

use crate::service_map::model::{Node, NodeKind};
use std::{
    collections::BTreeMap,
    net::{IpAddr, Ipv4Addr, Ipv6Addr},
};

const IPV4_BITS: u8 = 32;
const IPV6_BITS: u8 = 128;

/// An address range such as `172.18.0.0/16`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Cidr {
    base: IpAddr,
    prefix: u8,
}

impl Cidr {
    fn parse(text: &str) -> Option<Self> {
        let (base, prefix) = text.split_once('/')?;
        let base = canonical(base.parse().ok()?);
        let prefix: u8 = prefix.parse().ok()?;
        let width = match base {
            IpAddr::V4(_) => IPV4_BITS,
            IpAddr::V6(_) => IPV6_BITS,
        };
        (prefix <= width).then_some(Self { base, prefix })
    }

    fn contains(self, address: IpAddr) -> bool {
        match (self.base, address) {
            (IpAddr::V4(base), IpAddr::V4(address)) => contains_v4(base, self.prefix, address),
            (IpAddr::V6(base), IpAddr::V6(address)) => contains_v6(base, self.prefix, address),
            (IpAddr::V4(_), IpAddr::V6(_)) | (IpAddr::V6(_), IpAddr::V4(_)) => false,
        }
    }
}

fn contains_v4(base: Ipv4Addr, prefix: u8, address: Ipv4Addr) -> bool {
    let mask = u32::MAX
        .checked_shl(u32::from(IPV4_BITS - prefix))
        .unwrap_or(0);
    u32::from(base) & mask == u32::from(address) & mask
}

fn contains_v6(base: Ipv6Addr, prefix: u8, address: Ipv6Addr) -> bool {
    let mask = u128::MAX
        .checked_shl(u32::from(IPV6_BITS - prefix))
        .unwrap_or(0);
    u128::from(base) & mask == u128::from(address) & mask
}

/// The address in its shortest form: an IPv4 address that arrives wrapped in IPv6 is IPv4.
pub(super) fn canonical(address: IpAddr) -> IpAddr {
    match address {
        IpAddr::V6(address) => address
            .to_ipv4_mapped()
            .map_or(IpAddr::V6(address), IpAddr::V4),
        IpAddr::V4(_) => address,
    }
}

/// Whether the address is its machine's own loopback.
pub(super) fn is_loopback(address: IpAddr) -> bool {
    match canonical(address) {
        IpAddr::V4(address) => address.is_loopback(),
        IpAddr::V6(address) => address == Ipv6Addr::LOCALHOST,
    }
}

/// Whether the address cannot be the end of a connection to anything.
pub(super) fn is_unspecified(address: IpAddr) -> bool {
    match canonical(address) {
        IpAddr::V4(address) => address == Ipv4Addr::UNSPECIFIED,
        IpAddr::V6(address) => address.is_unspecified(),
    }
}

/// A network of one engine: the unit inside which an address is unique.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Scope<'a> {
    engine: &'static str,
    network: &'a str,
}

/// What an address stands for in a network.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Resolution {
    /// Exactly one workload holds the address.
    Node(usize),
    /// More than one workload holds the address, so none of them may be named.
    Ambiguous,
    /// No workload of the snapshot holds the address.
    Unknown,
}

/// The addresses of the workloads and the address ranges of the networks of one snapshot.
pub(super) struct AddressIndex<'a> {
    nodes: &'a [Node],
    by_id: BTreeMap<&'a str, usize>,
    holders: BTreeMap<(Scope<'a>, IpAddr), Vec<usize>>,
    scopes: BTreeMap<(usize, IpAddr), Vec<Scope<'a>>>,
    ranges: BTreeMap<Scope<'a>, Vec<Cidr>>,
}

impl<'a> AddressIndex<'a> {
    /// Indexes the nodes. Network nodes contribute their ranges, workload nodes their addresses.
    pub(super) fn new(nodes: &'a [Node]) -> Self {
        let mut index = Self {
            nodes,
            by_id: BTreeMap::new(),
            holders: BTreeMap::new(),
            scopes: BTreeMap::new(),
            ranges: BTreeMap::new(),
        };
        for (position, node) in nodes.iter().enumerate() {
            index.by_id.entry(node.id.as_str()).or_insert(position);
            match node.kind {
                NodeKind::Network => index.add_ranges(node),
                NodeKind::Container | NodeKind::Pod | NodeKind::Service => {
                    index.add_addresses(position, node);
                }
                NodeKind::External => {}
            }
        }
        index
    }

    fn add_ranges(&mut self, network: &'a Node) {
        let ranges = network.subnets.iter().filter_map(|text| Cidr::parse(text));
        let scope = Scope {
            engine: network.engine,
            network: network.name.as_str(),
        };
        self.ranges.entry(scope).or_default().extend(ranges);
    }

    fn add_addresses(&mut self, position: usize, node: &'a Node) {
        for entry in &node.addresses {
            let Ok(address) = entry.address.parse::<IpAddr>() else {
                continue;
            };
            let address = canonical(address);
            let scope = Scope {
                engine: node.engine,
                network: entry.network.as_str(),
            };
            let holders = self.holders.entry((scope, address)).or_default();
            if !holders.contains(&position) {
                holders.push(position);
            }
            let scopes = self.scopes.entry((position, address)).or_default();
            if !scopes.contains(&scope) {
                scopes.push(scope);
            }
        }
    }

    /// The node at a position that [`Self::position`] or [`Resolution::Node`] returned.
    pub(super) fn node(&self, position: usize) -> &'a Node {
        &self.nodes[position]
    }

    /// The position of the node with this identifier.
    pub(super) fn position(&self, id: &str) -> Option<usize> {
        self.by_id.get(id).copied()
    }

    /// The network a workload holds `address` in, when that is exactly one.
    pub(super) fn local_network(&self, workload: usize, address: IpAddr) -> Option<Scope<'a>> {
        match self.scopes.get(&(workload, canonical(address)))?.as_slice() {
            [scope] => Some(*scope),
            _ => None,
        }
    }

    /// Who holds `address` in `network`.
    pub(super) fn resolve(&self, network: Scope, address: IpAddr) -> Resolution {
        match self
            .holders
            .get(&(network, canonical(address)))
            .map(Vec::as_slice)
        {
            Some([only]) => Resolution::Node(*only),
            Some([_, _, ..]) => Resolution::Ambiguous,
            Some([]) | None => Resolution::Unknown,
        }
    }

    /// Whether `network` has an address range that contains `address`.
    pub(super) fn in_range(&self, network: Scope, address: IpAddr) -> bool {
        let address = canonical(address);
        self.ranges
            .get(&network)
            .is_some_and(|ranges| ranges.iter().any(|range| range.contains(address)))
    }
}
