use super::*;
use std::collections::BTreeSet;

const EPOCH: OffsetDateTime = OffsetDateTime::UNIX_EPOCH;

fn after(seconds: i64) -> OffsetDateTime {
    EPOCH + time::Duration::seconds(seconds)
}

fn snapshot() -> Snapshot {
    Snapshot {
        version: STATUS_VERSION,
        source: Source::Run,
        agent_version: "0.2.5".into(),
        updated_at: EPOCH,
        interval_ms: 1_000,
        cpu: Some(12.34),
        ram: Some(41.2),
        gpu: Some(5.),
        net_down: Some(1_500.),
        net_up: Some(250_000.),
        power_watts: Some(12.5),
        power_label: Some("Package".into()),
        temperature: Some(55.),
        temperature_label: Some("CPU die".into()),
    }
}

fn publish(directory: &Path, snapshot: &Snapshot) {
    StatusWriter::new(directory.to_path_buf(), true).publish(snapshot);
}

fn found(cache: &Cache, location: Option<Location>) -> Found {
    Found {
        cache: cache.clone(),
        location,
        searched: vec![PathBuf::from("/state")],
    }
}

fn rendered(cache: &Cache, now: OffsetDateTime) -> (serde_json::Value, u8) {
    let (output, code) = render(&found(cache, None), now);
    (serde_json::to_value(output).unwrap(), code)
}

fn keys(value: &serde_json::Value) -> BTreeSet<&str> {
    value
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect()
}

fn observation<'a>(
    key: &'a str,
    group: &'a str,
    unit: &'a str,
    label: &'a str,
    value: f64,
) -> Observation<'a> {
    Observation {
        key,
        label,
        group,
        unit,
        value,
    }
}

#[test]
fn a_fresh_cache_renders_the_waybar_fields_and_the_machine_values() {
    let directory = tempfile::tempdir().unwrap();
    publish(directory.path(), &snapshot());
    let cache = load(directory.path(), after(1));
    let (json, code) = rendered(&cache, after(1));
    assert_eq!(code, EXIT_FRESH);
    assert_eq!(json["text"], "CPU 12% RAM 41%");
    assert_eq!(json["class"], "ok");
    assert_eq!(json["state"], "fresh");
    assert_eq!(json["stale"], false);
    assert_eq!(json["cpu"], 12.34);
    assert_eq!(json["ram"], 41.2);
    assert_eq!(json["gpu"], 5.0);
    assert_eq!(
        json["net"],
        serde_json::json!({"down": 1500.0, "up": 250000.0})
    );
    assert_eq!(
        json["power"],
        serde_json::json!({"watts": 12.5, "label": "Package"})
    );
    assert_eq!(json["temperature"], 55.0);
    assert_eq!(json["updatedAt"], "1970-01-01T00:00:00Z");
    let tooltip = json["tooltip"].as_str().unwrap();
    assert!(tooltip.contains("CPU 12.3%"));
    assert!(tooltip.contains("Network down 1.5 kB/s up 250.0 kB/s"));
    assert!(tooltip.contains("Power 12.5 W (Package)"));
    assert!(tooltip.contains("Temperature 55 °C (CPU die)"));
    assert!(tooltip.ends_with("Updated 1 s ago"));
}

#[test]
fn the_output_field_set_is_the_waybar_triple_plus_the_machine_part() {
    let (json, _) = rendered(&Cache::Fresh(snapshot()), after(1));
    let expected = [
        "text",
        "tooltip",
        "class",
        "state",
        "stale",
        "updatedAt",
        "cpu",
        "gpu",
        "ram",
        "net",
        "power",
        "temperature",
    ];
    assert_eq!(keys(&json), expected.into_iter().collect());
}

