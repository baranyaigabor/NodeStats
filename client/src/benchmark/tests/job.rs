use super::{limits, plenty_of_space, tiny_settings};
use crate::{
    benchmark::{
        control::Cancel,
        job::{Refusal, execute},
        runner::Runner,
        store::Store,
    },
    config::CONFIG_FILE,
    engines::{EngineState, FixedReachability},
    policy::{self, Authority, Capability, Denial, EntryPoint, Flags, Freshness, PolicyHandle},
};
use std::{fs, sync::Arc, time::Duration};
use time::OffsetDateTime;

fn policy_with(config: &str) -> (tempfile::TempDir, Arc<PolicyHandle>) {
    let (dir, handle) = policy::testing::handle(EntryPoint::Host, Flags::default());
    fs::write(dir.path().join(CONFIG_FILE), config).unwrap();
    handle.fresh();
    (dir, handle)
}

fn authority<'a>(policy: &'a PolicyHandle, reachability: &'a FixedReachability) -> Authority<'a> {
    Authority {
        policy,
        reachability,
        freshness: Freshness {
            state_age: Duration::ZERO,
            max_state_age: Duration::from_secs(5),
        },
    }
}

fn denial_of(config: &str, expires_at: Option<OffsetDateTime>) -> Denial {
    let (_policy_dir, handle) = policy_with(config);
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    let space = plenty_of_space();
    let runner = Runner::new(&store, &space, limits());
    let reachable = FixedReachability(EngineState::Available);
    let outcome = execute(
        &authority(&handle, &reachable),
        &runner,
        "remote",
        tiny_settings(),
        expires_at,
        &Cancel::default(),
    );
    assert_eq!(store.load("remote"), None);
    match outcome {
        Err(Refusal::Denied(denial)) => denial,
        other => panic!("expected a denial, got {other:?}"),
    }
}

#[test]
fn nothing_runs_without_the_benchmark_capability() {
    assert_eq!(
        denial_of("", None),
        Denial::NotGranted(Capability::Benchmark)
    );
}

#[test]
fn read_only_mode_blocks_the_benchmark() {
    assert_eq!(
        denial_of("allow_benchmark = true\nread_only = true\n", None),
        Denial::ReadOnly(Capability::Benchmark)
    );
}

#[test]
fn an_expired_command_does_not_run() {
    assert_eq!(
        denial_of("allow_benchmark = true\n", Some(OffsetDateTime::UNIX_EPOCH)),
        Denial::Expired
    );
}

#[test]
fn a_granted_benchmark_runs_and_a_repeat_is_idempotent() {
    let (_policy_dir, handle) = policy_with("allow_benchmark = true\n");
    let state = tempfile::tempdir().unwrap();
    let store = Store::new(state.path());
    let space = plenty_of_space();
    let runner = Runner::new(&store, &space, limits());
    let reachable = FixedReachability(EngineState::Available);
    let authority = authority(&handle, &reachable);
    let first = execute(
        &authority,
        &runner,
        "granted",
        tiny_settings(),
        None,
        &Cancel::default(),
    )
    .unwrap();
    let second = execute(
        &authority,
        &runner,
        "granted",
        tiny_settings(),
        None,
        &Cancel::default(),
    )
    .unwrap();
    assert!(!first.replayed);
    assert!(second.replayed);
    assert_eq!(first.report, second.report);
}

#[test]
fn a_refusal_explains_itself() {
    let denied = Refusal::Denied(Denial::NotGranted(Capability::Benchmark));
    assert!(denied.to_string().contains("benchmark"));
    let busy = Refusal::Run(crate::benchmark::runner::RunError::Busy);
    assert!(busy.to_string().contains("in progress"));
}
