//! Opens the WebSocket of the control channel.
//!
//! The agent connects outward only: `ws://` for the local development origin and `wss://` with
//! rustls and the bundled web PKI roots otherwise, the same trust the HTTP ingest path has. The node
//! credential travels in the `Authorization` header of the upgrade request and never appears in a
//! log line or an error message.

use super::{
    backoff::parse_retry_after,
    tuning::Tuning,
    wire::{CONTROL_PATH, MAX_FRAME_BYTES, SUBPROTOCOL},
};
use rustls::{ClientConfig, RootCertStore, crypto::ring};
use std::{
    fmt,
    io::ErrorKind,
    net::{TcpStream, ToSocketAddrs},
    sync::Arc,
    time::Duration,
};
use tungstenite::{
    ClientRequestBuilder, Connector, Error, HandshakeError, WebSocket, client_tls_with_config,
    http::Uri, protocol::WebSocketConfig, stream::MaybeTlsStream,
};

/// The WebSocket the session talks over.
pub(crate) type Socket = WebSocket<MaybeTlsStream<TcpStream>>;

/// A secret that never prints itself.
#[derive(Clone)]
pub(crate) struct Secret(String);

impl Secret {
    /// Wraps a secret value.
    pub(crate) fn new(value: impl Into<String>) -> Self {
        Self(value.into())
    }

    fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for Secret {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("Secret(<redacted>)")
    }
}

/// The service credentials of a Cloudflare Access application in front of the server.
#[derive(Clone, Debug)]
pub(crate) struct AccessHeaders {
    pub(crate) client_id: String,
    pub(crate) client_secret: Secret,
}

/// Why the connection target is unusable.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum TargetError {
    /// The server origin is not an HTTP or HTTPS origin with a host.
    InvalidOrigin,
    /// The credential is empty or contains characters a header cannot carry.
    InvalidCredential,
}

impl fmt::Display for TargetError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidOrigin => formatter.write_str("the server origin is not usable"),
            Self::InvalidCredential => formatter.write_str("the node credential is not usable"),
        }
    }
}

/// Where and how the agent connects.
#[derive(Clone, Debug)]
pub(crate) struct Target {
    origin: String,
    uri: Uri,
    host: String,
    port: u16,
    token: Secret,
    access: Option<AccessHeaders>,
}

impl Target {
    /// A target below `origin`, such as `https://nodestats.example` or `http://localhost:8081`.
    pub(crate) fn new(
        origin: &str,
        token: Secret,
        access: Option<AccessHeaders>,
    ) -> Result<Self, TargetError> {
        let (scheme, default_port) = match origin.split_once("://") {
            Some(("https", _)) => ("wss", 443),
            Some(("http", _)) => ("ws", 80),
            _ => return Err(TargetError::InvalidOrigin),
        };
        let rest = origin.split_once("://").map_or("", |(_, rest)| rest);
        let authority = rest.trim_end_matches('/');
        if authority.is_empty() || authority.contains(['/', '?', '#', '@', ' ']) {
            return Err(TargetError::InvalidOrigin);
        }
        let uri: Uri = format!("{scheme}://{authority}{CONTROL_PATH}")
            .parse()
            .map_err(|_| TargetError::InvalidOrigin)?;
        let host = uri.host().ok_or(TargetError::InvalidOrigin)?.to_owned();
        let port = uri.port_u16().unwrap_or(default_port);
        let usable =
            |value: &str| !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_graphic());
        if !usable(token.expose())
            || access.as_ref().is_some_and(|headers| {
                !usable(&headers.client_id) || !usable(headers.client_secret.expose())
            })
        {
            return Err(TargetError::InvalidCredential);
        }
        Ok(Self {
            origin: origin.trim_end_matches('/').to_owned(),
            uri,
            host,
            port,
            token,
            access,
        })
    }

    /// The `ws://` or `wss://` address without credentials, safe to log.
    pub(crate) fn display_url(&self) -> String {
        self.uri.to_string()
    }

    fn request(&self) -> ClientRequestBuilder {
        let mut request = ClientRequestBuilder::new(self.uri.clone())
            .with_header("Authorization", format!("Bearer {}", self.token.expose()))
            .with_sub_protocol(SUBPROTOCOL);
        if let Some(access) = &self.access {
            request = request
                .with_header("Origin", self.origin.clone())
                .with_header("CF-Access-Client-Id", access.client_id.clone())
                .with_header("CF-Access-Client-Secret", access.client_secret.expose());
        }
        request
    }
}

