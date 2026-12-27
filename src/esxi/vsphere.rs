//! A small read-only client of the vSphere Web Services API (SOAP).
//!
//! [`Request`] lists every call this client can make. Apart from opening and closing its own session and list view,
//! all of them only read. There is no way to send a method by name, so nothing in the agent can change the host.
//!
//! ESXi certificates are usually self-signed, so the connection is bound to one certificate by its fingerprint.
//! Nothing is sent before that certificate was seen.

use roxmltree::{Document, Node};
use rustls::{
    CertificateError, ClientConfig, DigitallySignedStruct, SignatureScheme,
    client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    crypto::{CryptoProvider, verify_tls12_signature, verify_tls13_signature},
    pki_types::{CertificateDer, ServerName, UnixTime},
};
use std::{
    collections::HashMap,
    fmt,
    io::Read,
    sync::{Arc, Mutex, PoisonError},
    time::Duration,
};

const TIMEOUT: Duration = Duration::from_secs(20);
const MAX_RESPONSE_BYTES: u64 = 32 * 1024 * 1024;
/// The period of the real-time counters of ESXi, in seconds.
const REALTIME_INTERVAL: u32 = 20;
/// More result pages than any single host fills.
const MAX_PAGES: usize = 100;

/// The SHA-256 fingerprint of a certificate.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Fingerprint([u8; 32]);

impl Fingerprint {
    fn of(certificate: &[u8]) -> Self {
        let digest = ring::digest::digest(&ring::digest::SHA256, certificate);
        let mut bytes = [0; 32];
        bytes.copy_from_slice(digest.as_ref());
        Self(bytes)
    }

    /// Reads 64 hexadecimal digits, with or without colons.
    pub fn parse(text: &str) -> Option<Self> {
        let digits = text.trim().replace(':', "");
        if digits.len() != 64 || !digits.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return None;
        }
        let mut bytes = [0; 32];
        for (index, byte) in bytes.iter_mut().enumerate() {
            *byte = u8::from_str_radix(&digits[index * 2..index * 2 + 2], 16).ok()?;
        }
        Some(Self(bytes))
    }
}

impl fmt::Display for Fingerprint {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        for (index, byte) in self.0.iter().enumerate() {
            if index > 0 {
                formatter.write_str(":")?;
            }
            write!(formatter, "{byte:02X}")?;
        }
        Ok(())
    }
}

/// Why a call failed. No variant carries the password or the session cookie.
#[derive(Debug, PartialEq, Eq)]
pub enum Failure {
    /// The host did not answer.
    Unreachable(String),
    /// The host presented another certificate than the trusted one.
    Certificate(Fingerprint),
    /// The host refused the user name or the password.
    Rejected,
    /// The session ended and a new login is needed.
    Expired,
    /// The host answered with something this client cannot use.
    Protocol(String),
}

impl fmt::Display for Failure {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Unreachable(reason) => write!(formatter, "ESXi does not answer ({reason})."),
            Self::Certificate(seen) => write!(
                formatter,
                "ESXi presents a different certificate than the trusted one. Nothing was sent. Its fingerprint is {seen}."
            ),
            Self::Rejected => formatter.write_str("ESXi refused the user name or the password."),
            Self::Expired => formatter.write_str("The ESXi session ended."),
            Self::Protocol(reason) => write!(formatter, "Unexpected answer from ESXi: {reason}."),
        }
    }
}

impl std::error::Error for Failure {}

/// Accepts exactly one certificate and remembers the one it saw.
#[derive(Debug)]
struct Pinned {
    trusted: Option<Fingerprint>,
    seen: Mutex<Option<Fingerprint>>,
    provider: Arc<CryptoProvider>,
}

impl Pinned {
    fn new(trusted: Option<Fingerprint>) -> Arc<Self> {
        Arc::new(Self {
            trusted,
            seen: Mutex::new(None),
            provider: Arc::new(rustls::crypto::ring::default_provider()),
        })
    }

