//! The anonymous manifest digest lookup against a container registry.
//!
//! Only `HEAD /v2/<repository>/manifests/<tag>` and, when the registry asks for it, the anonymous
//! bearer token request are made. No credential of the machine is read or sent. Redirects are not
//! followed, only HTTPS is used, and a host that is an IP literal or `localhost` is refused, so a
//! crafted reference or challenge cannot point the agent at an internal address.

use crate::image_reference::{ImageRef, is_digest};
use serde::Serialize;
use std::{collections::BTreeMap, io::Read, net::IpAddr, time::Duration};
use url::Url;

const ACCEPT_MANIFESTS: &str = "application/vnd.oci.image.index.v1+json, \
    application/vnd.docker.distribution.manifest.list.v2+json, \
    application/vnd.oci.image.manifest.v1+json, \
    application/vnd.docker.distribution.manifest.v2+json";
const DIGEST_HEADER: &str = "docker-content-digest";
const CHALLENGE_HEADER: &str = "www-authenticate";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_TOKEN_BYTES: u64 = 16 * 1024;
const STATUS_OK: u16 = 200;
const STATUS_UNAUTHORIZED: u16 = 401;
const STATUS_FORBIDDEN: u16 = 403;
const STATUS_NOT_FOUND: u16 = 404;
const STATUS_TOO_MANY_REQUESTS: u16 = 429;
const STATUS_SERVER_ERROR: u16 = 500;

/// Why a registry digest is not known.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Reason {
    /// The registry did not answer in time or answered with a server error.
    RegistryUnreachable,
    /// The registry wants credentials, which the check never uses.
    AuthRequired,
    /// The registry does not know the repository or the tag.
    NotFound,
    /// The registry limits the request rate.
    RateLimited,
    /// The registry host or its token service cannot be used safely.
    UnsupportedRegistry,
    /// The registry answered in a way the check does not understand.
    UnexpectedResponse,
    /// The workload carries no digest of what runs, so there is nothing to compare.
    NoRunningDigest,
    /// The registry was not asked yet.
    NotChecked,
}

/// The request methods the check uses.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Method {
    Head,
    Get,
}

/// One request to a registry or its token service.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Request {
    pub method: Method,
    pub url: String,
    pub accept: Option<&'static str>,
    pub bearer: Option<String>,
}

/// The parts of a response the check reads. Header names are lower case.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Response {
    pub status: u16,
    pub headers: BTreeMap<String, String>,
    pub body: Vec<u8>,
}

impl Response {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).map(String::as_str)
    }
}

/// The network behind the lookup. Tests replace it with a script.
pub(super) trait Transport: Send {
    /// Sends the request. `None` means the host could not be reached in time.
    fn send(&self, request: &Request) -> Option<Response>;
}

/// The anonymous bearer challenge of a registry.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) struct Challenge {
    pub realm: String,
    pub service: Option<String>,
    pub scope: Option<String>,
}

/// Parses a `WWW-Authenticate: Bearer ...` header. Other schemes return `None`.
pub(super) fn parse_challenge(header: &str) -> Option<Challenge> {
    let rest = header
        .trim()
        .strip_prefix("Bearer ")
        .or_else(|| header.trim().strip_prefix("bearer "))?;
    let mut fields = BTreeMap::new();
    let mut remaining = rest.trim();
    while !remaining.is_empty() {
        let (key, after_key) = remaining.split_once('=')?;
        let (value, after_value) = take_value(after_key)?;
        fields.insert(key.trim().to_ascii_lowercase(), value);
        remaining = after_value.trim_start_matches([',', ' ']);
    }
    Some(Challenge {
        realm: fields.remove("realm")?,
        service: fields.remove("service"),
        scope: fields.remove("scope"),
    })
}

fn take_value(text: &str) -> Option<(String, &str)> {
    match text.strip_prefix('"') {
        Some(quoted) => {
            let end = quoted.find('"')?;
            Some((quoted[..end].to_owned(), &quoted[end + 1..]))
        }
        None => {
            let end = text.find(',').unwrap_or(text.len());
            Some((text[..end].trim().to_owned(), &text[end..]))
        }
    }
}

fn is_safe_host(host: &str) -> bool {
    let name = host.rsplit_once(':').map_or(host, |(name, port)| {
        if port.bytes().all(|byte| byte.is_ascii_digit()) {
            name
        } else {
            host
        }
    });
    let bare = name.trim_matches(['[', ']']);
    !bare.is_empty() && bare.parse::<IpAddr>().is_err() && !bare.eq_ignore_ascii_case("localhost")
}

fn manifest_url(reference: &ImageRef, tag: &str) -> Option<String> {
    let host = reference.api_host();
    if !is_safe_host(host) {
        return None;
    }
    let mut url = Url::parse(&format!("https://{host}/")).ok()?;
    url.path_segments_mut()
        .ok()?
        .extend(["v2"])
        .extend(reference.repository().split('/'))
        .extend(["manifests", tag]);
    Some(url.into())
}

