//! One probe of one check: an HTTP request or a TCP connection, with every wait bounded.

use super::{
    guard::{Guard, REFUSAL_TEXT},
    state::{Outcome, TlsInfo},
    tls::{Observation, Recorder},
};
use crate::{
    network_config::{CheckKind, Target, UptimeCheck},
    section_wire::bounded_text,
};
use std::{error::Error as StdError, net::TcpStream, sync::Arc, time::Instant};
use ureq::{
    AgentBuilder, ErrorKind, Transport,
    rustls::{
        ClientConfig, RootCertStore,
        client::WebPkiServerVerifier,
        crypto::{CryptoProvider, ring},
    },
};
use url::Url;

/// The most redirects one request follows.
pub(crate) const MAX_REDIRECTS: u32 = 3;
const MAX_DETAIL_CHARS: usize = 120;
const USER_AGENT: &str = concat!("nodestats-uptime/", env!("CARGO_PKG_VERSION"));

/// Runs probes. It holds the certificate trust, which is built once.
pub(crate) struct Prober {
    verifier: Arc<WebPkiServerVerifier>,
    provider: Arc<CryptoProvider>,
}

fn netloc(host: &str, port: u16) -> String {
    if host.contains(':') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

fn detail(error: &dyn StdError) -> String {
    bounded_text(&error.to_string(), MAX_DETAIL_CHARS)
}

fn transport_text(transport: &Transport) -> String {
    let (label, with_detail) = match transport.kind() {
        ErrorKind::Dns => ("DNS lookup failed", true),
        ErrorKind::ConnectionFailed => ("connection failed", true),
        ErrorKind::Io => ("I/O error", true),
        ErrorKind::TooManyRedirects => ("too many redirects", false),
        ErrorKind::BadStatus | ErrorKind::BadHeader => ("invalid HTTP response", false),
        ErrorKind::InvalidUrl | ErrorKind::UnknownScheme => {
            ("redirect to an invalid address", false)
        }
        _ => ("request failed", false),
    };
    match transport.source().filter(|_| with_detail) {
        Some(source) => format!("{label}: {}", detail(source)),
        None => label.to_owned(),
    }
}

fn status_matches(expected: Option<u16>, status: u16) -> bool {
    expected.map_or((200..400).contains(&status), |wanted| wanted == status)
}

impl Prober {
    /// A prober that trusts the public web PKI roots.
    pub(crate) fn system() -> Option<Self> {
        Self::with_roots(RootCertStore {
            roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
        })
    }

    /// A prober that trusts exactly `roots`.
    pub(crate) fn with_roots(roots: RootCertStore) -> Option<Self> {
        let provider = Arc::new(ring::default_provider());
        let verifier =
            WebPkiServerVerifier::builder_with_provider(Arc::new(roots), Arc::clone(&provider))
                .build()
                .ok()?;
        Some(Self { verifier, provider })
    }

    /// Probes `check` once and reports what happened.
    pub(crate) fn probe(&self, check: &UptimeCheck) -> Outcome {
        match (&check.kind, &check.target) {
            (CheckKind::Http, Target::Url(url)) => self.http(check, url),
            (CheckKind::Tcp, Target::Socket { host, port }) => tcp(check, host, *port),
            _ => Outcome::failed("the check kind does not match its target"),
        }
    }

    fn tls_config(&self, recorder: Recorder) -> Option<Arc<ClientConfig>> {
        let config = ClientConfig::builder_with_provider(Arc::clone(&self.provider))
            .with_safe_default_protocol_versions()
            .ok()?
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(recorder))
            .with_no_client_auth();
        Some(Arc::new(config))
    }

    fn http(&self, check: &UptimeCheck, url: &Url) -> Outcome {
        let host = check.target.host();
        let guard = Guard::new(&netloc(host, check.target.port()), check.allow_private);
        let observation = Arc::new(Observation::default());
        let recorder = Recorder::new(Arc::clone(&self.verifier), host, Arc::clone(&observation));
        let Some(config) = self.tls_config(recorder) else {
            return Outcome::failed("TLS could not be configured");
        };
        let agent = AgentBuilder::new()
            .tls_config(config)
            .resolver(guard.resolver())
            .redirects(MAX_REDIRECTS)
            .timeout(check.timeout)
            .timeout_connect(check.timeout)
            .max_idle_connections(0)
            .user_agent(USER_AGENT)
            .build();
        let started = Instant::now();
        let result = agent.get(url.as_str()).call();
        let elapsed = started.elapsed();
        let tls = (url.scheme() == "https" && observation.saw_certificate()).then(|| TlsInfo {
            error: observation.rejection(),
            not_after: observation.not_after(),
        });
        let status = match &result {
            Ok(response) => Some(response.status()),
            Err(ureq::Error::Status(code, _)) => Some(*code),
            Err(ureq::Error::Transport(_)) => None,
        };
        let error = match (&result, status) {
            (_, Some(code)) if status_matches(check.expect_status, code) => None,
            (_, Some(code)) => Some(format!("unexpected HTTP status {code}")),
            (Err(ureq::Error::Transport(transport)), None) => Some(
                observation
                    .rejection()
                    .map(|reason| format!("TLS validation failed: {reason}"))
                    .or_else(|| guard.refused().then(|| REFUSAL_TEXT.to_owned()))
                    .unwrap_or_else(|| transport_text(transport)),
            ),
            _ => Some("request failed".to_owned()),
        };
        Outcome {
            ok: error.is_none(),
            latency: status.map(|_| elapsed),
            http_status: status,
            error,
            tls,
        }
    }
}

fn tcp(check: &UptimeCheck, host: &str, port: u16) -> Outcome {
    let location = netloc(host, port);
    let guard = Guard::new(&location, true);
    let started = Instant::now();
    let addresses = match guard.resolve_target(&location) {
        Ok(addresses) if !addresses.is_empty() => addresses,
        Ok(_) => return Outcome::failed("DNS lookup returned no address"),
        Err(error) => return Outcome::failed(format!("DNS lookup failed: {}", detail(&error))),
    };
    let deadline = started + check.timeout;
    let mut failure = "connection timed out".to_owned();
    for address in addresses {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            break;
        }
        match TcpStream::connect_timeout(&address, remaining) {
            Ok(stream) => {
                drop(stream);
                return Outcome {
                    ok: true,
                    latency: Some(started.elapsed()),
                    http_status: None,
                    error: None,
                    tls: None,
                };
            }
            Err(error) => failure = format!("connection failed: {}", detail(&error)),
        }
    }
    Outcome::failed(failure)
}