    fn seen(&self) -> Option<Fingerprint> {
        *self.seen.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl ServerCertVerifier for Pinned {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        _intermediates: &[CertificateDer<'_>],
        _server_name: &ServerName<'_>,
        _ocsp_response: &[u8],
        _now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        let fingerprint = Fingerprint::of(end_entity);
        *self.seen.lock().unwrap_or_else(PoisonError::into_inner) = Some(fingerprint);
        if self.trusted == Some(fingerprint) {
            Ok(ServerCertVerified::assertion())
        } else {
            Err(rustls::Error::InvalidCertificate(
                CertificateError::ApplicationVerificationFailure,
            ))
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls12_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        verify_tls13_signature(
            message,
            cert,
            dss,
            &self.provider.signature_verification_algorithms,
        )
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.provider
            .signature_verification_algorithms
            .supported_schemes()
    }
}

fn http(verifier: &Arc<Pinned>) -> Result<ureq::Agent, Failure> {
    let config = ClientConfig::builder_with_provider(Arc::clone(&verifier.provider))
        .with_safe_default_protocol_versions()
        .map_err(|_| Failure::Protocol("TLS could not be set up".into()))?
        .dangerous()
        .with_custom_certificate_verifier(Arc::clone(verifier) as Arc<dyn ServerCertVerifier>)
        .with_no_client_auth();
    Ok(ureq::AgentBuilder::new()
        .tls_config(Arc::new(config))
        .redirects(0)
        .timeout(TIMEOUT)
        .build())
}

/// The API address of `host`, which is a name or an address with an optional port and nothing else.
fn address(host: &str) -> Result<String, Failure> {
    let invalid = || Failure::Protocol("the host must be a name or an address".into());
    let url = url::Url::parse(&format!("https://{host}/sdk")).map_err(|_| invalid())?;
    let plain = url.path() == "/sdk"
        && url.host_str().is_some()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none();
    if plain {
        Ok(url.into())
    } else {
        Err(invalid())
    }
}

/// The fingerprint of the certificate `host` presents. The handshake is broken off, so nothing is sent.
pub fn presented_fingerprint(host: &str) -> Result<Fingerprint, Failure> {
    let verifier = Pinned::new(None);
    let reason = match http(&verifier)?.get(&address(host)?).call() {
        Err(ureq::Error::Transport(error)) => error.kind().to_string(),
        _ => "no TLS handshake".into(),
    };
    verifier.seen().ok_or(Failure::Unreachable(reason))
}

/// A managed object of the host.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Reference {
    pub kind: String,
    pub id: String,
}

impl Reference {
    fn new(kind: &str, id: &str) -> Self {
        Self {
            kind: kind.into(),
            id: id.into(),
        }
    }

    fn xml(&self, tag: &str) -> String {
        format!(
            "<{tag} type=\"{}\">{}</{tag}>",
            escape(&self.kind),
            escape(&self.id)
        )
    }
}

fn escape(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for character in text.chars() {
        match character {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&apos;"),
            other => escaped.push(other),
        }
    }
    escaped
}

/// Every call the client can make.
pub(super) enum Request<'a> {
    ServiceContent,
    Login {
        manager: &'a Reference,
        user: &'a str,
        password: &'a str,
    },
    Logout {
        manager: &'a Reference,
    },
    /// Lists all hosts, machines and datastores below the root folder.
    CreateView {
        manager: &'a Reference,
        root: &'a Reference,
    },
    /// Reads properties of the objects of a view.
    ReadView {
        collector: &'a Reference,
        view: &'a Reference,
        kind: &'a str,
        paths: &'a [&'a str],
    },
    /// Reads the definitions of the counters.
    ReadCounters {
        collector: &'a Reference,
        performance: &'a Reference,
    },
    NextPage {
        collector: &'a Reference,
        token: &'a str,
    },
    /// Reads the latest real-time value of counters.
    LatestValues {
        performance: &'a Reference,
        entities: &'a [Reference],
        counters: &'a [u32],
    },
}

