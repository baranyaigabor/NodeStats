//! Identification of the chip from the CPU brand string.

use serde::Serialize;

const BRAND_PREFIX: &str = "Apple ";
const FAMILY_PREFIX: char = 'M';
const MAX_NAME_CHARS: usize = 64;

/// The size class of an Apple Silicon chip within its generation.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum ChipVariant {
    Base,
    Pro,
    Max,
    Ultra,
}

/// What is known about the processor of this Mac.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Chip {
    pub(crate) apple_silicon: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) family: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) variant: Option<ChipVariant>,
}

impl Chip {
    /// The chip described by the brand string and whether the machine runs arm64 natively.
    ///
    /// A brand that does not follow `Apple M<generation> [Pro|Max|Ultra]` keeps its name but has
    /// no family, so a future naming scheme is reported honestly instead of guessed.
    pub(crate) fn identify(brand: Option<&str>, arm64: bool) -> Self {
        let name = brand.map(clean_name).filter(|name| !name.is_empty());
        let (family, variant) = name
            .as_deref()
            .and_then(parse_apple_brand)
            .map_or((None, None), |(family, variant)| {
                (Some(family), Some(variant))
            });
        Self {
            apple_silicon: arm64,
            name,
            family,
            variant,
        }
    }
}

fn clean_name(brand: &str) -> String {
    brand
        .trim()
        .chars()
        .filter(|character| !character.is_control())
        .take(MAX_NAME_CHARS)
        .collect()
}

fn parse_apple_brand(name: &str) -> Option<(String, ChipVariant)> {
    let mut words = name.strip_prefix(BRAND_PREFIX)?.split_whitespace();
    let family = words.next().filter(|word| is_generation(word))?;
    let variant = match words.next() {
        Some("Pro") => ChipVariant::Pro,
        Some("Max") => ChipVariant::Max,
        Some("Ultra") => ChipVariant::Ultra,
        _ => ChipVariant::Base,
    };
    Some((family.to_owned(), variant))
}

fn is_generation(word: &str) -> bool {
    word.strip_prefix(FAMILY_PREFIX).is_some_and(|digits| {
        !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit())
    })
}

#[cfg(test)]
mod tests;
