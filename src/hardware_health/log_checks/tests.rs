use super::*;

fn findings(disk: u32, soft: u32, corrected: u32, fatal: u32) -> Scan {
    Ok(Findings {
        disk_io_errors: disk,
        disk_soft_errors: soft,
        external_drives: Vec::new(),
        machine_checks_corrected: corrected,
        machine_checks_fatal: fatal,
    })
}

#[test]
fn a_clean_log_passes_the_disk_check() {
    let check = disk_io_check(&findings(0, 0, 0, 0));
    assert_eq!(check.verdict(), Verdict::Ok);
}

#[test]
fn disk_errors_escalate_with_their_count() {
    assert_eq!(
        disk_io_check(&findings(3, 0, 0, 0)).verdict(),
        Verdict::Warning
    );
    assert_eq!(
        disk_io_check(&findings(25, 0, 0, 0)).verdict(),
        Verdict::Critical
    );
}

#[test]
fn soft_nvme_errors_are_named_but_do_not_fail_the_check() {
    let check = disk_io_check(&findings(0, 150, 0, 0));
    assert_eq!(check.verdict(), Verdict::Ok);
    assert!(check.reason().unwrap().contains("150 command completion"));
}

#[test]
fn a_log_that_could_not_be_read_is_unavailable_with_its_reason() {
    let check = disk_io_check(&Err("Reading the unified log timed out.".into()));
    assert_eq!(check.verdict(), Verdict::Unavailable);
    assert_eq!(check.reason(), Some("Reading the unified log timed out."));
}

#[test]
fn a_machine_check_exception_since_boot_is_critical() {
    let check = machine_check(&findings(0, 0, 0, 0), Some(2));
    assert_eq!(check.verdict(), Verdict::Critical);
}

#[test]
fn log_events_decide_when_no_exception_was_counted() {
    assert_eq!(
        machine_check(&findings(0, 0, 0, 1), Some(0)).verdict(),
        Verdict::Critical
    );
    assert_eq!(
        machine_check(&findings(0, 0, 4, 0), Some(0)).verdict(),
        Verdict::Warning
    );
    assert_eq!(
        machine_check(&findings(0, 0, 0, 0), Some(0)).verdict(),
        Verdict::Ok
    );
    assert_eq!(
        machine_check(&findings(0, 0, 0, 0), None).verdict(),
        Verdict::Ok
    );
}

#[test]
fn without_a_counter_and_without_a_log_the_check_is_unavailable() {
    let check = machine_check(&Err("not readable".into()), None);
    assert_eq!(check.verdict(), Verdict::Unavailable);
}

#[test]
fn a_zero_counter_with_an_unreadable_log_passes_and_says_what_is_missing() {
    let check = machine_check(&Err("not readable".into()), Some(0));
    assert_eq!(check.verdict(), Verdict::Ok);
    assert!(check.reason().unwrap().contains("not readable"));
}

#[test]
fn the_machine_check_row_of_proc_interrupts_is_summed() {
    let table = "           CPU0       CPU1\n  0:         10          0   IO-APIC   2-edge      timer\nMCE:          0          2   Machine check exceptions\nMCP:         14         14   Machine check polls\n";
    assert_eq!(mce_exceptions(table), Some(2));
    assert_eq!(mce_exceptions("  0:  1  2  timer\n"), None);
}

#[test]
fn errors_of_an_external_drive_name_it_and_say_what_to_do() {
    let scan = Ok(Findings {
        disk_io_errors: 7,
        external_drives: vec!["EXAMPLE-SSD".to_owned()],
        ..Findings::default()
    });
    let check = serde_json::to_value(disk_io_check(&scan)).unwrap();
    let reason = check["reason"].as_str().unwrap();
    assert!(reason.contains("on the external drive(s) EXAMPLE-SSD."));
    assert!(reason.contains("Back up the drive"));
}