impl Request<'_> {
    pub(super) fn method(&self) -> &'static str {
        match self {
            Self::ServiceContent => "RetrieveServiceContent",
            Self::Login { .. } => "Login",
            Self::Logout { .. } => "Logout",
            Self::CreateView { .. } => "CreateContainerView",
            Self::ReadView { .. } | Self::ReadCounters { .. } => "RetrievePropertiesEx",
            Self::NextPage { .. } => "ContinueRetrievePropertiesEx",
            Self::LatestValues { .. } => "QueryPerf",
        }
    }

    fn arguments(&self) -> String {
        match self {
            Self::ServiceContent => {
                Reference::new("ServiceInstance", "ServiceInstance").xml("_this")
            }
            Self::Login {
                manager,
                user,
                password,
            } => format!(
                "{}<userName>{}</userName><password>{}</password>",
                manager.xml("_this"),
                escape(user),
                escape(password)
            ),
            Self::Logout { manager } => manager.xml("_this"),
            Self::CreateView { manager, root } => format!(
                "{}{}<type>HostSystem</type><type>VirtualMachine</type><type>Datastore</type><recursive>true</recursive>",
                manager.xml("_this"),
                root.xml("container")
            ),
            Self::ReadView {
                collector,
                view,
                kind,
                paths,
            } => {
                let paths: String = paths
                    .iter()
                    .map(|path| format!("<pathSet>{}</pathSet>", escape(path)))
                    .collect();
                format!(
                    "{}<specSet><propSet><type>{}</type>{paths}</propSet><objectSet>{}<skip>true</skip>\
                     <selectSet xsi:type=\"TraversalSpec\"><name>view</name><type>ContainerView</type>\
                     <path>view</path><skip>false</skip></selectSet></objectSet></specSet><options/>",
                    collector.xml("_this"),
                    escape(kind),
                    view.xml("obj")
                )
            }
            Self::ReadCounters {
                collector,
                performance,
            } => format!(
                "{}<specSet><propSet><type>PerformanceManager</type><pathSet>perfCounter</pathSet></propSet>\
                 <objectSet>{}</objectSet></specSet><options/>",
                collector.xml("_this"),
                performance.xml("obj")
            ),
            Self::NextPage { collector, token } => {
                format!("{}<token>{}</token>", collector.xml("_this"), escape(token))
            }
            Self::LatestValues {
                performance,
                entities,
                counters,
            } => {
                let metrics: String = counters
                    .iter()
                    .flat_map(|id| ["", "*"].map(|instance| (id, instance)))
                    .map(|(id, instance)| {
                        format!("<metricId><counterId>{id}</counterId><instance>{instance}</instance></metricId>")
                    })
                    .collect();
                let queries: String = entities
                    .iter()
                    .map(|entity| {
                        format!(
                            "<querySpec>{}<maxSample>1</maxSample>{metrics}<intervalId>{REALTIME_INTERVAL}</intervalId></querySpec>",
                            entity.xml("entity")
                        )
                    })
                    .collect();
                format!("{}{queries}", performance.xml("_this"))
            }
        }
    }

    fn envelope(&self) -> String {
        let method = self.method();
        format!(
            "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\
             <e:Envelope xmlns:e=\"http://schemas.xmlsoap.org/soap/envelope/\" \
             xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\" xmlns=\"urn:vim25\">\
             <e:Body><{method}>{}</{method}></e:Body></e:Envelope>",
            self.arguments()
        )
    }
}

/// The first child element called `name`.
pub fn child<'a, 'input>(node: Node<'a, 'input>, name: &str) -> Option<Node<'a, 'input>> {
    node.children()
        .find(|child| child.is_element() && child.tag_name().name() == name)
}

/// The text below `node` at a path of element names.
pub fn text<'a>(node: Node<'a, '_>, path: &[&str]) -> Option<&'a str> {
    path.iter()
        .try_fold(node, |node, name| child(node, name))?
        .text()
}

fn elements<'a, 'input>(
    node: Node<'a, 'input>,
    name: &'static str,
) -> impl Iterator<Item = Node<'a, 'input>> {
    node.descendants()
        .filter(move |child| child.is_element() && child.tag_name().name() == name)
}

