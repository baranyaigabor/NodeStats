//! Read TCP socket counters through the same read-only Linux UAPI used by iproute2.

use std::{
    collections::HashMap,
    mem,
    os::fd::{AsRawFd, FromRawFd, OwnedFd},
    time::{Duration, Instant},
};

use super::super::MAX_JS_SAFE_INT;

const NETLINK_HEADER_LEN: usize = 16;
const INET_DIAG_REQUEST_LEN: usize = 56;
const INET_DIAG_MESSAGE_LEN: usize = 72;
const SOCK_DIAG_BY_FAMILY: u16 = 20;
const NLM_F_REQUEST_DUMP: u16 = 0x301;
const NLM_F_DUMP_INTR: u16 = 0x10;
const NLMSG_ERROR: u16 = 2;
const NLMSG_DONE: u16 = 3;
const INET_DIAG_INFO: u16 = 2;
const TCP_BYTES_RECEIVED: usize = 128;
const TCP_BYTES_SENT: usize = 200;
// ESTABLISHED, FIN_WAIT1, FIN_WAIT2, CLOSE_WAIT, LAST_ACK, and CLOSING.
const TCP_DATA_STATES: u32 = (1 << 1) | (1 << 4) | (1 << 5) | (1 << 8) | (1 << 9) | (1 << 11);
const MAX_DUMP_BYTES: usize = 4 * 1024 * 1024;
const DUMP_BUDGET: Duration = Duration::from_millis(100);

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(super) struct Socket {
    pub(super) inode: u64,
    cookie: [u32; 2],
}

#[derive(Clone, Copy)]
pub(super) struct Counters {
    received: u64,
    sent: u64,
}

pub(super) fn snapshot() -> Option<HashMap<Socket, Counters>> {
    let deadline = Instant::now() + DUMP_BUDGET;
    let mut sockets = HashMap::new();
    dump(libc::AF_INET as u8, deadline, &mut sockets)?;
    dump(libc::AF_INET6 as u8, deadline, &mut sockets)?;
    Some(sockets)
}

