use crate::benchmark::model::Report;
use serde_json::Value;

const GOLDEN: [(&str, &str); 2] = [
    ("stress", include_str!("../golden/stress-macos.json")),
    ("stability", include_str!("../golden/stability-macos.json")),
];

#[test]
fn the_golden_reports_round_trip_through_the_report_type() {
    for (name, text) in GOLDEN {
        let original: Value = serde_json::from_str(text).expect(name);
        let report: Report = serde_json::from_str(text).expect(name);
        let written: Value =
            serde_json::from_str(&serde_json::to_string(&report).expect(name)).expect(name);
        assert_eq!(written, original, "{name}");
    }
}

#[test]
fn a_golden_report_states_its_mode_and_its_load_part() {
    let stress: Report = serde_json::from_str(GOLDEN[0].1).expect("stress");
    assert!(stress.stress.is_some() && stress.stability.is_none());
    let stability: Report = serde_json::from_str(GOLDEN[1].1).expect("stability");
    assert!(stability.stability.is_some() && stability.stress.is_none());
}
