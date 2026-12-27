//! A local LibreSpeed-like server for the tests of the network speed test. It serves a list of servers and answers the
//! paths of a list entry: `GET /empty.php` for the ping, `GET /garbage.php` for the download and `POST /empty.php` for
//! the upload. It can misbehave on purpose: a status, a slow ping, a ping that fails after a number of pings, a cut
//! download, a download that never ends or a finite object, and a list of any text.

use std::{
    io::{self, BufRead, BufReader, Read, Write},
    net::TcpListener,
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    thread,
    time::{Duration, Instant},
};

/// The path of the public list on the local server.
pub(super) const LIST_PATH: &str = "/backend-servers/servers.php";
const WRITE_BLOCK: usize = 64 * 1024;
/// The length a download announces when it never ends.
const NEVER_ENDING: u64 = 1_000_000_000_000;

/// How the server misbehaves. The default answers every request correctly and serves no list.
#[derive(Clone, Default)]
pub(super) struct Behaviour {
    /// Answer downloads with `Transfer-Encoding: chunked` instead of `Content-Length`.
    pub chunked: bool,
    /// Every request answers this status. A 429 carries a Retry-After of an hour.
    pub all_status: Option<u16>,
    /// Every download answers this status instead of the body.
    pub down_status: Option<u16>,
    /// Every ping answers this status instead of its normal answer.
    pub ping_status: Option<u16>,
    /// Pings from this index on answer the status, so a server can pass the probe and fail the ping phase.
    pub ping_fail_after: Option<(usize, u16)>,
    /// Every ping waits this long before it is answered.
    pub ping_delay: Duration,
    /// Cut the connection after this many body bytes of a download.
    pub cut_after: Option<usize>,
    /// Pause after every block written, to make the server slow.
    pub pause: Duration,
    /// Send a download at this many bytes per second, by the clock, until the client stops it.
    pub steady: Option<u64>,
    /// Downloads never end: the client has to stop them.
    pub endless: bool,
    /// The length of a download object that is not endless. Without it the object is never-ending.
    pub object_bytes: Option<u64>,
    /// The body of the list, served at [`LIST_PATH`]. Without it the list answers 404.
    pub list: Option<String>,
}

/// What the server saw: the requests, the pings and the path of every request.
#[derive(Default)]
pub(super) struct Record {
    requests: AtomicUsize,
    pings: AtomicUsize,
    paths: Mutex<Vec<String>>,
}

/// A running test server.
pub(super) struct Server {
    pub port: u16,
    record: Arc<Record>,
}

impl Server {
    /// The origin of the server, which is what a list entry or the list address starts from.
    pub(super) fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    /// The address of the list on this server.
    pub(super) fn list_url(&self) -> String {
        format!("{}{LIST_PATH}", self.url())
    }

    /// Every request as `METHOD path`, in the order it arrived.
    pub(super) fn paths(&self) -> Vec<String> {
        self.record
            .paths
            .lock()
            .map(|paths| paths.clone())
            .unwrap_or_default()
    }

    /// The number of download requests so far.
    pub(super) fn downloads(&self) -> usize {
        self.paths()
            .iter()
            .filter(|path| path.starts_with("GET /garbage.php"))
            .count()
    }
}

/// Starts a plain HTTP server on a free local port.
pub(super) fn start(behaviour: Behaviour) -> Server {
    serve(behaviour, None)
}

/// Starts a TLS server with `config` on a free local port.
pub(super) fn start_tls(behaviour: Behaviour, config: Arc<rustls::ServerConfig>) -> Server {
    serve(behaviour, Some(config))
}

fn serve(behaviour: Behaviour, tls: Option<Arc<rustls::ServerConfig>>) -> Server {
    let listener = TcpListener::bind("127.0.0.1:0").expect("a free local port");
    let port = listener.local_addr().expect("the local address").port();
    let record = Arc::new(Record::default());
    let shared = Arc::clone(&record);
    thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let behaviour = behaviour.clone();
            let record = Arc::clone(&shared);
            let tls = tls.clone();
            thread::spawn(move || match tls {
                None => handle(stream, &behaviour, &record),
                Some(config) => {
                    if let Ok(session) = rustls::ServerConnection::new(config) {
                        handle(
                            rustls::StreamOwned::new(session, stream),
                            &behaviour,
                            &record,
                        );
                    }
                }
            });
        }
    });
    Server { port, record }
}

/// One request line and its headers.
struct Request {
    method: String,
    path: String,
    length: usize,
}

fn read_request<T: Read>(reader: &mut BufReader<T>) -> Option<Request> {
    let mut line = String::new();
    if reader.read_line(&mut line).ok()? == 0 {
        return None;
    }
    let mut parts = line.split_whitespace();
    let method = parts.next()?.to_owned();
    let path = parts.next()?.to_owned();
    let mut length = 0;
    loop {
        let mut header = String::new();
        reader.read_line(&mut header).ok()?;
        let header = header.trim_end();
        if header.is_empty() {
            break;
        }
        if let Some((name, value)) = header.split_once(':')
            && name.eq_ignore_ascii_case("content-length")
        {
            length = value.trim().parse().unwrap_or(0);
        }
    }
    Some(Request {
        method,
        path,
        length,
    })
}

fn handle<T: Read + Write>(stream: T, behaviour: &Behaviour, record: &Record) {
    let mut reader = BufReader::new(stream);
    while let Some(request) = read_request(&mut reader) {
        record.requests.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut paths) = record.paths.lock() {
            paths.push(format!("{} {}", request.method, request.path));
        }
        if answer(&mut reader, behaviour, record, &request).is_err() {
            return;
        }
    }
}

