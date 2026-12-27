use super::*;
use plist::Dictionary;
use std::time::Duration;

const SECOND_NS: u64 = 1_000_000_000;

fn client(id: u64, pid: u32, accumulated_ns: u64) -> Client {
    Client {
        id,
        pid,
        accumulated_ns,
    }
}

fn usage(times: &[u64]) -> Vec<Value> {
    times
        .iter()
        .map(|time| {
            let mut entry = Dictionary::new();
            entry.insert("API".into(), Value::String("Metal".into()));
            entry.insert(TIME_KEY.into(), Value::Integer((*time).into()));
            Value::Dictionary(entry)
        })
        .collect()
}

#[test]
fn the_creator_names_the_process_id_before_the_name() {
    assert_eq!(creator_pid("pid 123, example-app"), Some(123));
    assert_eq!(creator_pid("pid 4294967295, last"), Some(u32::MAX));
    assert_eq!(creator_pid("123, example-app"), None);
    assert_eq!(creator_pid("pid many, example-app"), None);
}

#[test]
fn the_usage_of_all_apis_of_one_client_is_summed() {
    assert_eq!(accumulated_time(&usage(&[300, 200])), Some(500));
    assert_eq!(accumulated_time(&usage(&[])), Some(0));
    // An entry without the time leaves the whole client out.
    let mut broken = usage(&[300]);
    broken.push(Value::Dictionary(Dictionary::new()));
    assert_eq!(accumulated_time(&broken), None);
    assert_eq!(accumulated_time(&[Value::String("Metal".into())]), None);
}

#[test]
fn the_first_reading_gives_no_share() {
    let mut tracker = Tracker::default();
    let shares = tracker.shares(&[client(1, 10, SECOND_NS)], Instant::now());
    assert!(shares.is_empty());
}

#[test]
fn a_share_is_the_growth_of_the_client_time_over_the_elapsed_time() {
    let mut tracker = Tracker::default();
    let start = Instant::now();
    tracker.shares(&[client(1, 10, SECOND_NS)], start);
    // 1 s of GPU time over 2 s of wall time is half of the adapter for that process.
    let shares = tracker.shares(
        &[client(1, 10, 2 * SECOND_NS)],
        start + Duration::from_secs(2),
    );
    assert_eq!(shares.get(&10), Some(&50.0));
}

#[test]
fn the_clients_of_one_process_are_summed_and_clamped_to_the_adapter() {
    let mut tracker = Tracker::default();
    let start = Instant::now();
    tracker.shares(&[client(1, 10, 0), client(2, 10, 0)], start);
    let shares = tracker.shares(
        &[client(1, 10, 2 * SECOND_NS), client(2, 10, 2 * SECOND_NS)],
        start + Duration::from_secs(1),
    );
    assert_eq!(shares.get(&10), Some(&100.0));
    // Growth beyond the elapsed time (two APIs overlapping) is clamped, never reported above 100.
    let shares = tracker.shares(
        &[client(1, 10, 5 * SECOND_NS)],
        start + Duration::from_secs(2),
    );
    assert_eq!(shares.get(&10), Some(&100.0));
}

#[test]
fn a_new_client_gives_no_share_until_it_has_a_previous_reading() {
    let mut tracker = Tracker::default();
    let start = Instant::now();
    tracker.shares(&[client(1, 10, SECOND_NS)], start);
    let shares = tracker.shares(
        &[client(1, 10, 2 * SECOND_NS), client(7, 77, 9 * SECOND_NS)],
        start + Duration::from_secs(1),
    );
    assert_eq!(shares.get(&10), Some(&100.0));
    assert!(!shares.contains_key(&77));
}

#[test]
fn a_restarted_process_gives_no_negative_or_inherited_share() {
    let mut tracker = Tracker::default();
    let start = Instant::now();
    tracker.shares(&[client(1, 10, 5 * SECOND_NS)], start);
    // The same process id on a new client: the old client is gone and the new one has no earlier value.
    let shares = tracker.shares(&[client(2, 10, 0)], start + Duration::from_secs(1));
    assert!(shares.is_empty());
}

#[test]
fn a_counter_that_falls_gives_no_negative_share() {
    let mut tracker = Tracker::default();
    let start = Instant::now();
    tracker.shares(&[client(1, 10, 5 * SECOND_NS)], start);
    let shares = tracker.shares(
        &[client(1, 10, 3 * SECOND_NS)],
        start + Duration::from_secs(1),
    );
    assert!(shares.is_empty());
    // The fallen value is the new baseline, so the next growth counts from it.
    let shares = tracker.shares(
        &[client(1, 10, 3 * SECOND_NS + SECOND_NS / 2)],
        start + Duration::from_secs(2),
    );
    assert_eq!(shares.get(&10), Some(&50.0));
}

#[test]
fn a_client_that_changed_its_process_is_not_compared() {
    let mut tracker = Tracker::default();
    let start = Instant::now();
    tracker.shares(&[client(1, 10, SECOND_NS)], start);
    let shares = tracker.shares(
        &[client(1, 11, 2 * SECOND_NS)],
        start + Duration::from_secs(1),
    );
    assert!(shares.is_empty());
}

#[test]
fn no_elapsed_time_gives_no_share() {
    let mut tracker = Tracker::default();
    let start = Instant::now();
    tracker.shares(&[client(1, 10, 0)], start);
    let shares = tracker.shares(&[client(1, 10, SECOND_NS)], start);
    assert!(shares.is_empty());
}
