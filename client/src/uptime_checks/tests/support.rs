use rcgen::{
    BasicConstraints, Certificate, CertificateParams, DnType, IsCa, KeyPair, KeyUsagePurpose,
    SanType, date_time_ymd,
};
use std::{
    io::{Read, Write},
    net::{IpAddr, Ipv4Addr, SocketAddr, TcpListener, TcpStream},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::Duration,
};
use ureq::rustls::{
    RootCertStore, ServerConfig, ServerConnection, Stream,
    crypto::ring,
    pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer},
};

pub(super) struct Authority {
    cert: Certificate,
    key: KeyPair,
}

pub(super) struct Identity {
    pub chain: Vec<CertificateDer<'static>>,
    pub key: PrivateKeyDer<'static>,
}

pub(super) fn authority() -> Authority {
    let key = KeyPair::generate().unwrap();
    let mut params = CertificateParams::new(Vec::<String>::new()).unwrap();
    params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    params.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
    params
        .distinguished_name
        .push(DnType::CommonName, "nodestats test authority");
    let cert = params.self_signed(&key).unwrap();
    Authority { cert, key }
}

impl Authority {
    pub(super) fn roots(&self) -> RootCertStore {
        let mut roots = RootCertStore::empty();
        roots.add(self.cert.der().clone()).unwrap();
        roots
    }

    pub(super) fn issue(
        &self,
        not_before: (i32, u8, u8),
        not_after: (i32, u8, u8),
        address: IpAddr,
    ) -> Identity {
        let key = KeyPair::generate().unwrap();
        let mut params = leaf_params(not_before, not_after, address);
        params.is_ca = IsCa::NoCa;
        let cert = params.signed_by(&key, &self.cert, &self.key).unwrap();
        Identity {
            chain: vec![cert.der().clone()],
            key: PrivatePkcs8KeyDer::from(key.serialize_der()).into(),
        }
    }
}

fn leaf_params(
    not_before: (i32, u8, u8),
    not_after: (i32, u8, u8),
    address: IpAddr,
) -> CertificateParams {
    let mut params = CertificateParams::new(Vec::<String>::new()).unwrap();
    params.subject_alt_names = vec![SanType::IpAddress(address)];
    params.not_before = date_time_ymd(not_before.0, not_before.1, not_before.2);
    params.not_after = date_time_ymd(not_after.0, not_after.1, not_after.2);
    params
        .distinguished_name
        .push(DnType::CommonName, "nodestats test host");
    params
}

pub(super) fn self_signed(
    not_before: (i32, u8, u8),
    not_after: (i32, u8, u8),
    address: IpAddr,
) -> Identity {
    let key = KeyPair::generate().unwrap();
    let cert = leaf_params(not_before, not_after, address)
        .self_signed(&key)
        .unwrap();
    Identity {
        chain: vec![cert.der().clone()],
        key: PrivatePkcs8KeyDer::from(key.serialize_der()).into(),
    }
}

pub(super) fn trusted_ca_as_server(
    not_before: (i32, u8, u8),
    not_after: (i32, u8, u8),
    address: IpAddr,
) -> (Identity, RootCertStore) {
    let key = KeyPair::generate().unwrap();
    let mut params = leaf_params(not_before, not_after, address);
    params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    let cert = params.self_signed(&key).unwrap();
    let mut roots = RootCertStore::empty();
    roots.add(cert.der().clone()).unwrap();
    let identity = Identity {
        chain: vec![cert.der().clone()],
        key: PrivatePkcs8KeyDer::from(key.serialize_der()).into(),
    };
    (identity, roots)
}

pub(super) const LOOPBACK: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);

pub(super) struct Reply {
    pub status: u16,
    pub location: Option<String>,
    pub delay: Duration,
}

impl Reply {
    pub(super) fn status(status: u16) -> Self {
        Self {
            status,
            location: None,
            delay: Duration::ZERO,
        }
    }

    pub(super) fn redirect(location: impl Into<String>) -> Self {
        Self {
            status: 302,
            location: Some(location.into()),
            delay: Duration::ZERO,
        }
    }

    pub(super) fn slow(delay: Duration) -> Self {
        Self {
            status: 200,
            location: None,
            delay,
        }
    }
}

pub(super) type Handler = Arc<dyn Fn(&str) -> Reply + Send + Sync>;

pub(super) struct Server {
    pub address: SocketAddr,
    stop: Arc<AtomicBool>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

fn read_request<R: Read>(stream: &mut R) -> Option<String> {
    let mut seen = Vec::new();
    let mut chunk = [0u8; 512];
    while !seen.windows(4).any(|window| window == b"\r\n\r\n") {
        let count = stream.read(&mut chunk).ok().filter(|count| *count > 0)?;
        seen.extend_from_slice(&chunk[..count]);
        if seen.len() > 16 * 1024 {
            return None;
        }
    }
    let text = String::from_utf8_lossy(&seen).into_owned();
    text.lines()
        .next()?
        .split_whitespace()
        .nth(1)
        .map(str::to_owned)
}

fn write_reply<W: Write>(stream: &mut W, reply: &Reply) {
    thread::sleep(reply.delay);
    let mut head = format!(
        "HTTP/1.1 {} Reply\r\nContent-Length: 0\r\nConnection: close\r\n",
        reply.status
    );
    if let Some(location) = &reply.location {
        head.push_str(&format!("Location: {location}\r\n"));
    }
    head.push_str("\r\n");
    drop(stream.write_all(head.as_bytes()));
    drop(stream.flush());
}

fn serve_plain(mut stream: TcpStream, handler: &Handler) {
    if let Some(path) = read_request(&mut stream) {
        write_reply(&mut stream, &handler(&path));
    }
}

fn serve_tls(mut tcp: TcpStream, config: &Arc<ServerConfig>, handler: &Handler) {
    let Ok(mut connection) = ServerConnection::new(Arc::clone(config)) else {
        return;
    };
    let mut stream = Stream::new(&mut connection, &mut tcp);
    if let Some(path) = read_request(&mut stream) {
        write_reply(&mut stream, &handler(&path));
        stream.conn.send_close_notify();
        drop(stream.flush());
    }
}

pub(super) fn serve(identity: Option<Identity>, handler: Handler) -> Server {
    let listener = TcpListener::bind((LOOPBACK, 0)).unwrap();
    listener.set_nonblocking(true).unwrap();
    let address = listener.local_addr().unwrap();
    let stop = Arc::new(AtomicBool::new(false));
    let config = identity.map(|identity| {
        let provider = Arc::new(ring::default_provider());
        Arc::new(
            ServerConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_no_client_auth()
                .with_single_cert(identity.chain, identity.key)
                .unwrap(),
        )
    });
    let flag = Arc::clone(&stop);
    thread::spawn(move || {
        while !flag.load(Ordering::Relaxed) {
            match listener.accept() {
                Ok((stream, _)) => {
                    drop(stream.set_nonblocking(false));
                    drop(stream.set_read_timeout(Some(Duration::from_secs(3))));
                    let handler = Arc::clone(&handler);
                    let config = config.clone();
                    thread::spawn(move || match config {
                        Some(config) => serve_tls(stream, &config, &handler),
                        None => serve_plain(stream, &handler),
                    });
                }
                Err(_) => thread::sleep(Duration::from_millis(5)),
            }
        }
    });
    Server { address, stop }
}

pub(super) fn closed_port() -> u16 {
    TcpListener::bind((LOOPBACK, 0))
        .unwrap()
        .local_addr()
        .unwrap()
        .port()
}
