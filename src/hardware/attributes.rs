//! Bounded reads of the small text attributes a kernel exposes as files, such as the entries of
//! `/sys/class/power_supply` and `/sys/class/drm`.
//!
//! A directory of attributes remembers which files the account was refused, so a reader can tell
//! a missing attribute from one it may not read.

use std::{
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
};

/// The most bytes read from one attribute file. Real attributes are a few dozen bytes.
const MAX_ATTRIBUTE_BYTES: u64 = 4096;

/// A directory of attribute files.
#[derive(Clone, Debug)]
pub(crate) struct Attributes {
    dir: PathBuf,
    refused: Vec<String>,
}

impl Attributes {
    /// The attributes in `dir`.
    pub(crate) fn new(dir: impl Into<PathBuf>) -> Self {
        Self {
            dir: dir.into(),
            refused: Vec::new(),
        }
    }

    /// The directory this reads from.
    pub(crate) fn dir(&self) -> &Path {
        &self.dir
    }

    /// The trimmed text of the attribute `name`, or `None` when it is missing, empty, too large
    /// or refused. A refusal is remembered.
    pub(crate) fn text(&mut self, name: &str) -> Option<String> {
        match read_bounded(&self.dir.join(name)) {
            Ok(text) => Some(text.trim().to_owned()).filter(|text| !text.is_empty()),
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => {
                self.refused.push(name.to_owned());
                None
            }
            Err(_) => None,
        }
    }

    /// The attribute `name` as a finite number.
    pub(crate) fn number(&mut self, name: &str) -> Option<f64> {
        self.text(name)?
            .parse::<f64>()
            .ok()
            .filter(|value| value.is_finite())
    }

    /// The attribute `name` as a non-negative whole number.
    pub(crate) fn unsigned(&mut self, name: &str) -> Option<u64> {
        self.text(name)?.parse().ok()
    }

    /// The names of the attributes that were refused so far.
    pub(crate) fn refused(&self) -> &[String] {
        &self.refused
    }
}

fn read_bounded(path: &Path) -> io::Result<String> {
    let mut text = String::new();
    fs::File::open(path)?
        .take(MAX_ATTRIBUTE_BYTES)
        .read_to_string(&mut text)?;
    Ok(text)
}

#[cfg(test)]
mod tests;
