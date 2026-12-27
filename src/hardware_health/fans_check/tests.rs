use super::*;
use crate::hardware::fans::{Fan, Fans, metrics};

fn snapshot(fans: &Fans, hottest: Option<f64>) -> Snapshot {
    Snapshot {
        fans: metrics(fans),
        hottest_celsius: hottest,
        ..Snapshot::default()
    }
}

#[test]
fn running_fans_pass_and_name_the_fastest() {
    let fans = Fans::Present(vec![Fan::new(0, 1352.0), Fan::new(1, 1462.0)]);
    let check = check(Some(&snapshot(&fans, Some(61.0))));
    assert_eq!(check.verdict(), Verdict::Ok);
    assert_eq!(check.items().len(), 2);
    let json = serde_json::to_value(&check).unwrap();
    assert_eq!(json["value"], 1462.0);
    assert_eq!(json["items"][0]["name"], "Fan 0");
}

#[test]
fn a_machine_without_a_fan_says_so_and_is_ok() {
    let check = check(Some(&snapshot(&Fans::NoFan, None)));
    assert_eq!(check.verdict(), Verdict::Ok);
    assert_eq!(check.reason(), Some("This machine has no fan."));
}

#[test]
fn a_platform_that_cannot_read_fans_is_unavailable_with_its_reason() {
    let check = check(Some(&snapshot(
        &Fans::Unavailable("The AppleSMC service could not be opened."),
        None,
    )));
    assert_eq!(check.verdict(), Verdict::Unavailable);
    assert_eq!(
        check.reason(),
        Some("The AppleSMC service could not be opened.")
    );
}

#[test]
fn a_stopped_fan_on_a_hot_machine_is_flagged() {
    let fans = Fans::Present(vec![Fan::new(0, 0.0)]);
    assert_eq!(
        check(Some(&snapshot(&fans, Some(84.0)))).verdict(),
        Verdict::Warning
    );
    assert_eq!(
        check(Some(&snapshot(&fans, Some(91.0)))).verdict(),
        Verdict::Critical
    );
    assert_eq!(
        check(Some(&snapshot(&fans, Some(50.0)))).verdict(),
        Verdict::Ok
    );
}

#[test]
fn without_a_sample_or_a_count_row_the_check_is_unavailable() {
    assert_eq!(check(None).verdict(), Verdict::Unavailable);
    assert_eq!(
        check(Some(&Snapshot::default())).verdict(),
        Verdict::Unavailable
    );
}
