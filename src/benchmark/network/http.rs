//! A minimal blocking HTTP/1.1 client for the speed test.
//!
//! It speaks what the test needs and no more: keep-alive connections, `Content-Length` and chunked bodies read into
//! a caller's buffer, request bodies that repeat one block, a limit on the head, and no redirects. The connection
//! goes to the address the caller checked. The host name is used only for TLS and for the `Host` header. Every
//! socket call has a timeout of [`IO_TIMEOUT`], and the caller's abort check runs between two of them, so a stop
//! is seen within that time.

use rustls::{ClientConfig, ClientConnection, RootCertStore, StreamOwned, pki_types::ServerName};
use std::{
    fmt,
    io::{self, Read, Write},
    net::{SocketAddr, TcpStream},
    sync::Arc,
    time::{Duration, Instant},
};

/// The longest a socket call blocks. A stop is seen within this time.
pub(crate) const IO_TIMEOUT: Duration = Duration::from_millis(100);
/// The longest a connection may take to be made, when the caller gives no shorter time.
pub(crate) const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_HEAD_BYTES: usize = 16 * 1024;
const MAX_HEADERS: usize = 64;
const READ_CHUNK: usize = 8 * 1024;
/// The generic user agent of every request: no product, host or user name leaves the machine.
const USER_AGENT: &str = "speed-test/1.0";

/// Tells whether the caller stopped: a stop request, the time limit or a lost control channel.
pub(crate) type Abort<'a> = &'a (dyn Fn() -> bool + Sync);

/// Why a request or a read did not finish.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Error {
    /// The caller asked the connection to stop.
    Aborted,
    /// The connection could not be made, or ended or broke.
    Lost(String),
    /// The peer sent something this client does not accept.
    Protocol(String),
}

impl fmt::Display for Error {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Aborted => formatter.write_str("the run was stopped"),
            Self::Lost(reason) | Self::Protocol(reason) => formatter.write_str(reason),
        }
    }
}

pub(crate) type Result<T> = std::result::Result<T, Error>;

/// The body of a request: nothing, or `len` bytes that repeat `block`.
#[derive(Clone, Copy, Debug)]
pub(crate) enum Payload<'a> {
    Empty,
    Repeat { block: &'a [u8], len: u64 },
}

/// The status and headers of a response. Header names are compared without regard to case.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Head {
    pub status: u16,
    headers: Vec<(String, String)>,
}

impl Head {
    /// The value of the first header called `name`.
    pub(crate) fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(key, _)| key.eq_ignore_ascii_case(name))
            .map(|(_, value)| value.as_str())
    }
}

/// Where the body of the current response stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Body {
    /// No response is being read.
    Idle,
    /// This many bytes are still to come.
    Length(u64),
    /// Chunked encoding; `0` means the next chunk size line is due, otherwise this many data bytes are left.
    Chunked(u64),
    /// The body ends when the connection closes.
    UntilClose,
    /// The body was read to its end.
    Done,
}

/// A TCP connection, plain or wrapped in TLS.
enum Stream {
    Plain(TcpStream),
    Tls(Box<StreamOwned<ClientConnection, TcpStream>>),
}

impl Read for Stream {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        match self {
            Self::Plain(stream) => stream.read(buffer),
            Self::Tls(stream) => stream.read(buffer),
        }
    }
}

impl Write for Stream {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        match self {
            Self::Plain(stream) => stream.write(buffer),
            Self::Tls(stream) => stream.write(buffer),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match self {
            Self::Plain(stream) => stream.flush(),
            Self::Tls(stream) => stream.flush(),
        }
    }
}

/// One keep-alive connection to an endpoint.
pub(crate) struct Connection {
    stream: Stream,
    host: String,
    buffer: Vec<u8>,
    pos: usize,
    body: Body,
    keep_alive: bool,
}

fn is_retry(error: &io::Error) -> bool {
    matches!(
        error.kind(),
        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut | io::ErrorKind::Interrupted
    )
}

fn lost(error: io::Error) -> Error {
    Error::Lost(error.to_string())
}

/// A TLS configuration that trusts exactly `roots`.
pub(crate) fn tls_config(
    roots: RootCertStore,
) -> std::result::Result<Arc<ClientConfig>, rustls::Error> {
    let config =
        ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()?
            .with_root_certificates(roots)
            .with_no_client_auth();
    Ok(Arc::new(config))
}

