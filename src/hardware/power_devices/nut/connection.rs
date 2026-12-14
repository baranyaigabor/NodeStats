//! One bounded conversation with a NUT server.
//!
//! The connection, every read and the whole conversation have their own timeout. Line length, line
//! count and total bytes are bounded, so a slow, silent or chatty server can neither stall the
//! section for long nor fill memory.

use super::{
    protocol::{self, Line, NutError, Request},
    settings::Endpoint,
};
use std::{
    collections::BTreeMap,
    io::{self, BufRead, BufReader, Read, Write},
    net::{TcpStream, ToSocketAddrs},
    time::{Duration, Instant},
};

const MAX_ADDRESSES: usize = 4;
const MAX_LINE_BYTES: u64 = 1024;
const MAX_LIST_LINES: usize = 1024;
const MAX_RESPONSE_BYTES: usize = 128 * 1024;
const LOGOUT_LINE: &[u8] = b"LOGOUT\n";

/// The time limits of a conversation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Timeouts {
    /// The longest a single connection attempt may take.
    pub(crate) connect: Duration,
    /// The longest a single read or write may wait.
    pub(crate) io: Duration,
    /// The longest the whole conversation may take.
    pub(crate) total: Duration,
}

impl Timeouts {
    /// The limits of a production poll.
    pub(crate) const STANDARD: Self = Self {
        connect: Duration::from_secs(2),
        io: Duration::from_secs(2),
        total: Duration::from_secs(5),
    };
}

/// The answer for one UPS: its variables, or why they could not be read.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DeviceReply {
    pub(crate) ups: String,
    pub(crate) variables: Result<BTreeMap<String, String>, NutError>,
}

/// Asks the server for the variables of its devices.
///
/// With a configured UPS name only that device is queried, otherwise the first devices of
/// `LIST UPS`. An error here means the server could not be reached or spoke nonsense. A device
/// that fails on its own, for example with `ERR DATA-STALE`, is reported inside its reply.
pub(crate) fn fetch(endpoint: &Endpoint, timeouts: Timeouts) -> Result<Vec<DeviceReply>, NutError> {
    let mut session = Session::open(endpoint, timeouts)?;
    let names = match &endpoint.ups {
        Some(name) => vec![name.clone()],
        None => protocol::parse_ups_names(&session.list(&Request::ListUps)?),
    };
    let mut replies = Vec::with_capacity(names.len());
    for ups in names {
        match session.list(&Request::ListVariables(ups.clone())) {
            Ok(body) => replies.push(DeviceReply {
                variables: Ok(protocol::parse_variables(&ups, &body)),
                ups,
            }),
            Err(error) if error.is_device_level() => replies.push(DeviceReply {
                variables: Err(error),
                ups,
            }),
            Err(error) => return Err(error),
        }
    }
    session.say_goodbye();
    Ok(replies)
}

struct Session {
    reader: BufReader<TcpStream>,
    started: Instant,
    timeouts: Timeouts,
    bytes_read: usize,
}

impl Session {
    fn open(endpoint: &Endpoint, timeouts: Timeouts) -> Result<Self, NutError> {
        let addresses = (endpoint.host.as_str(), endpoint.port)
            .to_socket_addrs()
            .map_err(|error| NutError::Connect(error.to_string()))?;
        let mut last_error = String::from("the host name resolved to no address");
        for address in addresses.take(MAX_ADDRESSES) {
            match TcpStream::connect_timeout(&address, timeouts.connect) {
                Ok(stream) => {
                    return Ok(Self {
                        reader: BufReader::new(stream),
                        started: Instant::now(),
                        timeouts,
                        bytes_read: 0,
                    });
                }
                Err(error) => last_error = error.to_string(),
            }
        }
        Err(NutError::Connect(last_error))
    }

    fn list(&mut self, request: &Request) -> Result<Vec<String>, NutError> {
        self.send(request)?;
        let expected = request.list_name();
        let mut body: Vec<String> = Vec::new();
        let mut begun = false;
        loop {
            let text = self.read_line()?;
            match Line::parse(&text) {
                Line::Error(code) => return Err(NutError::from_code(code)),
                Line::Begin(list) if !begun && list == expected => begun = true,
                Line::End(list) if begun && list == expected => return Ok(body),
                Line::Item(item) if begun => {
                    if body.len() >= MAX_LIST_LINES {
                        return Err(NutError::Protocol("the list is too long".into()));
                    }
                    body.push(item.to_owned());
                }
                Line::Begin(_) | Line::End(_) | Line::Item(_) => {
                    return Err(NutError::Protocol(
                        "the reply does not match the query".into(),
                    ));
                }
            }
        }
    }

    fn send(&mut self, request: &Request) -> Result<(), NutError> {
        self.arm_timeout(|stream, timeout| stream.set_write_timeout(Some(timeout)))?;
        self.reader
            .get_mut()
            .write_all(request.line().as_bytes())
            .map_err(io_error)
    }

    fn read_line(&mut self) -> Result<String, NutError> {
        self.arm_timeout(|stream, timeout| stream.set_read_timeout(Some(timeout)))?;
        let mut buffer = Vec::new();
        let read = (&mut self.reader)
            .take(MAX_LINE_BYTES + 1)
            .read_until(b'\n', &mut buffer)
            .map_err(io_error)?;
        if read == 0 {
            return Err(NutError::Io("the server closed the connection".into()));
        }
        if buffer.last() != Some(&b'\n') {
            return Err(if read as u64 > MAX_LINE_BYTES {
                NutError::Protocol("a line is too long".into())
            } else {
                NutError::Io("the server closed the connection inside a line".into())
            });
        }
        self.bytes_read += read;
        if self.bytes_read > MAX_RESPONSE_BYTES {
            return Err(NutError::Protocol("the reply is too large".into()));
        }
        let line = String::from_utf8_lossy(&buffer);
        Ok(line.trim_end_matches(['\r', '\n']).to_owned())
    }

    fn arm_timeout(
        &self,
        apply: impl FnOnce(&TcpStream, Duration) -> io::Result<()>,
    ) -> Result<(), NutError> {
        let remaining = self
            .timeouts
            .total
            .checked_sub(self.started.elapsed())
            .filter(|left| !left.is_zero())
            .ok_or_else(|| NutError::Io("the conversation ran out of time".into()))?;
        apply(self.reader.get_ref(), remaining.min(self.timeouts.io)).map_err(io_error)
    }

    /// Ends the conversation politely. The data is already read, so a failure here is harmless.
    fn say_goodbye(&mut self) {
        let _ = self.reader.get_mut().write_all(LOGOUT_LINE);
    }
}

fn io_error(error: io::Error) -> NutError {
    match error.kind() {
        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut => {
            NutError::Io("the server did not answer in time".into())
        }
        _ => NutError::Io(error.to_string()),
    }
}

#[cfg(test)]
mod tests;