fn parse(body: &str) -> Result<Document<'_>, Failure> {
    Document::parse(body).map_err(|_| Failure::Protocol("the answer is not valid XML".into()))
}

/// The failure a SOAP fault stands for.
fn fault(body: &str) -> Failure {
    let kind = parse(body).ok().and_then(|document| {
        elements(document.root(), "detail")
            .next()?
            .children()
            .find(|child| child.is_element())
            .map(|child| child.tag_name().name().to_owned())
    });
    match kind.as_deref() {
        Some("InvalidLoginFault" | "InvalidLogin") => Failure::Rejected,
        Some("NotAuthenticatedFault" | "NotAuthenticated") => Failure::Expired,
        // The name comes from the host, so only what a type name can contain is repeated.
        Some(kind) => Failure::Protocol(
            kind.chars()
                .filter(char::is_ascii_alphanumeric)
                .take(80)
                .collect(),
        ),
        None => Failure::Protocol("a fault without a reason".into()),
    }
}

/// An object with the properties that were asked for. A property the account may not read is absent.
pub struct Object<'a, 'input> {
    node: Node<'a, 'input>,
}

impl<'a, 'input> Object<'a, 'input> {
    pub fn reference(&self) -> Option<Reference> {
        let node = child(self.node, "obj")?;
        Some(Reference::new(node.attribute("type")?, node.text()?))
    }

    pub fn value(&self, path: &str) -> Option<Node<'a, 'input>> {
        self.node
            .children()
            .filter(|node| node.tag_name().name() == "propSet")
            .find(|set| text(*set, &["name"]) == Some(path))
            .and_then(|set| child(set, "val"))
    }

    pub fn text(&self, path: &str) -> Option<&'a str> {
        self.value(path)?.text()
    }

    pub fn number(&self, path: &str) -> Option<f64> {
        self.text(path)?.trim().parse().ok()
    }
}

/// The latest values of the counters of one object, by counter name and instance.
#[derive(Debug, Default)]
pub struct Samples(HashMap<(String, String), f64>);

impl Samples {
    /// The value for the whole object. Counters that only exist per instance are added up.
    pub fn total(&self, counter: &str) -> Option<f64> {
        if let Some(value) = self.0.get(&(counter.to_owned(), String::new())) {
            return Some(*value);
        }
        self.instances(counter)
            .into_iter()
            .map(|(_, value)| value)
            .reduce(|sum, value| sum + value)
    }

    /// The values per instance, such as a core or a network card, in a stable order.
    pub fn instances(&self, counter: &str) -> Vec<(&str, f64)> {
        let mut found: Vec<_> = self
            .0
            .iter()
            .filter(|((name, instance), _)| name == counter && !instance.is_empty())
            .map(|((_, instance), value)| (instance.as_str(), *value))
            .collect();
        found.sort_by(|a, b| a.0.cmp(b.0));
        found
    }

    #[cfg(test)]
    pub fn from_values(values: &[(&str, &str, f64)]) -> Self {
        Self(
            values
                .iter()
                .map(|(name, instance, value)| {
                    (((*name).to_owned(), (*instance).to_owned()), *value)
                })
                .collect(),
        )
    }
}

/// Where and how to log in.
pub struct Target {
    pub host: String,
    pub fingerprint: Fingerprint,
    pub user: String,
    pub password: String,
}

struct Content {
    session_manager: Reference,
    collector: Reference,
    performance: Reference,
    view_manager: Reference,
    root: Reference,
    product: String,
    api_version: String,
}

/// A logged-in connection to one host. It logs out when it is dropped.
pub struct Session {
    http: ureq::Agent,
    verifier: Arc<Pinned>,
    address: String,
    action: String,
    cookie: Option<String>,
    content: Content,
    view: Reference,
    counters: HashMap<String, u32>,
}