impl Connection {
    /// Connects to `addr`, which the caller has checked. `host` names the server for TLS, and `host_header` is the
    /// `Host` header, which carries the port when it is not the default one. Without `tls` the connection is plain HTTP.
    pub(crate) fn open(
        addr: SocketAddr,
        host: &str,
        host_header: &str,
        tls: Option<Arc<ClientConfig>>,
        timeout: Duration,
        abort: Abort<'_>,
    ) -> Result<Self> {
        let tcp = TcpStream::connect_timeout(&addr, timeout).map_err(lost)?;
        tcp.set_nodelay(true).map_err(lost)?;
        tcp.set_read_timeout(Some(IO_TIMEOUT)).map_err(lost)?;
        tcp.set_write_timeout(Some(IO_TIMEOUT)).map_err(lost)?;
        let stream = match tls {
            None => Stream::Plain(tcp),
            Some(config) => Stream::Tls(Box::new(handshake(config, host, tcp, timeout, abort)?)),
        };
        Ok(Self {
            stream,
            host: host_header.to_owned(),
            buffer: Vec::new(),
            pos: 0,
            body: Body::Idle,
            keep_alive: true,
        })
    }

    /// Whether the connection can carry another request: the last response was read to its end and the peer
    /// did not ask to close.
    pub(crate) fn reusable(&self) -> bool {
        self.keep_alive && matches!(self.body, Body::Idle | Body::Done)
    }

    /// Sends one request and reads the head of its response. The body is read with [`Connection::read_body`].
    pub(crate) fn request(
        &mut self,
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        payload: Payload<'_>,
        abort: Abort<'_>,
    ) -> Result<Head> {
        if !matches!(self.body, Body::Idle | Body::Done) {
            return Err(Error::Protocol(
                "the previous response was not read to its end".into(),
            ));
        }
        let mut head = format!(
            "{method} {path} HTTP/1.1\r\nHost: {}\r\nUser-Agent: {USER_AGENT}\r\nAccept: */*\r\nConnection: keep-alive\r\n",
            self.host
        );
        for (name, value) in headers {
            if value.bytes().any(|byte| byte == b'\r' || byte == b'\n') {
                return Err(Error::Protocol(format!(
                    "the header {name} has a line break"
                )));
            }
            head.push_str(&format!("{name}: {value}\r\n"));
        }
        if let Payload::Repeat { len, .. } = payload {
            head.push_str(&format!("Content-Length: {len}\r\n"));
        }
        head.push_str("\r\n");
        self.body = Body::Idle;
        self.keep_alive = false;
        self.write_all(head.as_bytes(), abort)?;
        if let Payload::Repeat { block, len } = payload {
            if block.is_empty() && len > 0 {
                return Err(Error::Protocol("the request block is empty".into()));
            }
            let mut sent = 0_u64;
            while sent < len {
                let take =
                    usize::try_from((len - sent).min(block.len() as u64)).unwrap_or(block.len());
                self.write_all(&block[..take], abort)?;
                sent += take as u64;
            }
        }
        self.flush(abort)?;
        self.read_head(method == "HEAD", abort)
    }