#[test]
fn absent_readings_are_left_out_instead_of_being_reported_as_zero() {
    let bare = Snapshot {
        gpu: None,
        net_down: None,
        net_up: None,
        power_watts: None,
        power_label: None,
        temperature: None,
        temperature_label: None,
        ..snapshot()
    };
    let (json, _) = rendered(&Cache::Fresh(bare), after(1));
    for field in ["gpu", "net", "power", "temperature"] {
        assert!(json.get(field).is_none(), "{field} must be absent");
    }
    assert_eq!(json["cpu"], 12.34);
}

#[test]
fn load_and_temperature_decide_between_ok_warning_and_critical() {
    let class_of = |cpu: f64, ram: f64, temperature: f64| {
        let snapshot = Snapshot {
            cpu: Some(cpu),
            ram: Some(ram),
            temperature: Some(temperature),
            ..snapshot()
        };
        rendered(&Cache::Fresh(snapshot), after(1)).0["class"].clone()
    };
    assert_eq!(class_of(10., 10., 40.), "ok");
    assert_eq!(class_of(75., 10., 40.), "warning");
    assert_eq!(class_of(10., 85., 40.), "warning");
    assert_eq!(class_of(10., 10., 80.), "warning");
    assert_eq!(class_of(90., 10., 40.), "critical");
    assert_eq!(class_of(10., 95., 40.), "critical");
    assert_eq!(class_of(10., 10., 90.), "critical");
    assert_eq!(class_of(95., 86., 81.), "critical");
}

#[test]
fn a_cache_older_than_three_intervals_is_stale_with_its_last_values() {
    let directory = tempfile::tempdir().unwrap();
    publish(directory.path(), &snapshot());
    assert!(matches!(load(directory.path(), after(10)), Cache::Fresh(_)));
    let cache = load(directory.path(), after(11));
    assert!(matches!(cache, Cache::Stale(_)));
    let (json, code) = rendered(&cache, after(60));
    assert_eq!(code, EXIT_STALE);
    assert_eq!(json["class"], "stale");
    assert_eq!(json["state"], "stale");
    assert_eq!(json["stale"], true);
    assert_eq!(json["text"], "CPU 12% RAM 41% (stale)");
    assert_eq!(json["cpu"], 12.34);
    assert_eq!(json["updatedAt"], "1970-01-01T00:00:00Z");
    assert!(
        json["tooltip"]
            .as_str()
            .unwrap()
            .ends_with("Updated 60 s ago")
    );
}

#[test]
fn the_stale_limit_follows_the_reporting_interval() {
    let slow = Snapshot {
        interval_ms: 30_000,
        ..snapshot()
    };
    assert!(matches!(classify(slow.clone(), after(90)), Cache::Fresh(_)));
    assert!(matches!(classify(slow, after(91)), Cache::Stale(_)));
    let fast = Snapshot {
        interval_ms: 100,
        ..snapshot()
    };
    assert!(matches!(classify(fast.clone(), after(10)), Cache::Fresh(_)));
    assert!(matches!(classify(fast, after(11)), Cache::Stale(_)));
}

#[test]
fn a_timestamp_from_the_future_is_stale_but_small_clock_skew_is_tolerated() {
    let future = Snapshot {
        updated_at: after(100),
        ..snapshot()
    };
    assert!(matches!(
        classify(future.clone(), after(94)),
        Cache::Stale(_)
    ));
    assert!(matches!(classify(future, after(96)), Cache::Fresh(_)));
}

#[test]
fn a_missing_cache_is_offline_with_exit_code_four() {
    let directory = tempfile::tempdir().unwrap();
    let cache = load(directory.path(), after(1));
    assert_eq!(cache, Cache::Missing);
    let (json, code) = rendered(&cache, after(1));
    assert_eq!(code, EXIT_MISSING);
    assert_eq!(json["class"], "offline");
    assert_eq!(json["text"], "offline");
    assert_eq!(json["state"], "missing");
    assert_eq!(json["stale"], false);
    assert_eq!(
        keys(&json),
        ["text", "tooltip", "class", "state", "stale"]
            .into_iter()
            .collect()
    );
    assert!(json["tooltip"].as_str().unwrap().contains("/state"));
}

