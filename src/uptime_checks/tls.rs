//! Certificate inspection for HTTPS checks.
//!
//! A [`Recorder`] stands in for the certificate verifier of a connection. It forwards every decision
//! to the standard web PKI verifier, so a check validates exactly like a browser would, and on the
//! way keeps the leaf certificate of the checked host and a short text for a rejection. The leaf is
//! kept even when it is rejected, because the expiry date of an expired certificate is the very
//! thing worth reporting.

use crate::section_wire::bounded_text;
use std::sync::{Arc, Mutex, MutexGuard};
use time::{Date, Month, OffsetDateTime, PrimitiveDateTime, Time};
use ureq::rustls::{
    CertificateError, DigitallySignedStruct, Error, SignatureScheme,
    client::{
        WebPkiServerVerifier,
        danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
    },
    pki_types::{CertificateDer, ServerName, UnixTime},
};

const MAX_ERROR_CHARS: usize = 160;
const MAX_CERT_BYTES: usize = 64 * 1024;
const SEQUENCE: u8 = 0x30;
const CONTEXT_VERSION: u8 = 0xA0;
const UTC_TIME: u8 = 0x17;
const GENERALIZED_TIME: u8 = 0x18;

/// What a handshake showed about the checked host.
#[derive(Debug, Default)]
pub(crate) struct Observation {
    leaf: Mutex<Option<Vec<u8>>>,
    error: Mutex<Option<String>>,
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Observation {
    /// The `notAfter` time of the leaf certificate, if one was seen and could be read.
    pub(crate) fn not_after(&self) -> Option<OffsetDateTime> {
        locked(&self.leaf).as_deref().and_then(not_after)
    }

    /// The short text of the reason the certificate was rejected, if it was.
    pub(crate) fn rejection(&self) -> Option<String> {
        locked(&self.error).clone()
    }

    /// Whether a certificate was presented at all.
    pub(crate) fn saw_certificate(&self) -> bool {
        locked(&self.leaf).is_some()
    }
}

/// A verifier that records what it verifies. See the module documentation.
#[derive(Debug)]
pub(crate) struct Recorder {
    inner: Arc<WebPkiServerVerifier>,
    host: String,
    observation: Arc<Observation>,
}

impl Recorder {
    /// A recorder for a connection to `host`. Only the certificate presented for that name is kept,
    /// so a redirect to another host does not replace it.
    pub(crate) fn new(
        inner: Arc<WebPkiServerVerifier>,
        host: &str,
        observation: Arc<Observation>,
    ) -> Self {
        Self {
            inner,
            host: host.to_ascii_lowercase(),
            observation,
        }
    }

    fn is_target(&self, name: &ServerName<'_>) -> bool {
        name.to_str().eq_ignore_ascii_case(&self.host)
    }
}

impl ServerCertVerifier for Recorder {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        let target = self.is_target(server_name);
        if target {
            *locked(&self.observation.leaf) = Some(end_entity.as_ref().to_vec());
        }
        let verdict = self.inner.verify_server_cert(
            end_entity,
            intermediates,
            server_name,
            ocsp_response,
            now,
        );
        if let (true, Err(error)) = (target, &verdict) {
            *locked(&self.observation.error) = Some(describe(error));
        }
        verdict
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        self.inner.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        self.inner.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.inner.supported_verify_schemes()
    }
}

/// A short, stable text for a verification error.
pub(crate) fn describe(error: &Error) -> String {
    let text = match error {
        Error::InvalidCertificate(
            CertificateError::Expired | CertificateError::ExpiredContext { .. },
        ) => "certificate has expired".to_owned(),
        Error::InvalidCertificate(
            CertificateError::NotValidYet | CertificateError::NotValidYetContext { .. },
        ) => "certificate is not valid yet".to_owned(),
        Error::InvalidCertificate(CertificateError::UnknownIssuer) => {
            "certificate is self-signed or issued by an unknown authority".to_owned()
        }
        Error::InvalidCertificate(
            CertificateError::NotValidForName | CertificateError::NotValidForNameContext { .. },
        ) => "certificate is not valid for the host name".to_owned(),
        Error::InvalidCertificate(CertificateError::Revoked) => {
            "certificate has been revoked".to_owned()
        }
        Error::InvalidCertificate(CertificateError::BadSignature) => {
            "certificate signature is invalid".to_owned()
        }
        Error::InvalidCertificate(CertificateError::Other(reason)) => {
            format!("certificate rejected: {reason}")
        }
        Error::InvalidCertificate(other) => format!("certificate rejected: {other:?}"),
        other => format!("TLS error: {other}"),
    };
    bounded_text(&text, MAX_ERROR_CHARS)
}

fn read_tlv(input: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let (&tag, rest) = input.split_first()?;
    let (&first, rest) = rest.split_first()?;
    let (length, rest) = if first < 0x80 {
        (usize::from(first), rest)
    } else {
        let count = usize::from(first & 0x7F);
        if count == 0 || count > 4 || rest.len() < count {
            return None;
        }
        let length = rest[..count]
            .iter()
            .fold(0usize, |acc, byte| (acc << 8) | usize::from(*byte));
        (length, &rest[count..])
    };
    (rest.len() >= length).then(|| (tag, &rest[..length], &rest[length..]))
}

fn parse_time(tag: u8, text: &[u8]) -> Option<OffsetDateTime> {
    let text = std::str::from_utf8(text).ok()?.strip_suffix('Z')?;
    let (year, rest) = match tag {
        UTC_TIME if text.len() == 12 => {
            let short: i32 = text[..2].parse().ok()?;
            (
                if short >= 50 {
                    1900 + short
                } else {
                    2000 + short
                },
                &text[2..],
            )
        }
        GENERALIZED_TIME if text.len() == 14 => (text[..4].parse().ok()?, &text[4..]),
        _ => return None,
    };
    let field = |at: usize| rest.get(at..at + 2)?.parse::<u8>().ok();
    let date = Date::from_calendar_date(year, Month::try_from(field(0)?).ok()?, field(2)?).ok()?;
    let time = Time::from_hms(field(4)?, field(6)?, field(8)?).ok()?;
    Some(PrimitiveDateTime::new(date, time).assume_utc())
}

/// Reads the `notAfter` time out of a DER encoded X.509 certificate.
pub(crate) fn not_after(certificate: &[u8]) -> Option<OffsetDateTime> {
    if certificate.len() > MAX_CERT_BYTES {
        return None;
    }
    let (tag, body, _) = read_tlv(certificate)?;
    (tag == SEQUENCE).then_some(())?;
    let (tag, tbs, _) = read_tlv(body)?;
    (tag == SEQUENCE).then_some(())?;
    let (first, _, after_first) = read_tlv(tbs)?;
    let from_serial = if first == CONTEXT_VERSION {
        after_first
    } else {
        tbs
    };
    let (_, _, after_serial) = read_tlv(from_serial)?;
    let (_, _, after_algorithm) = read_tlv(after_serial)?;
    let (_, _, after_issuer) = read_tlv(after_algorithm)?;
    let (_, validity, _) = read_tlv(after_issuer)?;
    let (_, _, after_not_before) = read_tlv(validity)?;
    let (tag, text, _) = read_tlv(after_not_before)?;
    parse_time(tag, text)
}
