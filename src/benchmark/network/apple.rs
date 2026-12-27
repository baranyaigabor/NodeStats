//! Apple's public measuring network: a content network with a node near most connections. Its three addresses are the
//! ones the macOS `networkQuality` tool reads from its public configuration. They are plain https requests, so every
//! platform can measure against them.

use super::{
    librespeed::origin_of,
    server::{Paths, Plan},
};
use rustls::RootCertStore;
use url::Url;

/// A one byte object.
const PING_PATH: &str = "/api/v1/gm/small";
/// An object of 4 GiB. A stream reads it until the phase ends and then closes its connection.
const DOWNLOAD_PATH: &str = "/api/v1/gm/large";
/// Takes any body and throws it away.
const UPLOAD_PATH: &str = "/api/v1/gm/slurp";

/// Resolves and checks the address of the network. Nothing is sent yet.
pub(crate) fn plan(url: &str, roots: &RootCertStore) -> Result<Plan, String> {
    let url = Url::parse(url).map_err(|_| String::from("The address is not a URL"))?;
    Plan::new(
        &origin_of(&url, !cfg!(test))?,
        None,
        Paths {
            ping: PING_PATH.to_owned(),
            download: DOWNLOAD_PATH.to_owned(),
            upload: UPLOAD_PATH.to_owned(),
        },
        roots,
    )
}