#[test]
fn a_missing_state_directory_is_the_same_as_a_missing_cache() {
    let directory = tempfile::tempdir().unwrap();
    assert_eq!(
        load(&directory.path().join("absent"), after(1)),
        Cache::Missing
    );
}

fn corrupt_reason(bytes: &[u8]) -> String {
    let directory = tempfile::tempdir().unwrap();
    fs::write(status_path(directory.path()), bytes).unwrap();
    match load(directory.path(), after(1)) {
        Cache::Corrupt(reason) => reason,
        other => panic!("expected a corrupt cache, got {other:?}"),
    }
}

#[test]
fn garbage_truncated_and_empty_files_are_corrupt() {
    assert!(corrupt_reason(b"not json").contains("malformed"));
    assert!(corrupt_reason(b"").contains("malformed"));
    let valid = serde_json::to_vec(&snapshot()).unwrap();
    assert!(corrupt_reason(&valid[..valid.len() / 2]).contains("malformed"));
}

#[test]
fn an_unknown_version_and_out_of_range_values_are_corrupt() {
    let mut future = serde_json::to_value(snapshot()).unwrap();
    future["version"] = 2.into();
    assert!(corrupt_reason(future.to_string().as_bytes()).contains("version 2"));
    let mut impossible = serde_json::to_value(snapshot()).unwrap();
    impossible["cpu"] = 250.into();
    assert!(corrupt_reason(impossible.to_string().as_bytes()).contains("cpu"));
    let mut negative = serde_json::to_value(snapshot()).unwrap();
    negative["netDown"] = (-1).into();
    assert!(corrupt_reason(negative.to_string().as_bytes()).contains("net_down"));
}

#[test]
fn an_oversized_file_is_rejected_without_reading_it_whole() {
    let oversized = vec![b' '; (MAX_STATUS_BYTES as usize) * 4];
    assert!(corrupt_reason(&oversized).contains("size bound"));
}

#[test]
fn a_directory_in_place_of_the_cache_is_corrupt() {
    let directory = tempfile::tempdir().unwrap();
    fs::create_dir(status_path(directory.path())).unwrap();
    assert!(matches!(
        load(directory.path(), after(1)),
        Cache::Corrupt(_)
    ));
}

#[cfg(unix)]
#[test]
fn a_symlinked_cache_is_never_followed() {
    let directory = tempfile::tempdir().unwrap();
    let target = directory.path().join("elsewhere.json");
    fs::write(&target, serde_json::to_vec(&snapshot()).unwrap()).unwrap();
    std::os::unix::fs::symlink(&target, status_path(directory.path())).unwrap();
    assert!(matches!(
        load(directory.path(), after(1)),
        Cache::Corrupt(_)
    ));
}

#[test]
fn a_corrupt_cache_is_offline_with_exit_code_five_and_an_escaped_reason() {
    let (json, code) = rendered(&Cache::Corrupt("bad <b> & worse".into()), after(1));
    assert_eq!(code, EXIT_CORRUPT);
    assert_eq!(json["class"], "offline");
    assert_eq!(json["state"], "corrupt");
    assert_eq!(
        json["tooltip"],
        "The status cache cannot be used: bad &lt;b&gt; &amp; worse."
    );
}

#[test]
fn exit_zero_always_succeeds() {
    for code in [EXIT_FRESH, EXIT_STALE, EXIT_MISSING, EXIT_CORRUPT] {
        assert_eq!(exit_status(code, true), 0);
        assert_eq!(exit_status(code, false), code);
    }
}

#[test]
fn labels_in_the_tooltip_cannot_inject_markup() {
    let hostile = Snapshot {
        power_label: Some("<span>x</span> & y".into()),
        ..snapshot()
    };
    let (json, _) = rendered(&Cache::Fresh(hostile), after(1));
    let tooltip = json["tooltip"].as_str().unwrap();
    assert!(tooltip.contains("&lt;span&gt;x&lt;/span&gt; &amp; y"));
    assert!(!tooltip.contains("<span>"));
}