    /// Reads the next part of the body into `out`. Returns `0` once the body is complete.
    pub(crate) fn read_body(&mut self, out: &mut [u8], abort: Abort<'_>) -> Result<usize> {
        if out.is_empty() {
            return Ok(0);
        }
        loop {
            match self.body {
                Body::Idle | Body::Done => return Ok(0),
                Body::UntilClose => {
                    let read = self.read_some(out, abort)?;
                    if read == 0 {
                        self.body = Body::Done;
                        self.keep_alive = false;
                    }
                    return Ok(read);
                }
                Body::Length(0) => {
                    self.body = Body::Done;
                    return Ok(0);
                }
                Body::Length(left) => {
                    let want = usize::try_from(left).map_or(out.len(), |left| left.min(out.len()));
                    let read = self.read_some(&mut out[..want], abort)?;
                    if read == 0 {
                        return Err(Error::Lost(
                            "the connection ended before the body was complete".into(),
                        ));
                    }
                    let left = left - read as u64;
                    self.body = if left == 0 {
                        Body::Done
                    } else {
                        Body::Length(left)
                    };
                    return Ok(read);
                }
                Body::Chunked(0) => {
                    let line = self.read_line(abort)?;
                    let digits = line.split(';').next().unwrap_or_default().trim();
                    let size = u64::from_str_radix(digits, 16)
                        .map_err(|_| Error::Protocol("a chunk size is not a number".into()))?;
                    if size == 0 {
                        // The trailers end with an empty line.
                        while !self.read_line(abort)?.is_empty() {}
                        self.body = Body::Done;
                        return Ok(0);
                    }
                    self.body = Body::Chunked(size);
                }
                Body::Chunked(left) => {
                    let want = usize::try_from(left).map_or(out.len(), |left| left.min(out.len()));
                    let read = self.read_some(&mut out[..want], abort)?;
                    if read == 0 {
                        return Err(Error::Lost(
                            "the connection ended in the middle of a chunk".into(),
                        ));
                    }
                    let left = left - read as u64;
                    if left == 0 {
                        // The line break after the chunk data.
                        if !self.read_line(abort)?.is_empty() {
                            return Err(Error::Protocol(
                                "a chunk does not end with a line break".into(),
                            ));
                        }
                        self.body = Body::Chunked(0);
                    } else {
                        self.body = Body::Chunked(left);
                    }
                    return Ok(read);
                }
            }
        }
    }

    /// Reads and drops the rest of the body, up to `limit` bytes.
    pub(crate) fn drain(&mut self, limit: usize, abort: Abort<'_>) -> Result<usize> {
        let mut scratch = [0_u8; READ_CHUNK];
        let mut total = 0;
        loop {
            let read = self.read_body(&mut scratch, abort)?;
            if read == 0 {
                return Ok(total);
            }
            total += read;
            if total > limit {
                return Err(Error::Protocol(
                    "the response body is larger than expected".into(),
                ));
            }
        }
    }

    fn read_head(&mut self, no_body: bool, abort: Abort<'_>) -> Result<Head> {
        let mut lines = Vec::new();
        loop {
            let line = self.read_line(abort)?;
            if line.is_empty() {
                break;
            }
            if lines.len() > MAX_HEADERS {
                return Err(Error::Protocol("the response has too many headers".into()));
            }
            lines.push(line);
        }
        let status_line = lines.first().cloned().unwrap_or_default();
        let mut parts = status_line.splitn(3, ' ');
        let version = parts.next().unwrap_or_default();
        if !version.starts_with("HTTP/1.") {
            return Err(Error::Protocol("the response is not HTTP/1.x".into()));
        }
        let status = parts
            .next()
            .and_then(|code| code.parse::<u16>().ok())
            .filter(|code| (100..1000).contains(code))
            .ok_or_else(|| Error::Protocol("the status line has no status code".into()))?;
        let headers: Vec<(String, String)> = lines[1..]
            .iter()
            .filter_map(|line| line.split_once(':'))
            .map(|(name, value)| (name.trim().to_owned(), value.trim().to_owned()))
            .collect();
        let head = Head { status, headers };
        let chunked = head
            .header("Transfer-Encoding")
            .is_some_and(|value| value.to_ascii_lowercase().contains("chunked"));
        let length = match head.header("Content-Length") {
            Some(value) => Some(
                value
                    .parse::<u64>()
                    .map_err(|_| Error::Protocol("the Content-Length is not a number".into()))?,
            ),
            None => None,
        };
        let closes = head
            .header("Connection")
            .is_some_and(|value| value.to_ascii_lowercase().contains("close"))
            || version == "HTTP/1.0";
        let empty = no_body || (100..200).contains(&status) || status == 204 || status == 304;
        self.body = if empty {
            Body::Done
        } else if chunked {
            Body::Chunked(0)
        } else if let Some(length) = length {
            Body::Length(length)
        } else {
            Body::UntilClose
        };
        self.keep_alive = !closes && !matches!(self.body, Body::UntilClose);
        Ok(head)
    }

