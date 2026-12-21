use super::*;
use crate::{
    Cli, Cmd,
    benchmark::{
        model::{IoMode, Limits},
        store::validate_run_id,
        tests::{ok_case, report},
    },
};
use clap::Parser;

fn parse(arguments: &[&str]) -> Result<BenchmarkArgs, clap::Error> {
    let mut full = vec!["nodestats", "benchmark"];
    full.extend_from_slice(arguments);
    match Cli::try_parse_from(full)?.command {
        Cmd::Benchmark(args) => Ok(args),
        _ => panic!("expected the benchmark command"),
    }
}

fn run_args(arguments: &[&str]) -> RunArgs {
    match parse(arguments).unwrap().action {
        Action::Run(run) => run,
        Action::Compare(_) => panic!("expected the run action"),
    }
}

fn limits() -> Limits {
    Limits::for_host(4, 8 << 30)
}

#[test]
fn the_run_command_takes_json_cases_limits_and_an_id() {
    let run = run_args(&[
        "run",
        "--json",
        "--cases",
        "cpu,disk",
        "--threads",
        "2",
        "--memory-mib",
        "64",
        "--disk-mib",
        "32",
        "--max-seconds",
        "30",
        "--run-id",
        "nightly-1",
    ]);
    assert!(run.json);
    assert_eq!(run.cases, [CaseKind::Cpu, CaseKind::Disk]);
    assert_eq!(run.max_seconds, Some(30));
    assert_eq!(run.run_id.as_deref(), Some("nightly-1"));
    let settings = settings_from(&run, Settings::standard(&limits()));
    assert_eq!(settings.cases, [CaseKind::Cpu, CaseKind::Disk]);
    assert_eq!(settings.threads, 2);
    assert_eq!(settings.memory_bytes, 64 * MIB);
    assert_eq!(settings.disk_bytes, 32 * MIB);
}

#[test]
fn without_options_the_standard_settings_apply() {
    let run = run_args(&["run"]);
    let standard = Settings::standard(&limits());
    assert_eq!(settings_from(&run, standard.clone()), standard);
}

#[test]
fn the_standard_settings_fit_the_limits_of_a_normal_host() {
    let limits = limits();
    assert_eq!(Settings::standard(&limits).validate(&limits), Ok(()));
}

#[test]
fn an_unknown_test_or_a_zero_time_limit_is_refused_by_the_parser() {
    assert!(parse(&["run", "--cases", "network"]).is_err());
    assert!(parse(&["run", "--max-seconds", "0"]).is_err());
    assert!(parse(&["run", "--max-seconds", "99999"]).is_err());
}

#[test]
fn generated_run_ids_are_valid() {
    assert_eq!(validate_run_id(&generated_run_id()), Ok(()));
}

#[test]
fn the_text_report_lists_every_metric_and_the_io_mode() {
    let mut finished = report(
        "text",
        "2026-12-14T10:00:00Z",
        vec![
            ok_case(CaseKind::Cpu, &[("singleThread", 12.5)], None),
            ok_case(
                CaseKind::Disk,
                &[("sequentialWrite", 300.0)],
                Some(IoMode {
                    direct_io: false,
                    method: "buffered".to_owned(),
                    fallback_reason: Some("not supported".to_owned()),
                }),
            ),
        ],
    );
    finished.cases[0].reason = None;
    let text = render_report(&finished, true);
    assert!(
        text.contains("Benchmark text (standard mode, test version 1): Completed, stored result")
    );
    assert!(text.contains("singleThread: 12.5 MiB/s"));
    assert!(text.contains("I/O mode: buffered (not supported)"));
}

#[test]
fn a_comparison_prints_ratios_and_exclusions() {
    let comparison = Comparison {
        test_version: "1".to_owned(),
        base_run_id: "a".to_owned(),
        candidate_run_id: "b".to_owned(),
        changes: vec![compare::Change {
            case: CaseKind::Cpu,
            metric: "singleThread".to_owned(),
            unit: "Mops/s".to_owned(),
            base: 100.0,
            candidate: 150.0,
            ratio: 1.5,
        }],
        excluded: vec![compare::Excluded {
            case: CaseKind::Disk,
            reason: "the I/O mode differs between the runs".to_owned(),
        }],
    };
    let text = render_comparison(&comparison);
    assert!(text.contains("b compared with a (test version 1)"));
    assert!(text.contains("cpu singleThread: 100.0 -> 150.0 Mops/s (x1.50)"));
    assert!(text.contains("disk excluded"));
}

#[test]
fn stored_results_compare_through_the_command() {
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    for (run_id, value) in [("before", 100.0), ("after", 125.0)] {
        let cases = vec![ok_case(CaseKind::Cpu, &[("singleThread", value)], None)];
        store
            .save(&report(run_id, "2026-12-14T10:00:00Z", cases))
            .unwrap();
    }
    let directory = state.path().to_str().unwrap();
    let args = parse(&[
        "compare",
        "before",
        "after",
        "--json",
        "--state-dir",
        directory,
    ])
    .unwrap();
    assert!(execute(args).is_ok());
    let missing = parse(&["compare", "before", "ghost", "--state-dir", directory]).unwrap();
    let error = execute(missing).unwrap_err().to_string();
    assert!(error.contains("ghost"), "{error}");
}

#[test]
fn comparing_results_of_different_versions_is_an_error() {
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    let cases = vec![ok_case(CaseKind::Cpu, &[("singleThread", 1.0)], None)];
    store
        .save(&report("old", "2026-12-14T10:00:00Z", cases.clone()))
        .unwrap();
    let mut newer = report("new", "2026-12-14T10:00:01Z", cases);
    newer.test_version = "2".to_owned();
    store.save(&newer).unwrap();
    let directory = state.path().to_str().unwrap();
    let args = parse(&["compare", "old", "new", "--state-dir", directory]).unwrap();
    assert!(
        execute(args)
            .unwrap_err()
            .to_string()
            .contains("different test versions")
    );
}