#[test]
fn publishing_replaces_the_cache_atomically_and_leaves_no_temporary_files() {
    let directory = tempfile::tempdir().unwrap();
    let mut writer = StatusWriter::new(directory.path().to_path_buf(), true);
    for step in 0..20 {
        writer.publish(&Snapshot {
            cpu: Some(f64::from(step)),
            ..snapshot()
        });
        assert!(matches!(load(directory.path(), after(1)), Cache::Fresh(_)));
    }
    let entries: Vec<_> = fs::read_dir(directory.path())
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect();
    assert_eq!(entries, [std::ffi::OsString::from(STATUS_FILE)]);
    let size = fs::metadata(status_path(directory.path())).unwrap().len();
    assert!(size <= MAX_STATUS_BYTES);
    let Cache::Fresh(latest) = load(directory.path(), after(1)) else {
        panic!("the cache must be fresh");
    };
    assert_eq!(latest.cpu, Some(19.));
}

#[cfg(unix)]
#[test]
fn the_cache_is_readable_by_its_owner_only() {
    use std::os::unix::fs::PermissionsExt;
    let directory = tempfile::tempdir().unwrap();
    publish(directory.path(), &snapshot());
    let mode = fs::metadata(status_path(directory.path()))
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(mode & 0o777, 0o600);
}

#[test]
fn a_writer_without_permission_to_create_the_directory_stays_silent_and_idle() {
    let parent = tempfile::tempdir().unwrap();
    let directory = parent.path().join("state");
    let mut writer = StatusWriter::new(directory.clone(), false);
    writer.publish(&snapshot());
    assert!(!directory.exists());
    assert!(!writer.targets[0].failure_logged);
}

#[test]
fn a_writer_creates_its_directory_when_allowed() {
    let parent = tempfile::tempdir().unwrap();
    let directory = parent.path().join("state");
    StatusWriter::new(directory.clone(), true).publish(&snapshot());
    assert!(status_path(&directory).is_file());
}

#[test]
fn a_failing_write_is_reported_once_and_recovers() {
    let parent = tempfile::tempdir().unwrap();
    let blocker = parent.path().join("state");
    fs::write(&blocker, b"a file, not a directory").unwrap();
    let mut writer = StatusWriter::new(blocker.clone(), true);
    writer.publish(&snapshot());
    assert!(writer.targets[0].failure_logged);
    writer.publish(&snapshot());
    assert!(writer.targets[0].failure_logged);
    fs::remove_file(&blocker).unwrap();
    writer.publish(&snapshot());
    assert!(!writer.targets[0].failure_logged);
    assert!(status_path(&blocker).is_file());
}

#[test]
fn a_system_copy_is_published_next_to_the_private_cache_and_holds_the_same_snapshot() {
    let parent = tempfile::tempdir().unwrap();
    let state = parent.path().join("state");
    let system = parent.path().join("run").join("nodestats");
    let mut writer = StatusWriter::new(state.clone(), true).with_system_copy(system.clone());
    writer.publish(&snapshot());
    assert_eq!(
        fs::read(status_path(&state)).unwrap(),
        fs::read(status_path(&system)).unwrap()
    );
    assert!(matches!(load(&system, after(1)), Cache::Fresh(_)));
}

#[cfg(unix)]
#[test]
fn the_system_copy_is_readable_by_every_user_and_the_private_cache_is_not() {
    use std::os::unix::fs::PermissionsExt;
    let parent = tempfile::tempdir().unwrap();
    let state = parent.path().join("state");
    let system = parent.path().join("nodestats");
    StatusWriter::new(state.clone(), true)
        .with_system_copy(system.clone())
        .publish(&snapshot());
    let mode = |path: &Path| fs::metadata(path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&status_path(&system)), 0o644);
    assert_eq!(mode(&system), 0o755);
    assert_eq!(mode(&status_path(&state)), 0o600);
}