    /// The next line without its line break. Its length is limited to the head limit.
    fn read_line(&mut self, abort: Abort<'_>) -> Result<String> {
        loop {
            if let Some(offset) = self.buffer[self.pos..]
                .iter()
                .position(|byte| *byte == b'\n')
            {
                let end = self.pos + offset;
                let line = String::from_utf8_lossy(&self.buffer[self.pos..end])
                    .trim_end_matches('\r')
                    .to_owned();
                self.pos = end + 1;
                return Ok(line);
            }
            if self.buffer.len() - self.pos > MAX_HEAD_BYTES {
                return Err(Error::Protocol("a line of the response is too long".into()));
            }
            if self.fill(abort)? == 0 {
                return Err(Error::Lost(
                    "the connection ended while reading the response head".into(),
                ));
            }
        }
    }

    /// Appends what the socket has to the read-ahead buffer. Bytes that were already consumed are dropped first.
    fn fill(&mut self, abort: Abort<'_>) -> Result<usize> {
        if self.pos > 0 {
            self.buffer.drain(..self.pos);
            self.pos = 0;
        }
        let mut chunk = [0_u8; READ_CHUNK];
        let read = self.read_raw(&mut chunk, abort)?;
        self.buffer.extend_from_slice(&chunk[..read]);
        Ok(read)
    }

    /// Reads body bytes, first from the read-ahead buffer and then from the socket.
    fn read_some(&mut self, out: &mut [u8], abort: Abort<'_>) -> Result<usize> {
        if self.pos < self.buffer.len() {
            let read = (self.buffer.len() - self.pos).min(out.len());
            out[..read].copy_from_slice(&self.buffer[self.pos..self.pos + read]);
            self.pos += read;
            if self.pos == self.buffer.len() {
                self.buffer.clear();
                self.pos = 0;
            }
            return Ok(read);
        }
        self.read_raw(out, abort)
    }

    /// One read from the socket. A timeout checks the abort and tries again; zero means the peer closed.
    fn read_raw(&mut self, out: &mut [u8], abort: Abort<'_>) -> Result<usize> {
        loop {
            match self.stream.read(out) {
                Ok(read) => return Ok(read),
                Err(error) if is_retry(&error) => {
                    if abort() {
                        return Err(Error::Aborted);
                    }
                }
                Err(error) => return Err(lost(error)),
            }
        }
    }

    fn write_all(&mut self, mut data: &[u8], abort: Abort<'_>) -> Result<()> {
        while !data.is_empty() {
            // A slow line takes a little of the data at every call, so a stop is looked for before each of them.
            if abort() {
                return Err(Error::Aborted);
            }
            match self.stream.write(data) {
                Ok(0) => return Err(Error::Lost("the connection stopped accepting data".into())),
                Ok(written) => data = &data[written..],
                Err(error) if is_retry(&error) => {
                    if abort() {
                        return Err(Error::Aborted);
                    }
                }
                Err(error) => return Err(lost(error)),
            }
        }
        Ok(())
    }

    fn flush(&mut self, abort: Abort<'_>) -> Result<()> {
        loop {
            match self.stream.flush() {
                Ok(()) => return Ok(()),
                Err(error) if is_retry(&error) => {
                    if abort() {
                        return Err(Error::Aborted);
                    }
                }
                Err(error) => return Err(lost(error)),
            }
        }
    }
}

/// Runs the TLS handshake over `tcp`. A handshake that stays silent gives up after the connect timeout.
fn handshake(
    config: Arc<ClientConfig>,
    host: &str,
    tcp: TcpStream,
    timeout: Duration,
    abort: Abort<'_>,
) -> Result<StreamOwned<ClientConnection, TcpStream>> {
    let name = ServerName::try_from(host.to_owned())
        .map_err(|_| Error::Protocol("the host name is not valid for TLS".into()))?;
    let session = ClientConnection::new(config, name)
        .map_err(|error| Error::Protocol(format!("TLS failed: {error}")))?;
    let mut tls = StreamOwned::new(session, tcp);
    let deadline = Instant::now() + timeout;
    while tls.conn.is_handshaking() {
        match tls.conn.complete_io(&mut tls.sock) {
            Ok(_) => {}
            Err(error) if is_retry(&error) => {
                if abort() {
                    return Err(Error::Aborted);
                }
                if Instant::now() >= deadline {
                    return Err(Error::Lost("the TLS handshake timed out".into()));
                }
            }
            Err(error) => return Err(Error::Protocol(format!("TLS failed: {error}"))),
        }
    }
    Ok(tls)
}