/// Why a connection attempt failed, as far as the retry policy cares.
#[derive(Debug)]
pub(crate) enum ConnectError {
    /// The server answered the upgrade with an HTTP status instead of `101`.
    Rejected {
        status: u16,
        retry_after: Option<Duration>,
    },
    /// The network, the TLS handshake or the WebSocket handshake failed.
    Network(String),
}

impl fmt::Display for ConnectError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Rejected { status, .. } => write!(formatter, "the server answered HTTP {status}"),
            Self::Network(reason) => formatter.write_str(reason),
        }
    }
}

/// Opens connections with a shared TLS configuration.
pub(crate) struct Transport {
    tls: Result<Arc<ClientConfig>, String>,
    tuning: Tuning,
}

impl Transport {
    /// A transport that trusts the bundled web PKI roots.
    pub(crate) fn new(tuning: Tuning) -> Self {
        let roots = RootCertStore {
            roots: webpki_roots::TLS_SERVER_ROOTS.to_vec(),
        };
        let tls = ClientConfig::builder_with_provider(Arc::new(ring::default_provider()))
            .with_safe_default_protocol_versions()
            .map(|builder| Arc::new(builder.with_root_certificates(roots).with_no_client_auth()))
            .map_err(|error| format!("TLS is unavailable: {error}"));
        Self { tls, tuning }
    }

    /// Opens the WebSocket and switches it to the session's polling read timeout.
    pub(crate) fn connect(&self, target: &Target) -> Result<Socket, ConnectError> {
        let tls = self
            .tls
            .as_ref()
            .map_err(|reason| ConnectError::Network(reason.clone()))?;
        let stream = self.open_tcp(target)?;
        let configuration = WebSocketConfig::default()
            .max_message_size(Some(MAX_FRAME_BYTES))
            .max_frame_size(Some(MAX_FRAME_BYTES))
            .read_buffer_size(16 * 1024)
            .write_buffer_size(0)
            .max_write_buffer_size(2 * MAX_FRAME_BYTES);
        let handshake = client_tls_with_config(
            target.request(),
            stream,
            Some(configuration),
            Some(Connector::Rustls(Arc::clone(tls))),
        );
        match handshake {
            Ok((socket, _response)) => {
                self.poll_mode(&socket)?;
                Ok(socket)
            }
            Err(HandshakeError::Failure(error)) => Err(classify(&error, self.tuning)),
            Err(HandshakeError::Interrupted(_)) => Err(ConnectError::Network(String::from(
                "the handshake timed out",
            ))),
        }
    }

    fn open_tcp(&self, target: &Target) -> Result<TcpStream, ConnectError> {
        let addresses = (target.host.as_str(), target.port)
            .to_socket_addrs()
            .map_err(|error| {
                ConnectError::Network(format!("the host cannot be resolved: {error}"))
            })?;
        let mut last = String::from("the host has no address");
        for address in addresses {
            match TcpStream::connect_timeout(&address, self.tuning.connect_timeout) {
                Ok(stream) => {
                    stream
                        .set_nodelay(true)
                        .and_then(|()| stream.set_read_timeout(Some(self.tuning.handshake_timeout)))
                        .and_then(|()| stream.set_write_timeout(Some(self.tuning.write_timeout)))
                        .map_err(|error| ConnectError::Network(error.to_string()))?;
                    return Ok(stream);
                }
                Err(error) => last = format!("the connection failed: {error}"),
            }
        }
        Err(ConnectError::Network(last))
    }

