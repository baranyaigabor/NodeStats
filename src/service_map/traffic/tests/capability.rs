use super::Fixed;
use crate::{
    config::{self, CONFIG_FILE, ConfigState, FileConfig},
    engine_access::Access,
    policy::{Capability, EntryPoint, Flags, Policy, testing},
    sections::{Delivery, SectionProvider},
    service_map::{
        tests::docker_sources,
        traffic::{Traffic, model::Reading},
    },
};
use std::{fs, time::Duration};
use time::OffsetDateTime;

fn resolved(entry: EntryPoint, file: &ConfigState, env: &Result<FileConfig, String>) -> Policy {
    Policy::resolve(entry, file, env, Flags::default())
}

fn no_env() -> Result<FileConfig, String> {
    Ok(FileConfig::default())
}

#[test]
fn the_capability_is_named_trafficsummary_and_only_reads() {
    assert_eq!(Capability::TrafficSummary.name(), "trafficSummary");
    assert!(!Capability::TrafficSummary.is_write());
}

#[test]
fn it_is_off_by_default_for_every_entry_point() {
    for entry in [EntryPoint::Host, EntryPoint::DesktopLocal] {
        let policy = resolved(entry, &ConfigState::Missing, &no_env());
        assert!(!policy.allows(Capability::TrafficSummary), "{entry:?}");
    }
}

#[test]
fn the_configuration_file_turns_it_on_and_off() {
    let on = config::parse("allow_traffic_summary = true\n");
    assert!(resolved(EntryPoint::Host, &on, &no_env()).allows(Capability::TrafficSummary));
    let off = config::parse("allow_traffic_summary = false\n");
    assert!(
        !resolved(EntryPoint::DesktopLocal, &off, &no_env()).allows(Capability::TrafficSummary)
    );
}

#[test]
fn the_environment_turns_it_on() {
    let env = FileConfig::from_env(&|name| {
        (name == "NODESTATS_ALLOW_TRAFFIC_SUMMARY").then(|| "true".to_owned())
    });
    let policy = resolved(EntryPoint::Host, &ConfigState::Missing, &env);
    assert!(policy.allows(Capability::TrafficSummary));
}

#[test]
fn read_only_mode_leaves_a_granted_read_alone() {
    let file = config::parse("read_only = true\nallow_traffic_summary = true\n");
    let policy = resolved(EntryPoint::Host, &file, &no_env());
    assert!(policy.read_only());
    assert!(policy.allows(Capability::TrafficSummary));
}

#[test]
fn a_broken_configuration_does_not_grant_it() {
    let file = config::parse("allow_traffic_summary = \"yes\"\n");
    let policy = resolved(EntryPoint::Host, &file, &no_env());
    assert!(!policy.allows(Capability::TrafficSummary));
}

fn provider_over(
    policy: std::sync::Arc<crate::policy::PolicyHandle>,
) -> crate::service_map::ServiceMap {
    let traffic = Traffic::with_source(
        Box::new(Fixed::attributing(Ok(Reading {
            host_connections: 3,
            ..Reading::default()
        }))),
        OffsetDateTime::now_utc,
    );
    crate::service_map::ServiceMap::with_traffic(policy, traffic)
}

#[test]
fn the_section_follows_the_live_grant_and_revoking_it_stops_the_summary() {
    let (dir, policy) = testing::handle(EntryPoint::Host, Flags::default());
    let provider = provider_over(policy.clone());
    let sources = docker_sources();
    assert!(provider.assemble(&sources).traffic.is_none());

    let config = dir.path().join(CONFIG_FILE);
    fs::write(&config, "allow_traffic_summary = true\n").unwrap();
    policy.fresh();
    let granted = provider.assemble(&sources);
    assert_eq!(granted.traffic_access, Access::Available);
    assert_eq!(granted.traffic.unwrap().connections, 3);

    fs::write(&config, "allow_traffic_summary = false\n").unwrap();
    policy.fresh();
    let revoked = provider.assemble(&sources);
    assert_eq!(revoked.traffic_access, Access::Unsupported);
    assert!(revoked.traffic.is_none());
}

#[test]
fn the_traffic_window_is_not_a_change_of_the_section() {
    let (_dir, policy) = testing::handle(EntryPoint::Host, Flags::default());
    let provider = provider_over(policy);
    assert_eq!(
        provider.delivery(),
        Delivery::OnChange {
            ignore: &["trafficWindow"],
            refresh: Duration::from_secs(900),
        }
    );
}