fn answer<T: Read + Write>(
    reader: &mut BufReader<T>,
    behaviour: &Behaviour,
    record: &Record,
    request: &Request,
) -> io::Result<()> {
    if let Some(status) = behaviour.all_status {
        drain(reader, request.length)?;
        let extra = if status == 429 {
            "Retry-After: 3600\r\n"
        } else {
            ""
        };
        return respond(reader, status, extra, b"");
    }
    let route = request.path.split('?').next().unwrap_or_default();
    match (request.method.as_str(), route) {
        ("GET", LIST_PATH) => match &behaviour.list {
            Some(body) => respond(
                reader,
                200,
                "Content-Type: application/json\r\n",
                body.as_bytes(),
            ),
            None => respond(reader, 404, "", b""),
        },
        ("GET", "/empty.php" | "/api/v1/gm/small") => ping(reader, behaviour, record),
        ("GET", "/garbage.php" | "/api/v1/gm/large") => download(reader, behaviour),
        ("POST", "/empty.php" | "/api/v1/gm/slurp") => {
            drain(reader, request.length)?;
            respond(reader, 200, "", b"")
        }
        _ => respond(reader, 404, "", b""),
    }
}

fn respond<T: Read + Write>(
    reader: &mut BufReader<T>,
    status: u16,
    extra: &str,
    body: &[u8],
) -> io::Result<()> {
    let head = format!(
        "HTTP/1.1 {status} X\r\nContent-Length: {}\r\n{extra}\r\n",
        body.len()
    );
    let stream = reader.get_mut();
    stream.write_all(head.as_bytes())?;
    stream.write_all(body)?;
    stream.flush()
}

fn ping<T: Read + Write>(
    reader: &mut BufReader<T>,
    behaviour: &Behaviour,
    record: &Record,
) -> io::Result<()> {
    let index = record.pings.fetch_add(1, Ordering::SeqCst);
    if !behaviour.ping_delay.is_zero() {
        thread::sleep(behaviour.ping_delay);
    }
    if let Some(status) = behaviour.ping_status {
        return respond(reader, status, "", b"");
    }
    if let Some((after, status)) = behaviour.ping_fail_after
        && index >= after
    {
        return respond(reader, status, "", b"");
    }
    respond(reader, 200, "", b"x")
}

/// Sends a body that never ends at `rate` bytes per second. What is due comes from the clock, so a late wake-up is made
/// up for and the speed stays even.
fn steady_download<T: Read + Write>(reader: &mut BufReader<T>, rate: u64) -> io::Result<()> {
    let stream = reader.get_mut();
    stream.write_all(
        format!("HTTP/1.1 200 X\r\nContent-Length: {NEVER_ENDING}\r\n\r\n").as_bytes(),
    )?;
    let block = vec![7_u8; WRITE_BLOCK];
    let started = Instant::now();
    let mut sent = 0;
    loop {
        let due = (started.elapsed().as_secs_f64() * rate as f64) as u64;
        while sent < due {
            let take = (due - sent).min(block.len() as u64) as usize;
            stream.write_all(&block[..take])?;
            sent += take as u64;
        }
        thread::sleep(Duration::from_millis(2));
    }
}

fn download<T: Read + Write>(reader: &mut BufReader<T>, behaviour: &Behaviour) -> io::Result<()> {
    if let Some(rate) = behaviour.steady {
        return steady_download(reader, rate);
    }
    if let Some(status) = behaviour.down_status {
        return respond(reader, status, "", b"");
    }
    let total = (!behaviour.endless).then(|| behaviour.object_bytes.unwrap_or(NEVER_ENDING));
    let announced = total.unwrap_or(NEVER_ENDING);
    let stream = reader.get_mut();
    if behaviour.chunked {
        stream.write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n")?;
    } else {
        stream.write_all(
            format!("HTTP/1.1 200 OK\r\nContent-Length: {announced}\r\n\r\n").as_bytes(),
        )?;
    }
    let block = vec![0x5A_u8; WRITE_BLOCK];
    let mut sent: u64 = 0;
    loop {
        if total.is_some_and(|total| sent >= total) {
            break;
        }
        if behaviour.cut_after.is_some_and(|cut| sent >= cut as u64) {
            // An error ends the connection, so the client sees the body cut in the middle.
            return Err(io::ErrorKind::BrokenPipe.into());
        }
        let take = total.map_or(WRITE_BLOCK as u64, |total| {
            (total - sent).min(WRITE_BLOCK as u64)
        }) as usize;
        if behaviour.chunked {
            stream.write_all(format!("{take:x}\r\n").as_bytes())?;
            stream.write_all(&block[..take])?;
            stream.write_all(b"\r\n")?;
        } else {
            stream.write_all(&block[..take])?;
        }
        stream.flush()?;
        sent += take as u64;
        if !behaviour.pause.is_zero() {
            thread::sleep(behaviour.pause);
        }
    }
    if behaviour.chunked {
        stream.write_all(b"0\r\n\r\n")?;
    }
    stream.flush()
}

fn drain<T: Read>(reader: &mut BufReader<T>, mut length: usize) -> io::Result<()> {
    let mut buffer = vec![0_u8; WRITE_BLOCK];
    while length > 0 {
        let read = reader.read(&mut buffer[..length.min(WRITE_BLOCK)])?;
        if read == 0 {
            return Err(io::ErrorKind::UnexpectedEof.into());
        }
        length -= read;
    }
    Ok(())
}