fn dump(family: u8, deadline: Instant, sockets: &mut HashMap<Socket, Counters>) -> Option<()> {
    // The fd is dedicated to a single dump. The sequence number identifies its
    // response and a kernel sockaddr_nl peer identifies the sender.
    let fd = unsafe {
        libc::socket(
            libc::AF_NETLINK,
            libc::SOCK_RAW | libc::SOCK_CLOEXEC | libc::SOCK_NONBLOCK,
            libc::NETLINK_SOCK_DIAG,
        )
    };
    if fd < 0 {
        return None;
    }
    let fd = unsafe { OwnedFd::from_raw_fd(fd) };
    let mut kernel: libc::sockaddr_nl = unsafe { mem::zeroed() };
    kernel.nl_family = libc::AF_NETLINK as libc::sa_family_t;

    let mut request = [0; NETLINK_HEADER_LEN + INET_DIAG_REQUEST_LEN];
    let len = request.len() as u32;
    request[..4].copy_from_slice(&len.to_ne_bytes());
    request[4..6].copy_from_slice(&SOCK_DIAG_BY_FAMILY.to_ne_bytes());
    request[6..8].copy_from_slice(&NLM_F_REQUEST_DUMP.to_ne_bytes());
    request[8..12].copy_from_slice(&1u32.to_ne_bytes());
    request[16] = family;
    request[17] = libc::IPPROTO_TCP as u8;
    request[18] = 1 << (INET_DIAG_INFO - 1);
    request[20..24].copy_from_slice(&TCP_DATA_STATES.to_ne_bytes());
    let written = unsafe {
        libc::sendto(
            fd.as_raw_fd(),
            request.as_ptr().cast(),
            request.len(),
            0,
            (&kernel as *const libc::sockaddr_nl).cast(),
            mem::size_of::<libc::sockaddr_nl>() as libc::socklen_t,
        )
    };
    if written != request.len() as isize {
        return None;
    }

    let mut buffer = vec![0; 32 * 1024];
    let mut received = 0;
    loop {
        let timeout = deadline.checked_duration_since(Instant::now())?.as_millis() as libc::c_int;
        let mut poll = libc::pollfd {
            fd: fd.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        if unsafe { libc::poll(&mut poll, 1, timeout) } != 1 || poll.revents & libc::POLLIN == 0 {
            return None;
        }
        let mut sender: libc::sockaddr_nl = unsafe { mem::zeroed() };
        let mut sender_len = mem::size_of::<libc::sockaddr_nl>() as libc::socklen_t;
        let size = unsafe {
            libc::recvfrom(
                fd.as_raw_fd(),
                buffer.as_mut_ptr().cast(),
                buffer.len(),
                libc::MSG_TRUNC,
                (&mut sender as *mut libc::sockaddr_nl).cast(),
                &mut sender_len,
            )
        };
        let size = usize::try_from(size).ok()?;
        if size == 0
            || size > buffer.len()
            || sender.nl_pid != 0
            || sender.nl_family != kernel.nl_family
            || sender_len as usize != mem::size_of::<libc::sockaddr_nl>()
        {
            return None;
        }
        received += size;
        if received > MAX_DUMP_BYTES {
            return None;
        }
        if read_datagram(&buffer[..size], sockets)? {
            return Some(());
        }
    }
}

fn read_datagram(mut datagram: &[u8], sockets: &mut HashMap<Socket, Counters>) -> Option<bool> {
    while !datagram.is_empty() {
        let len = u32_at(datagram, 0)? as usize;
        let message = datagram.get(NETLINK_HEADER_LEN..len)?;
        let kind = u16_at(datagram, 4)?;
        let flags = u16_at(datagram, 6)?;
        if u32_at(datagram, 8)? != 1 || flags & NLM_F_DUMP_INTR != 0 {
            return None;
        }
        match kind {
            NLMSG_ERROR => return None,
            NLMSG_DONE => return (message.is_empty() || u32_at(message, 0)? == 0).then_some(true),
            SOCK_DIAG_BY_FAMILY => {
                if let Some((socket, counters)) = read_socket(message) {
                    sockets.insert(socket, counters);
                }
            }
            _ => {}
        }
        datagram = datagram.get(align4(len)?..)?;
    }
    Some(false)
}

fn read_socket(message: &[u8]) -> Option<(Socket, Counters)> {
    let inode = u64::from(u32_at(message, 68)?);
    let cookie = [u32_at(message, 44)?, u32_at(message, 48)?];
    if inode == 0 || cookie == [u32::MAX; 2] {
        return None;
    }
    let mut attrs = message.get(INET_DIAG_MESSAGE_LEN..)?;
    while !attrs.is_empty() {
        let len = usize::from(u16_at(attrs, 0)?);
        if u16_at(attrs, 2)? & 0x3fff == INET_DIAG_INFO {
            let info = attrs.get(4..len)?;
            // Require both fields to distinguish measured zero from a kernel
            // that returns an older, shorter version of struct tcp_info.
            let received = u64_at(info, TCP_BYTES_RECEIVED)?;
            let sent = u64_at(info, TCP_BYTES_SENT)?;
            return Some((Socket { inode, cookie }, Counters { received, sent }));
        }
        if len < 4 {
            return None;
        }
        attrs = attrs.get(align4(len)?..)?;
    }
    None
}

fn align4(len: usize) -> Option<usize> {
    Some(len.checked_add(3)? & !3)
}

fn u16_at(bytes: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_ne_bytes(bytes.get(at..at + 2)?.try_into().ok()?))
}

fn u32_at(bytes: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_ne_bytes(bytes.get(at..at + 4)?.try_into().ok()?))
}