fn service_content(body: &str) -> Result<Content, Failure> {
    let document = parse(body)?;
    let content = elements(document.root(), "returnval")
        .next()
        .ok_or_else(|| Failure::Protocol("no service content".into()))?;
    let reference = |name: &str| {
        let node = child(content, name)?;
        Some(Reference::new(node.attribute("type")?, node.text()?))
    };
    let about = |name: &str| text(content, &["about", name]).map(str::to_owned);
    if about("apiType").as_deref() != Some("HostAgent") {
        return Err(Failure::Protocol(
            "this is not an ESXi host. vCenter is not supported".into(),
        ));
    }
    (|| {
        Some(Content {
            session_manager: reference("sessionManager")?,
            collector: reference("propertyCollector")?,
            performance: reference("perfManager")?,
            view_manager: reference("viewManager")?,
            root: reference("rootFolder")?,
            product: about("fullName")?,
            api_version: about("apiVersion")?,
        })
    })()
    .ok_or_else(|| Failure::Protocol("incomplete service content".into()))
}

/// Sends one request. Returns the answer and the session cookie the host set, if any.
fn send(
    http: &ureq::Agent,
    verifier: &Pinned,
    address: &str,
    action: &str,
    cookie: Option<&str>,
    request: &Request<'_>,
) -> Result<(String, Option<String>), Failure> {
    let mut post = http
        .post(address)
        .set("Content-Type", "text/xml; charset=utf-8")
        .set("SOAPAction", action);
    if let Some(cookie) = cookie {
        post = post.set("Cookie", cookie);
    }
    let (response, failed) = match post.send_string(&request.envelope()) {
        Ok(response) if response.status() == 200 => (response, false),
        Ok(response) | Err(ureq::Error::Status(_, response)) if response.status() != 500 => {
            return Err(Failure::Protocol(format!("HTTP {}", response.status())));
        }
        Ok(response) | Err(ureq::Error::Status(_, response)) => (response, true),
        Err(ureq::Error::Transport(error)) => {
            return Err(match verifier.seen() {
                Some(seen) if verifier.trusted != Some(seen) => Failure::Certificate(seen),
                _ => Failure::Unreachable(error.kind().to_string()),
            });
        }
    };
    let cookie = response
        .header("Set-Cookie")
        .and_then(|value| value.split(';').next())
        .map(str::to_owned);
    let mut body = Vec::new();
    response
        .into_reader()
        .take(MAX_RESPONSE_BYTES + 1)
        .read_to_end(&mut body)
        .map_err(|_| Failure::Unreachable("the answer was cut off".into()))?;
    if body.len() as u64 > MAX_RESPONSE_BYTES {
        return Err(Failure::Protocol("the answer is too large".into()));
    }
    let body = String::from_utf8(body)
        .map_err(|_| Failure::Protocol("the answer is not valid text".into()))?;
    if failed {
        return Err(fault(&body));
    }
    Ok((body, cookie))
}

impl Session {
    /// Logs in once. A refused login is never repeated here, because ESXi locks accounts after a few.
    pub fn open(target: &Target) -> Result<Self, Failure> {
        let verifier = Pinned::new(Some(target.fingerprint));
        let http = http(&verifier)?;
        let address = address(&target.host)?;
        let (body, _) = send(
            &http,
            &verifier,
            &address,
            "urn:vim25",
            None,
            &Request::ServiceContent,
        )?;
        let content = service_content(&body)?;
        let action = format!("urn:vim25/{}", content.api_version);
        let (_, cookie) = send(
            &http,
            &verifier,
            &address,
            &action,
            None,
            &Request::Login {
                manager: &content.session_manager,
                user: &target.user,
                password: &target.password,
            },
        )?;
        let mut session = Self {
            http,
            verifier,
            address,
            action,
            cookie,
            view: Reference::new("ContainerView", ""),
            content,
            counters: HashMap::new(),
        };
        let body = session.call(&Request::CreateView {
            manager: &session.content.view_manager,
            root: &session.content.root,
        })?;
        let view = elements(parse(&body)?.root(), "returnval")
            .next()
            .and_then(|node| node.text().map(|id| Reference::new("ContainerView", id)))
            .ok_or_else(|| Failure::Protocol("no list of objects".into()))?;
        session.view = view;
        let body = session.call(&Request::ReadCounters {
            collector: &session.content.collector,
            performance: &session.content.performance,
        })?;
        session.counters = elements(parse(&body)?.root(), "PerfCounterInfo")
            .filter_map(|info| {
                let name = format!(
                    "{}.{}.{}",
                    text(info, &["groupInfo", "key"])?,
                    text(info, &["nameInfo", "key"])?,
                    text(info, &["rollupType"])?
                );
                Some((name, text(info, &["key"])?.parse().ok()?))
            })
            .collect();
        Ok(session)
    }