fn token_url(challenge: &Challenge, repository: &str) -> Option<String> {
    let mut url = Url::parse(&challenge.realm).ok()?;
    if url.scheme() != "https" || !is_safe_host(url.host_str()?) {
        return None;
    }
    let scope = challenge
        .scope
        .clone()
        .unwrap_or_else(|| format!("repository:{repository}:pull"));
    {
        let mut query = url.query_pairs_mut();
        query.clear();
        if let Some(service) = &challenge.service {
            query.append_pair("service", service);
        }
        query.append_pair("scope", &scope);
    }
    Some(url.into())
}

fn token(
    transport: &dyn Transport,
    challenge: &Challenge,
    repository: &str,
) -> Result<String, Reason> {
    let url = token_url(challenge, repository).ok_or(Reason::UnsupportedRegistry)?;
    let response = transport
        .send(&Request {
            method: Method::Get,
            url,
            accept: None,
            bearer: None,
        })
        .ok_or(Reason::RegistryUnreachable)?;
    match response.status {
        STATUS_OK => {}
        STATUS_UNAUTHORIZED | STATUS_FORBIDDEN => return Err(Reason::AuthRequired),
        STATUS_TOO_MANY_REQUESTS => return Err(Reason::RateLimited),
        status if status >= STATUS_SERVER_ERROR => return Err(Reason::RegistryUnreachable),
        _ => return Err(Reason::UnexpectedResponse),
    }
    let body: serde_json::Value =
        serde_json::from_slice(&response.body).map_err(|_| Reason::UnexpectedResponse)?;
    body["token"]
        .as_str()
        .or_else(|| body["access_token"].as_str())
        .filter(|token| !token.is_empty())
        .map(str::to_owned)
        .ok_or(Reason::AuthRequired)
}

fn head(transport: &dyn Transport, url: &str, bearer: Option<&str>) -> Result<Response, Reason> {
    transport
        .send(&Request {
            method: Method::Head,
            url: url.to_owned(),
            accept: Some(ACCEPT_MANIFESTS),
            bearer: bearer.map(str::to_owned),
        })
        .ok_or(Reason::RegistryUnreachable)
}

fn digest_of(response: &Response) -> Result<String, Reason> {
    match response.status {
        STATUS_OK => response
            .header(DIGEST_HEADER)
            .filter(|digest| is_digest(digest))
            .map(str::to_owned)
            .ok_or(Reason::UnexpectedResponse),
        STATUS_UNAUTHORIZED | STATUS_FORBIDDEN => Err(Reason::AuthRequired),
        STATUS_NOT_FOUND => Err(Reason::NotFound),
        STATUS_TOO_MANY_REQUESTS => Err(Reason::RateLimited),
        status if status >= STATUS_SERVER_ERROR => Err(Reason::RegistryUnreachable),
        _ => Err(Reason::UnexpectedResponse),
    }
}

/// The digest the registry serves for the tag of `reference`.
///
/// An unreachable registry, a refusal and a missing tag are distinct errors and never a digest.
pub(super) fn manifest_digest(
    transport: &dyn Transport,
    reference: &ImageRef,
) -> Result<String, Reason> {
    let tag = reference.tag().ok_or(Reason::UnexpectedResponse)?;
    let url = manifest_url(reference, tag).ok_or(Reason::UnsupportedRegistry)?;
    let first = head(transport, &url, None)?;
    if first.status != STATUS_UNAUTHORIZED {
        return digest_of(&first);
    }
    let challenge = first
        .header(CHALLENGE_HEADER)
        .and_then(parse_challenge)
        .ok_or(Reason::AuthRequired)?;
    let bearer = token(transport, &challenge, reference.repository())?;
    digest_of(&head(transport, &url, Some(&bearer))?)
}

/// The network transport of the agent.
pub(super) struct HttpsTransport {
    agent: ureq::Agent,
}

impl HttpsTransport {
    /// An agent that uses only HTTPS, follows no redirect and gives up quickly.
    pub(super) fn new() -> Self {
        Self {
            agent: ureq::AgentBuilder::new()
                .https_only(true)
                .redirects(0)
                .timeout_connect(CONNECT_TIMEOUT)
                .timeout(REQUEST_TIMEOUT)
                .user_agent(concat!("nodestats/", env!("CARGO_PKG_VERSION")))
                .build(),
        }
    }
}

fn collect(response: ureq::Response) -> Response {
    let headers = response
        .headers_names()
        .into_iter()
        .filter_map(|name| {
            let value = response.header(&name)?.to_owned();
            Some((name.to_ascii_lowercase(), value))
        })
        .collect();
    let status = response.status();
    let mut body = Vec::new();
    let _ = response
        .into_reader()
        .take(MAX_TOKEN_BYTES)
        .read_to_end(&mut body);
    Response {
        status,
        headers,
        body,
    }
}

impl Transport for HttpsTransport {
    fn send(&self, request: &Request) -> Option<Response> {
        let method = match request.method {
            Method::Head => "HEAD",
            Method::Get => "GET",
        };
        let mut call = self.agent.request(method, &request.url);
        if let Some(accept) = request.accept {
            call = call.set("Accept", accept);
        }
        if let Some(bearer) = &request.bearer {
            call = call.set("Authorization", &format!("Bearer {bearer}"));
        }
        match call.call() {
            Ok(response) | Err(ureq::Error::Status(_, response)) => Some(collect(response)),
            Err(ureq::Error::Transport(_)) => None,
        }
    }
}