#[cfg(unix)]
#[test]
fn a_provisioned_system_directory_keeps_its_mode() {
    use std::os::unix::fs::PermissionsExt;
    let parent = tempfile::tempdir().unwrap();
    let system = parent.path().join("nodestats");
    fs::create_dir(&system).unwrap();
    fs::set_permissions(&system, fs::Permissions::from_mode(0o750)).unwrap();
    StatusWriter::new(parent.path().join("state"), true)
        .with_system_copy(system.clone())
        .publish(&snapshot());
    let mode = fs::metadata(&system).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o750);
    assert!(status_path(&system).is_file());
}

#[test]
fn an_unwritable_system_location_never_stops_the_private_cache() {
    let parent = tempfile::tempdir().unwrap();
    let state = parent.path().join("state");
    let blocker = parent.path().join("nodestats");
    fs::write(&blocker, b"a file, not a directory").unwrap();
    let mut writer = StatusWriter::new(state.clone(), true).with_system_copy(blocker.clone());
    writer.publish(&snapshot());
    assert!(matches!(load(&state, after(1)), Cache::Fresh(_)));
    assert!(!writer.targets[0].failure_logged);
    assert!(writer.targets[1].failure_logged);
    fs::remove_file(&blocker).unwrap();
    writer.publish(&snapshot());
    assert!(!writer.targets[1].failure_logged);
    assert!(status_path(&blocker).is_file());
}

#[test]
fn the_output_names_the_place_the_cache_came_from() {
    let cache = Cache::Fresh(snapshot());
    for (location, name) in [(Location::State, "state"), (Location::System, "system")] {
        let (output, _) = render(&found(&cache, Some(location)), after(1));
        assert_eq!(serde_json::to_value(output).unwrap()["location"], name);
    }
}

#[test]
fn a_missing_cache_names_every_searched_directory() {
    let nothing = Found {
        cache: Cache::Missing,
        location: None,
        searched: vec![PathBuf::from("/state"), PathBuf::from("/run/nodestats")],
    };
    let (output, code) = render(&nothing, after(1));
    assert_eq!(code, EXIT_MISSING);
    assert!(output.tooltip.contains("in /state or /run/nodestats."));
    assert!(output.location.is_none());
}

#[test]
fn the_snapshot_keeps_the_busiest_gpu_engine_the_largest_power_and_the_hottest_sensor() {
    let observations = vec![
        observation("cpu.usage", "cpu", "%", "CPU utilization", 33.),
        observation("memory.usage", "memory", "%", "Memory utilization", 50.),
        observation("network.download", "network", "B/s", "Download", 10.),
        observation("network.upload", "network", "B/s", "Upload", 5.),
        observation("gpu.a.usage", "gpu", "%", "GPU 3D", 20.),
        observation("gpu.b.usage", "gpu", "%", "GPU copy", 70.),
        observation("gpu.b.memory_busy", "gpu", "%", "Memory bus", 99.),
        observation("gpu.b.vram_used", "gpu", "B", "VRAM", 1e9),
        observation("power.rapl.a.watts", "power", "W", "Package", 15.),
        observation("power.rapl.b.watts", "power", "W", "Cores", 9.),
        observation("power.rapl.a.energy", "power", "Wh", "Package energy", 99.),
        observation("temperature.a", "temperature", "°C", "Board", 40.),
        observation("temperature.b", "temperature", "°C", "CPU die", 72.),
    ];
    let snapshot = Snapshot::from_observations(
        observations.into_iter(),
        Source::DesktopLocal,
        Duration::from_millis(1500),
        EPOCH,
    );
    assert_eq!(snapshot.cpu, Some(33.));
    assert_eq!(snapshot.ram, Some(50.));
    assert_eq!(snapshot.net_down, Some(10.));
    assert_eq!(snapshot.net_up, Some(5.));
    assert_eq!(snapshot.gpu, Some(70.));
    assert_eq!(snapshot.power_watts, Some(15.));
    assert_eq!(snapshot.power_label.as_deref(), Some("Package"));
    assert_eq!(snapshot.temperature, Some(72.));
    assert_eq!(snapshot.temperature_label.as_deref(), Some("CPU die"));
    assert_eq!(snapshot.interval_ms, 1500);
    assert_eq!(snapshot.source, Source::DesktopLocal);
}

