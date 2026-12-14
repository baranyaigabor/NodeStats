//! PCI addresses in one canonical spelling, the key that identifies the same adapter across
//! sources.

const MAX_DOMAIN_DIGITS: usize = 8;
const CANONICAL_DOMAIN_DIGITS: usize = 4;

/// Normalizes an address such as `00000000:01:00.0`, `0000:01:00.0` or `01:00.0` to the lower-case
/// form `0000:01:00.0`. Anything that is not a PCI address is `None`.
pub(crate) fn normalize(raw: &str) -> Option<String> {
    let parts: Vec<&str> = raw.trim().split(':').collect();
    let (domain, bus, device_function) = match parts.as_slice() {
        [bus, device_function] => ("0", *bus, *device_function),
        [domain, bus, device_function] => (*domain, *bus, *device_function),
        _ => return None,
    };
    let (device, function) = device_function.split_once('.')?;
    let hex = |text: &str, digits: std::ops::RangeInclusive<usize>| {
        digits.contains(&text.len()) && text.chars().all(|c| c.is_ascii_hexdigit())
    };
    if !hex(domain, 1..=MAX_DOMAIN_DIGITS)
        || !hex(bus, 2..=2)
        || !hex(device, 2..=2)
        || !hex(function, 1..=1)
    {
        return None;
    }
    let domain = u32::from_str_radix(domain, 16).ok()?;
    if domain >= 1 << (4 * CANONICAL_DOMAIN_DIGITS) {
        return None;
    }
    Some(
        format!(
            "{domain:0width$x}:{bus}:{device}.{function}",
            width = CANONICAL_DOMAIN_DIGITS
        )
        .to_ascii_lowercase(),
    )
}

#[cfg(test)]
mod tests;
