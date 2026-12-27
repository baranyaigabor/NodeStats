//! The address policy of the speed test: every host name is resolved here, and the connection goes to the address that
//! the policy allows. Link-local and multicast addresses, including the cloud metadata address, are never allowed.
//! Private, loopback and shared addresses are never allowed either, so a list entry can never reach the home network.
//! The tests of this crate reach their own loopback servers, which is the one exception they are given.

use std::net::{IpAddr, SocketAddr, ToSocketAddrs};

/// A web origin: scheme, host and port, and nothing else.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Origin {
    pub https: bool,
    pub host: String,
    pub port: u16,
}

impl Origin {
    /// The `Host` header: the host name, with the port when it is not the default one.
    pub(crate) fn host_header(&self) -> String {
        let default = if self.https { 443 } else { 80 };
        let host = if self.host.contains(':') {
            format!("[{}]", self.host)
        } else {
            self.host.clone()
        };
        if self.port == default {
            host
        } else {
            format!("{host}:{}", self.port)
        }
    }
}

/// Why an address may not be measured to, or `None` when it may. Link-local and multicast addresses, including
/// the cloud metadata address, are never allowed. Private, loopback and shared (CGNAT) addresses are allowed only
/// when `allow_private` is set.
pub(crate) fn refusal(address: IpAddr, allow_private: bool) -> Option<&'static str> {
    let v4 = match address {
        IpAddr::V4(v4) => Some(v4),
        IpAddr::V6(v6) => v6.to_ipv4_mapped(),
    };
    if let IpAddr::V6(v6) = address
        && v6.segments()[0] & 0xFFC0 == 0xFE80
    {
        return Some("a link-local address");
    }
    if v4.is_some_and(|v4| v4.is_link_local()) {
        return Some("a link-local address");
    }
    if address.is_multicast() {
        return Some("a multicast address");
    }
    if address.is_unspecified() {
        return Some("an unspecified address");
    }
    let private = match v4 {
        Some(v4) => {
            let octets = v4.octets();
            v4.is_private()
                || v4.is_loopback()
                || v4.is_broadcast()
                || (octets[0] == 100 && octets[1] & 0xC0 == 64)
        }
        None => match address {
            IpAddr::V6(v6) => v6.is_loopback() || v6.segments()[0] & 0xFE00 == 0xFC00,
            IpAddr::V4(_) => false,
        },
    };
    (private && !allow_private).then_some("a private or local address")
}

/// Whether a connection may go to `address`: the policy with private addresses refused. In the tests of this crate
/// the loopback address of the local test servers is allowed, and nothing else that the policy refuses.
pub(crate) fn may_connect(address: IpAddr) -> bool {
    refusal(address, false).is_none() || (cfg!(test) && address.is_loopback())
}

/// The address of `host` that the connection goes to: the first one the policy allows. A host whose addresses are
/// all refused is an error that names the reason, and nothing is connected.
pub(crate) fn checked_address(host: &str, port: u16) -> Result<SocketAddr, String> {
    let addresses: Vec<SocketAddr> = (host, port)
        .to_socket_addrs()
        .map_err(|_| String::from("The server name was not resolved"))?
        .collect();
    if addresses.is_empty() {
        return Err(String::from("The server name was not resolved"));
    }
    if let Some(address) = addresses.iter().find(|address| may_connect(address.ip())) {
        return Ok(*address);
    }
    let reason = addresses
        .iter()
        .find_map(|address| refusal(address.ip(), false))
        .unwrap_or("an address that is not allowed");
    Err(format!(
        "The address of the server is {reason}, which is not allowed"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

    fn ip(text: &str) -> IpAddr {
        text.parse().unwrap()
    }

    #[test]
    fn the_blocked_addresses_of_the_specification_are_refused() {
        // Cloud metadata and link-local are refused even when private addresses are allowed.
        assert!(refusal(ip("169.254.169.254"), false).is_some());
        assert!(refusal(ip("169.254.169.254"), true).is_some());
        assert!(refusal(ip("fe80::1"), false).is_some());
        assert!(refusal(ip("fe80::1"), true).is_some());
        // Loopback, private and shared addresses are refused unless the administrator allowed them.
        assert!(refusal(ip("127.0.0.1"), false).is_some());
        assert!(refusal(ip("::ffff:10.0.0.1"), false).is_some());
        assert!(refusal(ip("100.64.0.1"), false).is_some());
        assert!(refusal(ip("127.0.0.1"), true).is_none());
        assert!(refusal(ip("::ffff:10.0.0.1"), true).is_none());
        assert!(refusal(ip("100.64.0.1"), true).is_none());
    }

    #[test]
    fn public_addresses_and_other_special_ranges() {
        assert!(refusal(ip("8.8.8.8"), false).is_none());
        assert!(refusal(ip("2606:4700:4700::1111"), false).is_none());
        assert!(refusal(ip("224.0.0.1"), true).is_some(), "multicast");
        assert!(refusal(ip("0.0.0.0"), true).is_some(), "unspecified");
        assert!(refusal(ip("fd00::1"), false).is_some(), "unique local");
        assert!(refusal(IpAddr::V4(Ipv4Addr::BROADCAST), false).is_some());
    }

    #[test]
    fn a_host_whose_every_address_is_refused_is_never_connected() {
        for host in ["169.254.169.254", "fe80::1", "10.20.30.40", "100.64.0.1"] {
            let reason = checked_address(host, 443).expect_err(host);
            assert!(reason.contains("not allowed"), "{host}: {reason}");
        }
    }

    #[test]
    fn the_loopback_address_of_a_local_test_server_is_allowed_in_tests() {
        let address = checked_address("127.0.0.1", 8080).unwrap();
        assert_eq!(address.port(), 8080);
    }

    #[test]
    fn the_host_header_carries_the_port_only_when_it_is_not_the_default() {
        let origin = Origin {
            https: true,
            host: String::from("speed.example.test"),
            port: 443,
        };
        assert_eq!(origin.host_header(), "speed.example.test");
        let local = Origin {
            https: false,
            host: String::from("127.0.0.1"),
            port: 8081,
        };
        assert_eq!(local.host_header(), "127.0.0.1:8081");
    }
}
