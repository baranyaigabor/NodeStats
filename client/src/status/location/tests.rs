use super::*;
use crate::status::{Snapshot, Source, StatusWriter};
use std::{ffi::OsString, fs};

const EPOCH: OffsetDateTime = OffsetDateTime::UNIX_EPOCH;

fn after(seconds: i64) -> OffsetDateTime {
    EPOCH + time::Duration::seconds(seconds)
}

fn snapshot(cpu: f64) -> Snapshot {
    Snapshot {
        cpu: Some(cpu),
        ..Snapshot::from_observations(
            std::iter::empty(),
            Source::Run,
            std::time::Duration::from_secs(1),
            EPOCH,
        )
    }
}

fn publish(directory: &Path, cpu: f64) {
    StatusWriter::new(directory.to_path_buf(), true).publish(&snapshot(cpu));
}

struct Places {
    _root: tempfile::TempDir,
    state: PathBuf,
    system: PathBuf,
}

impl Places {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        let state = root.path().join("state");
        let system = root.path().join("system");
        Self {
            _root: root,
            state,
            system,
        }
    }

    fn found(&self, now: OffsetDateTime) -> Found {
        discover(&candidates(Some(&self.state), &self.system), now)
    }
}

fn cpu_of(found: &Found) -> Option<f64> {
    match &found.cache {
        Cache::Fresh(snapshot) | Cache::Stale(snapshot) => snapshot.cpu,
        Cache::Missing | Cache::Corrupt(_) => None,
    }
}

#[test]
fn the_system_location_follows_the_contract_on_every_platform() {
    assert_eq!(
        system_directory(Platform::Linux, None),
        Path::new("/run/nodestats")
    );
    assert_eq!(
        system_directory(Platform::Macos, None),
        Path::new("/var/run/nodestats")
    );
    let program_data = OsString::from("D:\\Data");
    assert_eq!(
        system_directory(Platform::Windows, Some(program_data.as_os_str())),
        Path::new("D:\\Data").join("NodeStats").join("status")
    );
}

#[test]
fn windows_falls_back_to_the_default_program_data_directory() {
    let expected = Path::new(r"C:\ProgramData")
        .join("NodeStats")
        .join("status");
    assert_eq!(system_directory(Platform::Windows, None), expected);
    assert_eq!(
        system_directory(Platform::Windows, Some(OsStr::new(""))),
        expected
    );
}

#[test]
fn the_system_location_only_ever_changes_with_the_platform_not_with_the_environment() {
    for platform in [Platform::Linux, Platform::Macos] {
        assert_eq!(
            system_directory(platform, Some(OsStr::new("/tmp/elsewhere"))),
            system_directory(platform, None)
        );
    }
}

#[test]
fn the_state_directory_is_looked_into_before_the_system_location() {
    let order = candidates(Some(Path::new("/state")), Path::new("/run/nodestats"));
    assert_eq!(
        order,
        [
            Candidate {
                location: Location::State,
                directory: PathBuf::from("/state")
            },
            Candidate {
                location: Location::System,
                directory: PathBuf::from("/run/nodestats")
            },
        ]
    );
    let only_system = candidates(None, Path::new("/run/nodestats"));
    assert_eq!(only_system.len(), 1);
    assert_eq!(only_system[0].location, Location::System);
}

#[test]
fn a_user_level_agent_is_found_in_its_state_directory() {
    let places = Places::new();
    publish(&places.state, 11.);
    let found = places.found(after(1));
    assert_eq!(found.location, Some(Location::State));
    assert_eq!(cpu_of(&found), Some(11.));
}

#[test]
fn a_system_service_is_found_when_the_state_directory_holds_nothing() {
    let places = Places::new();
    publish(&places.system, 22.);
    let found = places.found(after(1));
    assert_eq!(found.location, Some(Location::System));
    assert_eq!(cpu_of(&found), Some(22.));
}

#[test]
fn the_state_directory_wins_when_both_caches_are_fresh() {
    let places = Places::new();
    publish(&places.state, 11.);
    publish(&places.system, 22.);
    let found = places.found(after(1));
    assert_eq!(found.location, Some(Location::State));
    assert_eq!(cpu_of(&found), Some(11.));
}

#[test]
fn a_fresh_system_cache_beats_a_stale_leftover_in_the_state_directory() {
    let places = Places::new();
    publish(&places.state, 11.);
    let now = after(100);
    let mut fresh = snapshot(22.);
    fresh.updated_at = now;
    StatusWriter::new(places.system.clone(), true).publish(&fresh);
    let found = places.found(now);
    assert_eq!(found.location, Some(Location::System));
    assert!(matches!(found.cache, Cache::Fresh(_)));
}

#[test]
fn a_stale_state_cache_is_reported_when_nothing_fresher_exists() {
    let places = Places::new();
    publish(&places.state, 11.);
    let found = places.found(after(1_000));
    assert_eq!(found.location, Some(Location::State));
    assert!(matches!(found.cache, Cache::Stale(_)));
}

#[test]
fn an_unusable_cache_is_reported_only_when_nothing_better_exists() {
    let places = Places::new();
    fs::create_dir_all(&places.state).unwrap();
    fs::write(places.state.join(super::super::STATUS_FILE), b"not json").unwrap();
    let found = places.found(after(1));
    assert_eq!(found.location, Some(Location::State));
    assert!(matches!(found.cache, Cache::Corrupt(_)));

    publish(&places.system, 22.);
    let found = places.found(after(1));
    assert_eq!(found.location, Some(Location::System));
    assert!(matches!(found.cache, Cache::Fresh(_)));
}

#[test]
fn nothing_found_is_missing_and_lists_every_searched_directory() {
    let places = Places::new();
    let found = places.found(after(1));
    assert_eq!(found.cache, Cache::Missing);
    assert_eq!(found.location, None);
    assert_eq!(found.searched, [places.state, places.system]);
}

#[test]
fn a_reader_without_a_state_directory_still_finds_the_system_service() {
    let places = Places::new();
    publish(&places.system, 22.);
    let found = discover(&candidates(None, &places.system), after(1));
    assert_eq!(found.location, Some(Location::System));
    assert_eq!(found.searched, [places.system]);
}
