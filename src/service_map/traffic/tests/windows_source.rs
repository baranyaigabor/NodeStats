#[cfg(not(windows))]
use crate::engine_access::Access;
use crate::service_map::traffic::{
    model::{Attribution, Method, Source},
    windows_table::{ExtendedTcpTable, Family, count_established},
};

const WORD: usize = 4;
const ESTABLISHED: u32 = 5;
const LISTEN: u32 = 2;
const TIME_WAIT: u32 = 11;

fn table(announced: u32, rows: &[Vec<u8>]) -> Vec<u8> {
    let mut bytes = announced.to_ne_bytes().to_vec();
    rows.iter().for_each(|row| bytes.extend(row));
    bytes
}

fn row_v4(state: u32) -> Vec<u8> {
    let mut row = state.to_ne_bytes().to_vec();
    row.extend([0_u8; 5 * WORD]);
    row
}

fn row_v6(state: u32) -> Vec<u8> {
    let mut row = vec![0_u8; 48];
    row.extend(state.to_ne_bytes());
    row.extend([0_u8; WORD]);
    row
}

#[test]
fn established_rows_of_the_ipv4_table_are_counted() {
    let rows = [
        row_v4(ESTABLISHED),
        row_v4(LISTEN),
        row_v4(ESTABLISHED),
        row_v4(TIME_WAIT),
    ];
    assert_eq!(count_established(&table(4, &rows), Family::Ipv4), 2);
}

#[test]
fn established_rows_of_the_ipv6_table_are_counted() {
    let rows = [row_v6(LISTEN), row_v6(ESTABLISHED), row_v6(TIME_WAIT)];
    assert_eq!(count_established(&table(3, &rows), Family::Ipv6), 1);
}

#[test]
fn a_header_that_promises_more_rows_than_exist_is_read_as_far_as_it_goes() {
    let rows = [row_v4(ESTABLISHED), row_v4(ESTABLISHED)];
    assert_eq!(count_established(&table(50, &rows), Family::Ipv4), 2);
}

#[test]
fn a_header_that_promises_fewer_rows_than_exist_limits_the_count() {
    let rows = [
        row_v4(ESTABLISHED),
        row_v4(ESTABLISHED),
        row_v4(ESTABLISHED),
    ];
    assert_eq!(count_established(&table(2, &rows), Family::Ipv4), 2);
}

#[test]
fn a_cut_row_and_an_empty_table_count_nothing() {
    let mut cut = table(1, &[row_v4(ESTABLISHED)]);
    cut.truncate(cut.len() - 1);
    assert_eq!(count_established(&cut, Family::Ipv4), 0);
    assert_eq!(count_established(&[], Family::Ipv4), 0);
    assert_eq!(count_established(&table(0, &[]), Family::Ipv6), 0);
}

#[test]
fn the_table_source_cannot_attribute_connections_to_workloads() {
    let support = ExtendedTcpTable.support();
    assert_eq!(support.method, Method::ExtendedTcpTable);
    assert_eq!(support.attribution, Attribution::Unsupported);
}

#[cfg(not(windows))]
#[test]
fn the_native_table_does_not_exist_off_windows() {
    assert_eq!(ExtendedTcpTable.read(&[]).unwrap_err(), Access::Unsupported);
}

#[cfg(windows)]
#[test]
fn the_native_table_of_this_machine_can_be_read() {
    assert!(ExtendedTcpTable.read(&[]).is_ok());
}
