//! The network policy of a check: which addresses a probe may connect to.
//!
//! The address of the configured target is always allowed, because the administrator chose it. Any
//! other address, reached through a redirect, must not be on a private or local network, unless the
//! target itself is on one and the check is marked `allow_private`. The decision is taken on the
//! addresses the connection will really use, so a host name that later resolves somewhere else is
//! caught as well.

use std::{
    io,
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
use ureq::Resolver;

/// The text recorded when the guard stops a redirect.
pub(crate) const REFUSAL_TEXT: &str = "redirect to a private or local address is not allowed";

fn private_v4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_unspecified()
        || ip.is_broadcast()
        || ip.is_multicast()
        || (octets[0] == 100 && octets[1] & 0xC0 == 64)
}

fn private_v6(ip: Ipv6Addr) -> bool {
    if let Some(mapped) = ip.to_ipv4_mapped() {
        return private_v4(mapped);
    }
    let first = ip.segments()[0];
    ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || first & 0xFE00 == 0xFC00
        || first & 0xFFC0 == 0xFE80
}

/// Whether `ip` is on a private, loopback, link-local, shared or otherwise non-public network.
pub(crate) fn is_private(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => private_v4(ip),
        IpAddr::V6(ip) => private_v6(ip),
    }
}

/// Resolves host names for one probe and enforces the network policy.
#[derive(Debug)]
pub(crate) struct Guard {
    target: String,
    allow_private: bool,
    target_private: AtomicBool,
    refused: AtomicBool,
}

impl Guard {
    /// A guard for a probe whose configured target is `host:port`.
    pub(crate) fn new(host_and_port: &str, allow_private: bool) -> Arc<Self> {
        Arc::new(Self {
            target: host_and_port.to_ascii_lowercase(),
            allow_private,
            target_private: AtomicBool::new(false),
            refused: AtomicBool::new(false),
        })
    }

    /// Resolves the configured target of the probe. Its addresses are always allowed. Whether they
    /// are private decides if a redirect may stay on a private network.
    pub(crate) fn resolve_target(&self, netloc: &str) -> io::Result<Vec<SocketAddr>> {
        let addresses: Vec<SocketAddr> = netloc.to_socket_addrs()?.collect();
        self.target_private.store(
            addresses.iter().any(|address| is_private(address.ip())),
            Ordering::Relaxed,
        );
        Ok(addresses)
    }

    fn resolve_other(&self, netloc: &str) -> io::Result<Vec<SocketAddr>> {
        let addresses: Vec<SocketAddr> = netloc.to_socket_addrs()?.collect();
        if self.allow_private && self.target_private.load(Ordering::Relaxed) {
            return Ok(addresses);
        }
        let public: Vec<SocketAddr> = addresses
            .into_iter()
            .filter(|address| !is_private(address.ip()))
            .collect();
        if public.is_empty() {
            self.refused.store(true, Ordering::Relaxed);
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                REFUSAL_TEXT,
            ));
        }
        Ok(public)
    }

    /// Whether the guard stopped a connection during the probe.
    pub(crate) fn refused(&self) -> bool {
        self.refused.load(Ordering::Relaxed)
    }
}

/// The resolver handed to the HTTP client, backed by a shared [`Guard`].
pub(crate) struct GuardedResolver(Arc<Guard>);

impl Guard {
    /// A resolver for the HTTP client that applies this guard.
    pub(crate) fn resolver(self: &Arc<Self>) -> GuardedResolver {
        GuardedResolver(Arc::clone(self))
    }
}

impl Resolver for GuardedResolver {
    fn resolve(&self, netloc: &str) -> io::Result<Vec<SocketAddr>> {
        if netloc.eq_ignore_ascii_case(&self.0.target) {
            self.0.resolve_target(netloc)
        } else {
            self.0.resolve_other(netloc)
        }
    }
}
