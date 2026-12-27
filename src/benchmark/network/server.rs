//! One server of a run: its checked address, its TLS setup and the paths of its three requests. Preparing a
//! server sends nothing; the address is checked by the policy of `endpoint` before any connection is opened.

use super::{
    endpoint::{self, Origin},
    http::{self, Connection, Head},
};
use rustls::{ClientConfig, RootCertStore};
use std::{net::SocketAddr, sync::Arc, time::Duration};

/// The paths of the three requests of a server, relative to its origin.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Paths {
    /// `GET`, answered with no payload.
    pub ping: String,
    /// `GET`, repeated on every stream until the phase ends. Carries the size query of the list.
    pub download: String,
    /// `POST` of a block of random bytes.
    pub upload: String,
}

/// Everything a run needs to reach one server: the checked address, the TLS setup, the host names and the paths.
pub(crate) struct Plan {
    /// Host name of the server, for the report, TLS and the `Host` header.
    pub host: String,
    /// The public name of the server, when the list names one.
    pub server_name: Option<String>,
    host_header: String,
    /// The checked address. The connection always goes here.
    pub addr: SocketAddr,
    tls: Option<Arc<ClientConfig>>,
    paths: Paths,
}

impl Plan {
    /// Checks the address of `origin` and prepares its connections. Nothing is sent.
    pub(crate) fn new(
        origin: &Origin,
        server_name: Option<String>,
        paths: Paths,
        roots: &RootCertStore,
    ) -> Result<Self, String> {
        let addr = endpoint::checked_address(&origin.host, origin.port)?;
        let tls = origin.https.then(|| tls(roots)).transpose()?;
        Ok(Self {
            host: origin.host.clone(),
            server_name,
            host_header: origin.host_header(),
            addr,
            tls,
            paths,
        })
    }

    /// Opens a keep-alive connection to the checked address.
    pub(crate) fn connect(&self, abort: http::Abort<'_>) -> http::Result<Connection> {
        self.connect_within(abort, http::CONNECT_TIMEOUT)
    }

    /// Opens a connection that gives up after `timeout`, which the server probes need to stay inside their window.
    pub(crate) fn connect_within(
        &self,
        abort: http::Abort<'_>,
        timeout: Duration,
    ) -> http::Result<Connection> {
        Connection::open(
            self.addr,
            &self.host,
            &self.host_header,
            self.tls.clone(),
            timeout,
            abort,
        )
    }

    /// The path of the ping request.
    pub(crate) fn ping_path(&self) -> &str {
        &self.paths.ping
    }

    /// The path of one download request.
    pub(crate) fn download_path(&self) -> &str {
        &self.paths.download
    }

    /// The path of one upload request.
    pub(crate) fn upload_path(&self) -> &str {
        &self.paths.upload
    }

    /// The name people read: the public name, or the host name when the list names none.
    pub(crate) fn label(&self) -> String {
        self.server_name
            .clone()
            .unwrap_or_else(|| self.host.clone())
    }
}

fn tls(roots: &RootCertStore) -> Result<Arc<ClientConfig>, String> {
    http::tls_config(roots.clone()).map_err(|_| String::from("TLS could not be set up"))
}

/// The message of a response with a status other than the expected one. A server that says when to come back is quoted.
pub(crate) fn refused(head: &Head) -> String {
    let wait = head
        .header("Retry-After")
        .and_then(|value| value.trim().parse::<u64>().ok())
        .filter(|seconds| head.status == 429 && *seconds > 0);
    match wait {
        Some(seconds) => {
            let minutes = seconds.div_ceil(60);
            let unit = if minutes == 1 { "minute" } else { "minutes" };
            format!(
                "The server limits how often it can be tested. Try again in {minutes} {unit} (HTTP 429)"
            )
        }
        None => match head.status {
            429 => String::from("The server answered with HTTP 429, too many requests"),
            status => format!("The server answered with HTTP {status}"),
        },
    }
}
