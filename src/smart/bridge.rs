//! Picks the bridge type that smartctl's own drive database names for a USB bridge, for a drive whose plain read failed.
//!
//! The bundled `drivedb.h` lists USB entries as `"0xVVVV:0xPPPP"` patterns with one `-d` preset. smartctl takes the
//! first entry that matches the ids, and so does this module. Only what the module can read exactly is used:
//!
//! - an entry with a firmware pattern other than `.*` or empty is skipped, because the bcdDevice is not read here;
//! - a preset with an option (`usbjmicron,0`, a port number) is never used, because the option is not known here;
//! - a pattern with an operator other than literals, `.`, `[...]` and (nested) `(a|b)` ends the search with no bridge.
//!
//! Nothing here runs a command. The caller reads the file and decides whether to try the type.

/// One string literal of the database, with `//` and `/* */` comments left out.
fn literals(text: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '"' => {
                let mut literal = String::new();
                for next in chars.by_ref() {
                    if next == '"' {
                        break;
                    }
                    literal.push(next);
                }
                found.push(literal);
            }
            '/' if chars.peek() == Some(&'/') => {
                for next in chars.by_ref() {
                    if next == '\n' {
                        break;
                    }
                }
            }
            '/' if chars.peek() == Some(&'*') => {
                chars.next();
                let mut previous = ' ';
                for next in chars.by_ref() {
                    if previous == '*' && next == '/' {
                        break;
                    }
                    previous = next;
                }
            }
            _ => {}
        }
    }
    found
}

/// A pattern of the database, compiled to the forms it may use.
#[derive(Debug)]
enum Atom {
    Any,
    Char(char),
    Set(Vec<(char, char)>),
    Group(Vec<Vec<Atom>>),
}

/// Compiles a pattern. `None` when it uses an operator this module does not implement.
fn compile(pattern: &str) -> Option<Vec<Atom>> {
    let chars: Vec<char> = pattern.chars().collect();
    let mut position = 0;
    let alternatives = parse_alternatives(&chars, &mut position, false)?;
    (position == chars.len()).then_some(vec![Atom::Group(alternatives)])
}

fn parse_alternatives(
    chars: &[char],
    position: &mut usize,
    grouped: bool,
) -> Option<Vec<Vec<Atom>>> {
    let mut alternatives: Vec<Vec<Atom>> = vec![Vec::new()];
    while let Some(&c) = chars.get(*position) {
        *position += 1;
        match c {
            ')' if grouped => return Some(alternatives),
            '|' if grouped => alternatives.push(Vec::new()),
            '(' => {
                let inner = parse_alternatives(chars, position, true)?;
                alternatives.last_mut()?.push(Atom::Group(inner));
            }
            '.' => alternatives.last_mut()?.push(Atom::Any),
            '[' => {
                let set = parse_set(chars, position)?;
                alternatives.last_mut()?.push(Atom::Set(set));
            }
            ')' | '|' | '*' | '+' | '?' | '{' | '}' | '^' | '$' | '\\' => return None,
            other => alternatives.last_mut()?.push(Atom::Char(other)),
        }
    }
    (!grouped).then_some(alternatives)
}

fn parse_set(chars: &[char], position: &mut usize) -> Option<Vec<(char, char)>> {
    let mut ranges = Vec::new();
    loop {
        let c = *chars.get(*position)?;
        *position += 1;
        if c == ']' {
            break;
        }
        if c == '^' {
            return None;
        }
        let is_range = chars.get(*position) == Some(&'-')
            && chars.get(*position + 1).is_some_and(|&end| end != ']');
        if is_range {
            ranges.push((c, *chars.get(*position + 1)?));
            *position += 2;
        } else {
            ranges.push((c, c));
        }
    }
    (!ranges.is_empty()).then_some(ranges)
}

/// Every position where a match of `atoms` starting at `from` can end.
fn ends(atoms: &[Atom], text: &[char], from: usize) -> Vec<usize> {
    let Some((first, rest)) = atoms.split_first() else {
        return vec![from];
    };
    let here: Vec<usize> = match first {
        Atom::Any => (from < text.len())
            .then_some(from + 1)
            .into_iter()
            .collect(),
        Atom::Char(expected) => (text.get(from) == Some(expected))
            .then_some(from + 1)
            .into_iter()
            .collect(),
        Atom::Set(ranges) => text
            .get(from)
            .filter(|&&c| ranges.iter().any(|&(low, high)| low <= c && c <= high))
            .map(|_| from + 1)
            .into_iter()
            .collect(),
        Atom::Group(alternatives) => alternatives
            .iter()
            .flat_map(|alternative| ends(alternative, text, from))
            .collect(),
    };
    here.into_iter()
        .flat_map(|end| ends(rest, text, end))
        .collect()
}

/// Whether the whole `text` matches the pattern. `None` when the pattern uses an operator this module does not
/// implement, so the answer for that entry is unknown.
fn matches(pattern: &str, text: &str) -> Option<bool> {
    let atoms = compile(pattern)?;
    let chars: Vec<char> = text.chars().collect();
    Some(ends(&atoms, &chars, 0).contains(&chars.len()))
}