    fn poll_mode(&self, socket: &Socket) -> Result<(), ConnectError> {
        let timeout = Some(self.tuning.poll_interval);
        tcp_stream(socket)
            .and_then(|stream| stream.set_read_timeout(timeout))
            .map_err(|error| ConnectError::Network(error.to_string()))
    }
}

fn tcp_stream(socket: &Socket) -> std::io::Result<&TcpStream> {
    match socket.get_ref() {
        MaybeTlsStream::Plain(stream) => Ok(stream),
        MaybeTlsStream::Rustls(stream) => Ok(stream.get_ref()),
        _ => Err(std::io::Error::new(
            ErrorKind::Unsupported,
            "the socket has an unknown transport",
        )),
    }
}

fn classify(error: &Error, tuning: Tuning) -> ConnectError {
    match error {
        Error::Http(response) => ConnectError::Rejected {
            status: response.status().as_u16(),
            retry_after: response
                .headers()
                .get("retry-after")
                .and_then(|value| value.to_str().ok())
                .and_then(|value| parse_retry_after(value, tuning.retry_after_ceiling)),
        },
        other => ConnectError::Network(other.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target(origin: &str) -> Result<Target, TargetError> {
        Target::new(origin, Secret::new(format!("ns_{}", "a".repeat(64))), None)
    }

    #[test]
    fn origins_map_to_the_control_endpoint() {
        assert_eq!(
            target("https://nodestats.example").unwrap().display_url(),
            "wss://nodestats.example/api/monitor/control"
        );
        let local = target("http://localhost:8081").unwrap();
        assert_eq!(
            local.display_url(),
            "ws://localhost:8081/api/monitor/control"
        );
        assert_eq!((local.host.as_str(), local.port), ("localhost", 8081));
        assert_eq!(target("https://nodestats.example/").unwrap().port, 443);
        assert_eq!(target("http://localhost").unwrap().port, 80);
    }

    #[test]
    fn origins_with_paths_credentials_or_other_schemes_are_refused() {
        for origin in [
            "ftp://nodestats.example",
            "nodestats.example",
            "https://user:secret@nodestats.example",
            "https://nodestats.example/api",
            "https://nodestats.example?x=1",
            "https://",
        ] {
            assert_eq!(
                target(origin).unwrap_err(),
                TargetError::InvalidOrigin,
                "{origin}"
            );
        }
    }

    #[test]
    fn credentials_with_control_characters_are_refused() {
        for token in ["", "ns_abc\r\nX-Injected: 1", "has space"] {
            let result = Target::new("https://nodestats.example", Secret::new(token), None);
            assert_eq!(result.unwrap_err(), TargetError::InvalidCredential);
        }
    }

    #[test]
    fn secrets_never_print_themselves() {
        let access = AccessHeaders {
            client_id: String::from("id"),
            client_secret: Secret::new("very-secret"),
        };
        let target = Target::new(
            "https://nodestats.example",
            Secret::new("ns_token_value"),
            Some(access),
        )
        .unwrap();
        let printed = format!("{target:?} {}", target.display_url());
        assert!(!printed.contains("ns_token_value"));
        assert!(!printed.contains("very-secret"));
    }

    #[test]
    #[ignore = "needs internet access, run with `cargo test -- --ignored`"]
    fn the_tls_handshake_with_a_public_server_reaches_the_http_upgrade() {
        let target = target("https://example.com").unwrap();
        let outcome = Transport::new(Tuning::default()).connect(&target);
        match outcome {
            Err(ConnectError::Rejected { status, .. }) => assert!(status >= 200),
            Err(ConnectError::Network(reason)) => panic!("the handshake failed: {reason}"),
            Ok(_) => panic!("a public web server must not accept the control upgrade"),
        }
    }
}
