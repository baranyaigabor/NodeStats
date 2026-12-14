use super::*;

const TCP4: Layout = Layout {
    protocol: Protocol::Tcp,
    family: Family::Ipv4,
};
const TCP6: Layout = Layout {
    protocol: Protocol::Tcp,
    family: Family::Ipv6,
};
const UDP4: Layout = Layout {
    protocol: Protocol::Udp,
    family: Family::Ipv4,
};
const UDP6: Layout = Layout {
    protocol: Protocol::Udp,
    family: Family::Ipv6,
};
const LISTEN_STATE: u32 = 2;

fn words(values: &[u32]) -> Vec<u8> {
    values
        .iter()
        .flat_map(|value| value.to_ne_bytes())
        .collect()
}

fn port_word(port: u16) -> [u8; 4] {
    let [high, low] = port.to_be_bytes();
    [high, low, 0, 0]
}

fn tcp4_row(address: [u8; 4], port: u16, pid: u32) -> Vec<u8> {
    let mut row = words(&[LISTEN_STATE]);
    row.extend(address);
    row.extend(port_word(port));
    row.extend(words(&[0, 0, pid]));
    row
}

fn tcp6_row(address: [u8; 16], port: u16, pid: u32) -> Vec<u8> {
    let mut row = Vec::new();
    row.extend(address);
    row.extend(words(&[0]));
    row.extend(port_word(port));
    row.extend([0u8; 16]);
    row.extend(words(&[0, 0, LISTEN_STATE, pid]));
    row
}

fn udp4_row(address: [u8; 4], port: u16, pid: u32) -> Vec<u8> {
    let mut row = Vec::new();
    row.extend(address);
    row.extend(port_word(port));
    row.extend(words(&[pid]));
    row
}

fn udp6_row(address: [u8; 16], port: u16, pid: u32) -> Vec<u8> {
    let mut row = Vec::new();
    row.extend(address);
    row.extend(words(&[0]));
    row.extend(port_word(port));
    row.extend(words(&[pid]));
    row
}

fn table(rows: &[Vec<u8>]) -> Vec<u8> {
    let mut bytes = words(&[rows.len() as u32]);
    for row in rows {
        bytes.extend(row);
    }
    bytes
}

const LOOPBACK6: [u8; 16] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1];

#[test]
fn row_sizes_match_the_documented_structures() {
    assert_eq!(TCP4_ROW_BYTES, 24);
    assert_eq!(TCP6_ROW_BYTES, 56);
    assert_eq!(UDP4_ROW_BYTES, 12);
    assert_eq!(UDP6_ROW_BYTES, 28);
}

#[test]
fn tcp_ipv4_rows_decode_address_port_and_owner() {
    let bytes = table(&[
        tcp4_row([0, 0, 0, 0], 445, 4),
        tcp4_row([127, 0, 0, 1], 49_664, 1_204),
    ]);
    let rows = parse_table(&bytes, TCP4);
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].listener.address, "0.0.0.0");
    assert!(rows[0].listener.wildcard);
    assert_eq!((rows[0].listener.port, rows[0].pid), (445, 4));
    assert_eq!(rows[1].listener.address, "127.0.0.1");
    assert_eq!((rows[1].listener.port, rows[1].pid), (49_664, 1_204));
}

#[test]
fn tcp_ipv6_rows_decode_as_separate_ipv6_entries() {
    let bytes = table(&[tcp6_row([0; 16], 135, 900), tcp6_row(LOOPBACK6, 8_080, 77)]);
    let rows = parse_table(&bytes, TCP6);
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0].listener.address, "::");
    assert!(rows[0].listener.wildcard);
    assert_eq!(rows[1].listener.address, "::1");
    assert_eq!(rows[1].listener.family, Family::Ipv6);
    assert_eq!(rows[1].pid, 77);
}

#[test]
fn udp_rows_of_both_families_decode() {
    let v4 = parse_table(&table(&[udp4_row([0, 0, 0, 0], 5_353, 1_100)]), UDP4);
    assert_eq!(v4[0].listener.protocol, Protocol::Udp);
    assert_eq!((v4[0].listener.port, v4[0].pid), (5_353, 1_100));
    let v6 = parse_table(&table(&[udp6_row(LOOPBACK6, 1_900, 1_100)]), UDP6);
    assert_eq!(v6[0].listener.address, "::1");
    assert_eq!(v6[0].listener.port, 1_900);
}

#[test]
fn a_count_larger_than_the_buffer_and_a_truncated_row_never_read_out_of_bounds() {
    let mut bytes = words(&[5]);
    bytes.extend(tcp4_row([10, 0, 0, 1], 80, 9));
    bytes.extend([1, 2, 3]);
    let rows = parse_table(&bytes, TCP4);
    assert_eq!(rows.len(), 1);
    assert!(parse_table(&[1, 2], TCP4).is_empty());
    assert!(parse_table(&[], TCP4).is_empty());
}

#[test]
fn filetime_converts_to_unix_microseconds() {
    let unix_epoch = FILETIME_UNIX_EPOCH_MICROS * FILETIME_TICKS_PER_MICRO;
    assert_eq!(filetime_to_unix_micros(unix_epoch), 0);
    assert_eq!(filetime_to_unix_micros(unix_epoch + 10_000_000), 1_000_000);
    assert_eq!(filetime_to_unix_micros(0), 0);
}

fn rows() -> Vec<Row> {
    parse_table(
        &table(&[
            tcp4_row([0, 0, 0, 0], 445, 4),
            tcp4_row([0, 0, 0, 0], 3_389, 1_000),
            tcp4_row([0, 0, 0, 0], 8_000, 2_000),
        ]),
        TCP4,
    )
}

fn filetime(unix_micros: u64) -> u64 {
    (unix_micros + FILETIME_UNIX_EPOCH_MICROS) * FILETIME_TICKS_PER_MICRO
}

#[test]
fn owners_need_a_readable_identity_that_predates_the_snapshot() {
    let identities = HashMap::from([(1_000u32, filetime(500)), (2_000, filetime(5_000))]);
    let names = HashMap::from([(1_000u32, "TermService".to_owned())]);
    let collected = attribute(rows(), 1_000, &|pid| identities.get(&pid).copied(), &names);
    assert!(collected.listeners[0].owners.is_empty());
    assert!(collected.reasons.contains(&PartialReason::Permission));
    assert_eq!(
        collected.listeners[1].owners,
        [Owner::new(1_000, filetime(500), "TermService")]
    );
    assert!(collected.listeners[2].owners.is_empty());
}

#[test]
fn a_readable_snapshot_without_protected_owners_is_complete() {
    let collected = attribute(
        rows().into_iter().skip(1).collect(),
        1_000_000,
        &|_| Some(filetime(10)),
        &HashMap::new(),
    );
    assert!(collected.reasons.is_empty());
    assert_eq!(collected.listeners[0].owners[0].name, "");
}