/// The bridge type of a USB device with these ids, as `drivedb.h` names it. The first matching entry decides, as in
/// smartctl. `None` when no entry matches, when the answer cannot be known exactly (a pattern this module cannot read,
/// or a matching entry that needs a firmware this module does not read), or when the entry names no plain type.
pub(crate) fn bridge_type(drivedb: &str, vendor: u16, product: u16) -> Option<String> {
    let id = format!("0x{vendor:04x}:0x{product:04x}");
    let found = literals(drivedb);
    for (index, family) in found.iter().enumerate() {
        if !family.starts_with("USB:") {
            continue;
        }
        let [_, pattern, firmware, _, preset] = found.get(index..index + 5)? else {
            return None;
        };
        if !matches(pattern, &id)? {
            continue;
        }
        // smartctl would also compare the bcdDevice here, which is not read, so the first match is not certain.
        if !firmware.is_empty() && firmware != ".*" {
            return None;
        }
        // The first match decides, even when it names no type. A type with an option is never used.
        let kind = preset.strip_prefix("-d ")?;
        let plain = !kind.is_empty() && kind.chars().all(|c| c.is_ascii_alphanumeric());
        return plain.then(|| kind.to_owned());
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    const DATABASE: &str = r#"
/*
 * Format for USB ID entries: "USB: DEVICE; BRIDGE" with a modelregexp.
 */
const drive_settings builtin_knowndrives[] = {
  // Realtek
  { "USB: ; Realtek RTL9210", // USB->PCIe (NVMe)
    "0x0bda:0x9210",
    "", // 0x2100
    "",
    "-d sntrealtek"
  },
  { "USB: ; Realtek RTL9211", // NVMe or SATA
    "0x(0bda|2eb9):0x9211",
    ".*",
    "",
    "-d sntrealtek"
  },
  { "USB: ; Realtek RTL9211",
    "0x(0bda|2eb9):0x9211",
    "",
    "",
    ""
  },
  { "USB: LG Mini HXD5; JMicron",
    "0x043e:0x70f1",
    "", // 0x0100
    "",
    "-d usbjmicron"
  },
  { "USB: Samsung S1; JMicron",
    "0x04e8:0x2f0[36]",
    "",
    "",
    "-d usbjmicron,0"
  },
  { "USB: Old firmware only; ASMedia",
    "0x174c:0x2362",
    "0x0100",
    "",
    "-d sntasmedia"
  },
  { "USB: ; ASMedia ASM236x",
    "0x174c:0x....",
    "",
    "",
    "-d sntasmedia"
  },
};
"#;

    /// An entry whose pattern uses `*` comes before a generic entry that would match the same device.
    const UNREADABLE_PATTERN: &str = r#"
  { "USB: Star; ASMedia",
    "0x174c:0x(2362|2364)*",
    "",
    "",
    "-d sntasmedia"
  },
  { "USB: ; ASMedia ASM236x",
    "0x174c:0x....",
    "",
    "",
    "-d sntasmedia"
  },
"#;

    #[test]
    fn the_first_matching_entry_names_the_bridge_type() {
        assert_eq!(
            bridge_type(DATABASE, 0x0bda, 0x9210).as_deref(),
            Some("sntrealtek")
        );
        assert_eq!(
            bridge_type(DATABASE, 0x2eb9, 0x9211).as_deref(),
            Some("sntrealtek")
        );
        assert_eq!(
            bridge_type(DATABASE, 0x043e, 0x70f1).as_deref(),
            Some("usbjmicron")
        );
    }

    #[test]
    fn a_preset_with_an_option_is_never_used() {
        assert_eq!(bridge_type(DATABASE, 0x04e8, 0x2f03), None);
    }

    #[test]
    fn a_matching_entry_that_needs_another_firmware_ends_the_search_without_a_bridge() {
        // The entry for firmware 0x0100 may or may not be the one smartctl picks, so no type is guessed.
        assert_eq!(bridge_type(DATABASE, 0x174c, 0x2362), None);
    }

    #[test]
    fn a_pattern_this_module_cannot_read_ends_the_search_without_a_bridge() {
        let database = format!("{UNREADABLE_PATTERN}{DATABASE}");
        assert_eq!(bridge_type(&database, 0x174c, 0x2364), None);
        assert_eq!(bridge_type(UNREADABLE_PATTERN, 0x174c, 0x2364), None);
    }

    #[test]
    fn a_dot_matches_one_hex_digit_and_an_unknown_device_matches_nothing() {
        assert_eq!(bridge_type(UNREADABLE_PATTERN, 0x174c, 0x9999), None);
        assert_eq!(
            bridge_type(
                &DATABASE.replace("0x174c:0x2362", "0x1111:0x1111"),
                0x174c,
                0x9999
            )
            .as_deref(),
            Some("sntasmedia")
        );
        assert_eq!(bridge_type(DATABASE, 0x1234, 0x5678), None);
    }

    #[test]
    fn comments_and_the_format_note_are_not_entries() {
        assert_eq!(
            literals("/* \"USB: DEVICE; BRIDGE\" */ \"a\" // \"b\"\n\"c\""),
            ["a", "c"]
        );
    }

    #[test]
    fn the_pattern_forms_are_matched_exactly() {
        assert_eq!(matches("0x04e8:0x1f0[568a]", "0x04e8:0x1f0a"), Some(true));
        assert_eq!(matches("0x04e8:0x1f0[568a]", "0x04e8:0x1f0b"), Some(false));
        assert_eq!(matches("0x(4001|61fb)", "0x61fb"), Some(true));
        assert_eq!(matches("0x(4001|61fb)", "0x61fbx"), Some(false));
        assert_eq!(matches("0x1*", "0x1"), None);
        assert_eq!(
            matches("0x05e3:0x(07(18|3[15]|61)|2013)", "0x05e3:0x0718"),
            Some(true)
        );
        assert_eq!(
            matches("0x05e3:0x(07(18|3[15]|61)|2013)", "0x05e3:0x2013"),
            Some(true)
        );
    }

    #[test]
    fn a_missing_or_unreadable_database_names_no_bridge() {
        assert_eq!(bridge_type("", 0x0bda, 0x9210), None);
    }
}