#[test]
fn non_finite_values_and_metrics_without_a_value_are_ignored() {
    let metrics = vec![
        Metric::new("cpu.usage", "CPU", "cpu", "%", f64::NAN, "host"),
        Metric::missing("memory.usage", "RAM", "memory", "%", "host", "unavailable"),
        Metric::new("network.download", "Download", "network", "B/s", 7., "host"),
        Metric::new(
            "network.upload",
            "Upload",
            "network",
            "B/s",
            f64::INFINITY,
            "host",
        ),
    ];
    let snapshot = Snapshot::from_observations(
        observe_metrics(&metrics),
        Source::Run,
        Duration::from_secs(1),
        EPOCH,
    );
    assert_eq!(snapshot.cpu, None);
    assert_eq!(snapshot.ram, None);
    assert_eq!(snapshot.net_down, Some(7.));
    assert_eq!(snapshot.net_up, None);
}

#[test]
fn observations_from_json_samples_match_the_native_ones() {
    let values = vec![
        serde_json::json!({"key": "cpu.usage", "label": "CPU", "group": "cpu", "unit": "%", "value": 21.5}),
        serde_json::json!({"key": "memory.usage", "group": "memory", "unit": "%", "value": null}),
        serde_json::json!({"key": "temperature.x", "label": "Edge", "group": "temperature", "unit": "°C", "value": 61}),
        serde_json::json!("not a metric"),
    ];
    let snapshot = Snapshot::from_observations(
        observe_values(&values),
        Source::Run,
        Duration::from_secs(2),
        EPOCH,
    );
    assert_eq!(snapshot.cpu, Some(21.5));
    assert_eq!(snapshot.ram, None);
    assert_eq!(snapshot.temperature, Some(61.));
}

#[test]
fn labels_are_bounded_and_stripped_of_control_characters() {
    let long = format!("Sensor\n\t{}", "x".repeat(500));
    let snapshot = Snapshot::from_observations(
        std::iter::once(observation(
            "temperature.a",
            "temperature",
            "°C",
            &long,
            40.,
        )),
        Source::Run,
        Duration::from_secs(1),
        EPOCH,
    );
    let label = snapshot.temperature_label.unwrap();
    assert_eq!(label.chars().count(), MAX_LABEL_CHARS);
    assert!(label.starts_with("Sensorxxx"));
    assert!(label.chars().all(|ch| !ch.is_control()));
}

#[test]
fn the_cache_json_names_its_fields_in_camel_case() {
    let json = serde_json::to_value(snapshot()).unwrap();
    for field in [
        "version",
        "source",
        "agentVersion",
        "updatedAt",
        "intervalMs",
        "cpu",
        "ram",
        "gpu",
        "netDown",
        "netUp",
        "powerWatts",
        "powerLabel",
        "temperature",
        "temperatureLabel",
    ] {
        assert!(json.get(field).is_some(), "{field} is missing");
    }
    assert_eq!(json["source"], "run");
    assert_eq!(
        serde_json::to_value(Source::DesktopLocal).unwrap(),
        "desktop-local"
    );
}

#[test]
fn the_status_path_stays_inside_the_state_directory_on_every_platform() {
    let directory = Path::new("state").join("NodeStats");
    assert_eq!(status_path(&directory), directory.join(STATUS_FILE));
    assert_eq!(status_path(&directory).parent(), Some(directory.as_path()));
}

#[test]
fn rates_are_formatted_with_decimal_units() {
    assert_eq!(format_rate(0.), "0.0 B/s");
    assert_eq!(format_rate(999.), "999.0 B/s");
    assert_eq!(format_rate(1_500_000.), "1.5 MB/s");
    assert_eq!(format_rate(2e12), "2.0 TB/s");
}