    /// Name, version and build, such as `VMware ESXi 7.0.3 build-1`.
    pub fn product(&self) -> &str {
        &self.content.product
    }

    fn call(&self, request: &Request<'_>) -> Result<String, Failure> {
        send(
            &self.http,
            &self.verifier,
            &self.address,
            &self.action,
            self.cookie.as_deref(),
            request,
        )
        .map(|(body, _)| body)
    }

    /// Reads properties of every object of one kind.
    pub fn read<T>(
        &self,
        kind: &str,
        paths: &[&str],
        mut convert: impl FnMut(&Object<'_, '_>) -> Option<T>,
    ) -> Result<Vec<T>, Failure> {
        let mut found = Vec::new();
        let mut body = self.call(&Request::ReadView {
            collector: &self.content.collector,
            view: &self.view,
            kind,
            paths,
        })?;
        for _ in 0..MAX_PAGES {
            let token = {
                let document = parse(&body)?;
                found.extend(
                    elements(document.root(), "objects")
                        .filter_map(|node| convert(&Object { node })),
                );
                elements(document.root(), "token")
                    .next()
                    .and_then(|node| node.text().map(str::to_owned))
            };
            let Some(token) = token else {
                return Ok(found);
            };
            body = self.call(&Request::NextPage {
                collector: &self.content.collector,
                token: &token,
            })?;
        }
        Err(Failure::Protocol("too many result pages".into()))
    }

    /// The latest values of `names` for every entity, by object id. A counter the host does not know is left out.
    pub fn latest(
        &self,
        entities: &[Reference],
        names: &[&str],
    ) -> Result<HashMap<String, Samples>, Failure> {
        let known: HashMap<u32, &str> = names
            .iter()
            .filter_map(|name| Some((*self.counters.get(*name)?, *name)))
            .collect();
        if entities.is_empty() || known.is_empty() {
            return Ok(HashMap::new());
        }
        let mut ids: Vec<u32> = known.keys().copied().collect();
        ids.sort_unstable();
        let body = self.call(&Request::LatestValues {
            performance: &self.content.performance,
            entities,
            counters: &ids,
        })?;
        Ok(samples(&parse(&body)?, &known))
    }
}

fn samples(document: &Document<'_>, known: &HashMap<u32, &str>) -> HashMap<String, Samples> {
    let mut result = HashMap::new();
    for entity in elements(document.root(), "returnval") {
        let Some(id) = text(entity, &["entity"]) else {
            continue;
        };
        let mut values = HashMap::new();
        for series in entity
            .children()
            .filter(|node| node.tag_name().name() == "value")
        {
            let name = text(series, &["id", "counterId"])
                .and_then(|id| id.parse().ok())
                .and_then(|id: u32| known.get(&id));
            let latest = series
                .children()
                .filter(|node| node.tag_name().name() == "value")
                .filter_map(|node| node.text()?.trim().parse::<f64>().ok())
                .next_back();
            // ESXi writes -1 for a value it does not have.
            if let (Some(name), Some(value)) = (name, latest.filter(|value| *value >= 0.)) {
                let instance = text(series, &["id", "instance"]).unwrap_or_default();
                values.insert(((*name).to_owned(), instance.to_owned()), value);
            }
        }
        result.insert(id.to_owned(), Samples(values));
    }
    result
}

impl Drop for Session {
    fn drop(&mut self) {
        // The view ends with the session. A host that does not answer drops both by itself.
        let _ = self.call(&Request::Logout {
            manager: &self.content.session_manager,
        });
    }
}
