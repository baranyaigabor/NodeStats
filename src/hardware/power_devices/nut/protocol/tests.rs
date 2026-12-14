use super::*;
use crate::hardware::power_devices::nut::fake_upsd::{LIST_UPS, RACK_ONLINE};

fn body(text: &str) -> Vec<String> {
    text.lines()
        .filter(|line| !line.starts_with("BEGIN LIST") && !line.starts_with("END LIST"))
        .map(str::to_owned)
        .collect()
}

#[test]
fn only_the_two_list_queries_can_be_built() {
    assert_eq!(Request::ListUps.line(), "LIST UPS\n");
    assert_eq!(
        Request::ListVariables("rack".into()).line(),
        "LIST VAR rack\n"
    );
    assert_eq!(Request::ListUps.list_name(), "UPS");
    assert_eq!(
        Request::ListVariables("rack".into()).list_name(),
        "VAR rack"
    );
}

#[test]
fn lines_are_classified() {
    assert_eq!(Line::parse("BEGIN LIST UPS"), Line::Begin("UPS"));
    assert_eq!(Line::parse("END LIST VAR rack"), Line::End("VAR rack"));
    assert_eq!(
        Line::parse("ERR ACCESS-DENIED"),
        Line::Error("ACCESS-DENIED")
    );
    assert_eq!(Line::parse("ERR"), Line::Item("ERR"));
    assert_eq!(Line::parse("UPS rack \"x\""), Line::Item("UPS rack \"x\""));
}

#[test]
fn error_codes_map_to_their_meaning() {
    assert_eq!(NutError::from_code("ACCESS-DENIED"), NutError::AccessDenied);
    assert_eq!(NutError::from_code("DATA-STALE"), NutError::DataStale);
    assert_eq!(
        NutError::from_code("UNKNOWN-UPS"),
        NutError::Server("UNKNOWN-UPS".into())
    );
    assert!(NutError::DataStale.is_device_level());
    assert!(!NutError::Io("x".into()).is_device_level());
}

#[test]
fn the_ups_list_yields_the_names() {
    assert_eq!(parse_ups_names(&body(LIST_UPS)), ["rack", "desk"]);
}

#[test]
fn invalid_ups_names_are_skipped_and_the_list_is_bounded() {
    let lines: Vec<String> = [
        "UPS bad\"name \"x\"",
        "UPS ok \"x\"",
        "garbage",
        "UPS a \"\"",
        "UPS b \"\"",
        "UPS c \"\"",
        "UPS d \"\"",
    ]
    .map(str::to_owned)
    .to_vec();
    assert_eq!(parse_ups_names(&lines), ["ok", "a", "b", "c"]);
}

#[test]
fn variables_are_unquoted_with_escapes() {
    let variables = parse_variables("rack", &body(RACK_ONLINE));
    assert_eq!(variables["battery.charge"], "100");
    assert_eq!(variables["ups.model"], "Smart-UPS 1500 \"RM\"");
    assert_eq!(variables["ups.status"], "OL");
    assert_eq!(variables.len(), 14);
}

#[test]
fn lines_of_another_device_or_without_a_quoted_value_are_skipped() {
    let lines: Vec<String> = [
        "VAR other battery.charge \"5\"",
        "VAR rack2 battery.charge \"6\"",
        "VAR rack battery.charge 7",
        "VAR rack battery.charge",
        "VAR rack  \"8\"",
        "VAR rack ok \"9\"",
        "VAR rack broken \"unterminated\\",
    ]
    .map(str::to_owned)
    .to_vec();
    let variables = parse_variables("rack", &lines);
    assert_eq!(variables.len(), 1);
    assert_eq!(variables["ok"], "9");
}

#[test]
fn the_variable_count_and_value_length_are_bounded() {
    let many: Vec<String> = (0..MAX_VARIABLES + 50)
        .map(|index| format!("VAR rack v{index} \"1\""))
        .collect();
    assert_eq!(parse_variables("rack", &many).len(), MAX_VARIABLES);
    let long = vec![format!("VAR rack big \"{}\"", "x".repeat(5_000))];
    assert_eq!(
        parse_variables("rack", &long)["big"].chars().count(),
        MAX_VALUE_CHARS
    );
}
