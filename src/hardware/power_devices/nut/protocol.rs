//! The read-only subset of the NUT network protocol.
//!
//! Only the two list queries below are ever sent. There is no way to build a `LOGIN`, `SET` or
//! `INSTCMD` line from this module, so the adapter cannot change anything on the UPS server.

use super::settings::valid_ups_name;
use std::collections::BTreeMap;

/// The most variables one UPS contributes. A real device reports around a hundred.
pub(crate) const MAX_VARIABLES: usize = 512;
/// The most UPS devices one server contributes.
pub(crate) const MAX_UPS_DEVICES: usize = 4;
const MAX_VALUE_CHARS: usize = 256;
const ERROR_PREFIX: &str = "ERR ";
const BEGIN_PREFIX: &str = "BEGIN LIST ";
const END_PREFIX: &str = "END LIST ";
const UPS_PREFIX: &str = "UPS ";
const VAR_PREFIX: &str = "VAR ";

/// A request the adapter may send.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Request {
    /// `LIST UPS`: the devices the server manages.
    ListUps,
    /// `LIST VAR <name>`: every variable of one device.
    ListVariables(String),
}

impl Request {
    /// The protocol line of the request, terminated by a newline.
    pub(crate) fn line(&self) -> String {
        match self {
            Self::ListUps => "LIST UPS\n".to_owned(),
            Self::ListVariables(name) => format!("LIST VAR {name}\n"),
        }
    }

    /// The list the server begins and ends for this request, as it appears after `BEGIN LIST `.
    pub(crate) fn list_name(&self) -> String {
        match self {
            Self::ListUps => "UPS".to_owned(),
            Self::ListVariables(name) => format!("VAR {name}"),
        }
    }
}

/// One line of a server reply.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum Line<'a> {
    /// `BEGIN LIST <list>`.
    Begin(&'a str),
    /// `END LIST <list>`.
    End(&'a str),
    /// `ERR <code>`.
    Error(&'a str),
    /// Any other line, an item of the list.
    Item(&'a str),
}

impl<'a> Line<'a> {
    /// Classifies a line without its line ending.
    pub(crate) fn parse(line: &'a str) -> Self {
        if let Some(code) = line.strip_prefix(ERROR_PREFIX) {
            Self::Error(code.split_whitespace().next().unwrap_or_default())
        } else if let Some(list) = line.strip_prefix(BEGIN_PREFIX) {
            Self::Begin(list)
        } else if let Some(list) = line.strip_prefix(END_PREFIX) {
            Self::End(list)
        } else {
            Self::Item(line)
        }
    }
}

/// Why a query produced no usable answer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) enum NutError {
    /// The server refused this client, `ERR ACCESS-DENIED`.
    AccessDenied,
    /// The server has the device but its driver delivers no data, `ERR DATA-STALE`. This is the
    /// interrupted connection between the server and the UPS.
    DataStale,
    /// Any other `ERR` code of the server.
    Server(String),
    /// The connection could not be made.
    Connect(String),
    /// A read or write failed or ran into its timeout.
    Io(String),
    /// The reply was not what the protocol allows, or it exceeded a bound.
    Protocol(String),
}

impl NutError {
    /// Whether the error concerns one device and leaves the connection usable.
    pub(crate) fn is_device_level(&self) -> bool {
        matches!(self, Self::AccessDenied | Self::DataStale | Self::Server(_))
    }

    /// Maps the code of an `ERR` line.
    pub(crate) fn from_code(code: &str) -> Self {
        match code {
            "ACCESS-DENIED" => Self::AccessDenied,
            "DATA-STALE" => Self::DataStale,
            other => Self::Server(other.chars().take(MAX_VALUE_CHARS).collect()),
        }
    }
}

/// The names of the devices in the body of a `LIST UPS` reply.
///
/// Names that are not valid are skipped and the list is bounded.
pub(crate) fn parse_ups_names(body: &[String]) -> Vec<String> {
    body.iter()
        .filter_map(|line| line.strip_prefix(UPS_PREFIX))
        .filter_map(|rest| rest.split_whitespace().next())
        .filter(|name| valid_ups_name(name))
        .take(MAX_UPS_DEVICES)
        .map(str::to_owned)
        .collect()
}

/// The variables in the body of a `LIST VAR <ups>` reply.
///
/// Lines of another device, lines without a quoted value and variables past the bound are skipped.
/// A repeated variable keeps its last value.
pub(crate) fn parse_variables(ups: &str, body: &[String]) -> BTreeMap<String, String> {
    let mut variables = BTreeMap::new();
    for line in body {
        if variables.len() >= MAX_VARIABLES {
            break;
        }
        if let Some((name, value)) = parse_variable(ups, line) {
            variables.insert(name, value);
        }
    }
    variables
}

fn parse_variable(ups: &str, line: &str) -> Option<(String, String)> {
    let rest = line.strip_prefix(VAR_PREFIX)?.strip_prefix(ups)?;
    let rest = rest.strip_prefix(' ')?;
    let (name, quoted) = rest.split_once(' ')?;
    if name.is_empty() {
        return None;
    }
    Some((name.to_owned(), unquote(quoted)?))
}

fn unquote(text: &str) -> Option<String> {
    let inner = text.strip_prefix('"')?.strip_suffix('"')?;
    let mut value = String::new();
    let mut characters = inner.chars();
    while let Some(character) = characters.next() {
        value.push(if character == '\\' {
            characters.next()?
        } else {
            character
        });
    }
    Some(value.chars().take(MAX_VALUE_CHARS).collect())
}

#[cfg(test)]
mod tests;
