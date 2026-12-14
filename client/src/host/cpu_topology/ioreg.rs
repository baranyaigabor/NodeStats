//! The macOS source: the per-core nodes of the device tree.

use super::{CoreClass, MAX_CPUS, Processor};
/// Parses the text form of the `cpus` node. Every `cpuN@…` node that states its
/// `logical-cpu-id` is one processor, any other node ends the previous one.
pub(super) fn parse(text: &str) -> Vec<Processor> {
    let mut processors = Vec::new();
    let mut current: Option<Node> = None;
    for line in text.lines() {
        if let Some(name) = node_name(line) {
            finish(&mut processors, current.take());
            current = is_core_node(name).then(Node::default);
        } else if let Some(node) = current.as_mut()
            && let Some((key, value)) = property(line)
        {
            node.set(key, value);
        }
        if processors.len() > MAX_CPUS {
            break;
        }
    }
    finish(&mut processors, current);
    processors
}

#[derive(Default)]
struct Node {
    logical_id: Option<u32>,
    letter: Option<char>,
    cluster: Option<u32>,
    die: Option<u32>,
}

impl Node {
    fn set(&mut self, key: &str, value: &str) {
        match key {
            "logical-cpu-id" => self.logical_id = value.parse().ok(),
            "cluster-type" => self.letter = quoted_letter(value),
            "cluster-id" => self.cluster = little_endian(value),
            "die-id" => self.die = little_endian(value),
            _ => {}
        }
    }
}

fn finish(processors: &mut Vec<Processor>, node: Option<Node>) {
    let Some(node) = node else {
        return;
    };
    let Some(os_id) = node.logical_id else {
        return;
    };
    let (class, rank) = match node.letter {
        Some('E') => (Some(CoreClass::Efficiency), Some(1)),
        Some('M') => (Some(CoreClass::Performance), Some(2)),
        Some('P') => (Some(CoreClass::Performance), Some(3)),
        _ => (None, None),
    };
    processors.push(Processor {
        os_id,
        online: true,
        package: node.die,
        cluster: node.cluster,
        class,
        rank,
        ..Processor::default()
    });
}

fn node_name(line: &str) -> Option<&str> {
    let (_, rest) = line.split_once("+-o ")?;
    rest.split_whitespace().next()
}

fn is_core_node(name: &str) -> bool {
    let Some((base, address)) = name.split_once('@') else {
        return false;
    };
    let digits = base.strip_prefix("cpu").unwrap_or_default();
    !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit()) && !address.is_empty()
}

fn property(line: &str) -> Option<(&str, &str)> {
    let (key, value) = line.trim_start_matches(['|', ' ']).split_once(" = ")?;
    Some((key.strip_prefix('"')?.strip_suffix('"')?, value.trim()))
}

fn quoted_letter(value: &str) -> Option<char> {
    let inner = value.strip_prefix("<\"")?.strip_suffix("\">")?;
    let mut letters = inner.chars();
    let letter = letters.next()?;
    letters.next().is_none().then_some(letter)
}

fn little_endian(value: &str) -> Option<u32> {
    let digits = value.strip_prefix('<')?.strip_suffix('>')?;
    if digits.len() < 8 || digits.len() % 2 != 0 || !digits.is_ascii() {
        return None;
    }
    let mut bytes = [0u8; 4];
    for (index, byte) in bytes.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&digits[index * 2..index * 2 + 2], 16).ok()?;
    }
    Some(u32::from_le_bytes(bytes))
}