fn u64_at(bytes: &[u8], at: usize) -> Option<u64> {
    Some(u64::from_ne_bytes(bytes.get(at..at + 8)?.try_into().ok()?))
}

pub(super) fn rates(
    current: &HashMap<Socket, Counters>,
    previous: &HashMap<Socket, Counters>,
    elapsed: Duration,
) -> Option<(u64, u64)> {
    if current.is_empty() || elapsed.is_zero() {
        return None;
    }
    let mut received = 0u64;
    let mut sent = 0u64;
    for (socket, counters) in current {
        let old = previous.get(socket)?;
        received = received.saturating_add(counters.received.checked_sub(old.received)?);
        sent = sent.saturating_add(counters.sent.checked_sub(old.sent)?);
    }
    let to_rate =
        |bytes| ((bytes as f64 / elapsed.as_secs_f64()).round() as u64).min(MAX_JS_SAFE_INT);
    Some((to_rate(received), to_rate(sent)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{Read, Write},
        net::TcpListener,
    };

    #[test]
    fn short_kernel_struct_is_unavailable_and_zero_is_measured() {
        let mut message = vec![0; INET_DIAG_MESSAGE_LEN + 4 + 208];
        message[68..72].copy_from_slice(&42u32.to_ne_bytes());
        message[72..74].copy_from_slice(&212u16.to_ne_bytes());
        message[74..76].copy_from_slice(&INET_DIAG_INFO.to_ne_bytes());
        let (socket, counters) = read_socket(&message).unwrap();
        assert_eq!(socket.inode, 42);
        assert_eq!(counters.received, 0);
        assert_eq!(counters.sent, 0);
        message[72..74].copy_from_slice(&204u16.to_ne_bytes());
        assert!(read_socket(&message).is_none());
    }

    #[test]
    fn missing_baseline_or_reused_inode_never_becomes_a_traffic_spike() {
        let socket = Socket {
            inode: 42,
            cookie: [10, 0],
        };
        let reused = Socket {
            cookie: [11, 0],
            ..socket
        };
        let old = HashMap::from([(
            socket,
            Counters {
                received: 2,
                sent: 4,
            },
        )]);
        let current = HashMap::from([(
            socket,
            Counters {
                received: 2,
                sent: 20,
            },
        )]);
        let reused = HashMap::from([(
            reused,
            Counters {
                received: 50,
                sent: 50,
            },
        )]);
        assert_eq!(rates(&current, &old, Duration::from_secs(2)), Some((0, 8)));
        assert_eq!(
            rates(&current, &HashMap::new(), Duration::from_secs(2)),
            None
        );
        assert_eq!(rates(&reused, &old, Duration::from_secs(2)), None);
    }

    #[test]
    fn reads_own_tcp_socket_counters_when_socket_diagnostics_are_available() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let mut client = std::net::TcpStream::connect(listener.local_addr().unwrap()).unwrap();
        let (mut server, _) = listener.accept().unwrap();
        let inode = std::fs::read_link(format!("/proc/self/fd/{}", client.as_raw_fd())).unwrap();
        let inode: u64 = inode
            .to_str()
            .unwrap()
            .trim_start_matches("socket:[")
            .trim_end_matches(']')
            .parse()
            .unwrap();
        let Some(initial) = snapshot() else {
            eprintln!("Socket diagnostics are unavailable in this test environment");
            return;
        };
        let Some((&socket, before)) = initial.iter().find(|(socket, _)| socket.inode == inode)
        else {
            eprintln!("Kernel does not expose both TCP byte counters");
            return;
        };
        client.write_all(&[5u8; 100]).unwrap();
        server.read_exact(&mut [0u8; 100]).unwrap();
        server.write_all(&[6u8; 120]).unwrap();
        client.read_exact(&mut [0u8; 120]).unwrap();
        let after = snapshot().unwrap()[&socket];
        assert_eq!(after.sent - before.sent, 100);
        assert_eq!(after.received - before.received, 120);
    }
}
