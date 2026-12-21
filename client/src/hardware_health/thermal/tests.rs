use super::*;

#[test]
fn nominal_and_fair_pass_and_name_their_state() {
    let nominal = level_check(0);
    assert_eq!(nominal.verdict(), Verdict::Ok);
    assert_eq!(nominal.reason(), Some("The thermal state is nominal."));
    let fair = level_check(1);
    assert_eq!(fair.verdict(), Verdict::Ok);
    assert!(fair.reason().unwrap().contains("fair"));
}

#[test]
fn serious_warns_and_critical_fails() {
    assert_eq!(level_check(2).verdict(), Verdict::Warning);
    assert_eq!(level_check(3).verdict(), Verdict::Critical);
}

#[test]
fn a_level_beyond_the_known_range_reads_as_critical() {
    let check = level_check(9);
    assert_eq!(check.verdict(), Verdict::Critical);
    assert!(check.reason().unwrap().contains("critical"));
}

#[test]
fn the_level_is_reported_as_the_measured_value() {
    let json = serde_json::to_value(level_check(2)).unwrap();
    assert_eq!(json["value"], 2.0);
    assert_eq!(json["unit"], "level");
}
