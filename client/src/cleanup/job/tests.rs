use super::*;
use crate::{
    cleanup::{
        engine::{Selection, Totals},
        model::ResourceKind,
    },
    config::CONFIG_FILE,
    engines::{EngineState, FixedReachability},
    policy::{self, EntryPoint, Flags, Freshness, PolicyHandle},
};
use std::{fs, sync::Arc, time::Duration};

fn request() -> Request {
    Request {
        items: vec![Selection {
            id: "docker/local/_/volume/v".to_owned(),
            kind: ResourceKind::Volume,
            name: "v".to_owned(),
            instance: "v".to_owned(),
        }],
        dry_run: false,
    }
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

fn policy_with(config: &str) -> (tempfile::TempDir, Arc<PolicyHandle>) {
    let (dir, handle) = policy::testing::handle(EntryPoint::Host, Flags::default());
    fs::write(dir.path().join(CONFIG_FILE), config).unwrap();
    handle.fresh();
    (dir, handle)
}

fn refusal(result: Result<Outcome, Refusal>) -> Denial {
    match result {
        Err(Refusal::Denied(denial)) => denial,
        other => panic!("expected a denial, got {other:?}"),
    }
}

#[test]
fn nothing_runs_without_the_cleanup_capability() {
    let (_dir, handle) = policy_with("");
    let reachable = FixedReachability(EngineState::Available);
    let cancel = AtomicBool::new(false);
    let denial = refusal(execute(
        &authority(&handle, &reachable),
        &request(),
        None,
        &cancel,
    ));
    assert_eq!(denial, Denial::NotGranted(Capability::Cleanup));
}

#[test]
fn docker_objects_also_need_the_docker_control_capability() {
    let (_dir, handle) = policy_with("allow_cleanup = true\n");
    let reachable = FixedReachability(EngineState::Available);
    let cancel = AtomicBool::new(false);
    let denial = refusal(execute(
        &authority(&handle, &reachable),
        &request(),
        None,
        &cancel,
    ));
    assert_eq!(denial, Denial::NotGranted(Capability::DockerControl));
}

#[test]
fn an_unreachable_docker_engine_stops_the_job_before_it_starts() {
    let (_dir, handle) = policy_with(
        "allow_cleanup = true\nallow_workload_management = true\nallow_docker_control = true\n",
    );
    let unreachable = FixedReachability(EngineState::Unavailable);
    let cancel = AtomicBool::new(false);
    let denial = refusal(execute(
        &authority(&handle, &unreachable),
        &request(),
        None,
        &cancel,
    ));
    assert_eq!(
        denial,
        Denial::EngineUnreachable(EngineKind::Docker, EngineState::Unavailable)
    );
}

#[test]
fn read_only_mode_and_expiry_block_the_job() {
    let (_dir, read_only) = policy_with("allow_cleanup = true\nread_only = true\n");
    let reachable = FixedReachability(EngineState::Available);
    let cancel = AtomicBool::new(false);
    assert_eq!(
        refusal(execute(
            &authority(&read_only, &reachable),
            &request(),
            None,
            &cancel
        )),
        Denial::ReadOnly(Capability::Cleanup)
    );

    let (_dir, granted) = policy_with("allow_cleanup = true\n");
    let past = OffsetDateTime::UNIX_EPOCH;
    assert_eq!(
        refusal(execute(
            &authority(&granted, &reachable),
            &request(),
            Some(past),
            &cancel
        )),
        Denial::Expired
    );
}

#[test]
fn a_retry_is_authorized_again() {
    let (_dir, handle) = policy_with("");
    let reachable = FixedReachability(EngineState::Available);
    let cancel = AtomicBool::new(false);
    let previous = Outcome {
        dry_run: false,
        results: Vec::new(),
        totals: Totals::default(),
    };
    let result = retry(
        &authority(&handle, &reachable),
        &request(),
        &previous,
        None,
        &cancel,
    );
    assert_eq!(refusal(result), Denial::NotGranted(Capability::Cleanup));
}

#[test]
fn a_refusal_explains_itself() {
    assert!(
        Refusal::Invalid(RequestError::Empty)
            .to_string()
            .contains("no item")
    );
    assert!(
        Refusal::Denied(Denial::NotGranted(Capability::Cleanup))
            .to_string()
            .contains("cleanup")
    );
    assert!(
        Refusal::Engine(Access::Denied)
            .to_string()
            .contains("Denied")
    );
}
