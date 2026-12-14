use super::*;

const TWO_ADAPTERS: &str = r#"{"countersAvailable":true,
"adapters":[
{"description":"Intel(R) UHD Graphics 770","vendorId":32902,"deviceId":18082,"dedicatedBytes":134217728,"sharedBytes":16777216000,"luid":57642},
{"description":"NVIDIA GeForce RTX 4070","vendorId":4318,"deviceId":10114,"dedicatedBytes":12878610432,"sharedBytes":16777216000,"luid":59000},
{"description":"Removed Adapter","vendorId":4098,"deviceId":29631,"dedicatedBytes":1,"sharedBytes":1,"luid":1}],
"memory":[
{"name":"luid_0x00000000_0x0000E12A_phys_0","dedicatedUsage":104857600,"sharedUsage":734003200},
{"name":"luid_0x00000000_0x0000E678_phys_0","dedicatedUsage":2147483648,"sharedUsage":209715200}],
"engines":[
{"name":"pid_4040_luid_0x00000000_0x0000E678_phys_0_eng_0_engtype_3D","utilization":22.5},
{"name":"pid_5000_luid_0x00000000_0x0000E678_phys_0_eng_0_engtype_3D","utilization":10},
{"name":"pid_5000_luid_0x00000000_0x0000E678_phys_0_eng_5_engtype_VideoEncode","utilization":40},
{"name":"pid_4040_luid_0x00000000_0x0000E12A_phys_0_eng_0_engtype_VideoDecode","utilization":3.5}],
"processes":[
{"name":"pid_4040_luid_0x00000000_0x0000E678_phys_0","dedicatedUsage":1073741824,"sharedUsage":52428800},
{"name":"pid_5000_luid_0x00000000_0x0000E12A_phys_0","dedicatedUsage":null,"sharedUsage":1048576}]}"#;

fn find<'a>(reading: &'a Reading, name: &str) -> &'a GpuAdapter {
    reading
        .adapters
        .iter()
        .find(|adapter| adapter.name.as_deref().is_some_and(|n| n.contains(name)))
        .unwrap()
}

#[test]
fn each_adapter_gets_its_own_memory_and_engine_load() {
    let reading = parse(TWO_ADAPTERS.as_bytes());
    assert_eq!(reading.state, SourceState::ok());
    assert_eq!(
        reading.adapters.len(),
        2,
        "the removed adapter has no counters"
    );
    let intel = find(&reading, "Intel");
    assert_eq!(intel.id, "luid:luid_0x00000000_0x0000e12a");
    assert_eq!(intel.vendor, GpuVendor::Intel);
    assert_eq!(intel.vendor_device, Some((0x8086, 0x46a2)));
    let memory = intel.memory.unwrap();
    assert_eq!(memory.dedicated_total_bytes, Some(134_217_728));
    assert_eq!(memory.dedicated_used_bytes, Some(104_857_600));
    assert_eq!(memory.shared_total_bytes, Some(16_777_216_000));
    assert_eq!(memory.shared_used_bytes, Some(734_003_200));
    assert_eq!(intel.utilization_percent, Some(3.5));
    assert_eq!(intel.decoder_percent, Some(3.5));
    assert_eq!(intel.encoder_percent, Some(0.0));

    let nvidia = find(&reading, "NVIDIA");
    assert_eq!(nvidia.vendor, GpuVendor::Nvidia);
    assert_eq!(
        nvidia.memory.unwrap().dedicated_used_bytes,
        Some(2_147_483_648)
    );
    assert_eq!(
        nvidia.utilization_percent,
        Some(40.0),
        "the busiest engine decides"
    );
    assert_eq!(nvidia.encoder_percent, Some(40.0));
    assert_eq!(nvidia.decoder_percent, Some(0.0));
}

#[test]
fn engines_of_several_processes_add_up_per_engine_and_stay_within_a_hundred() {
    let json = r#"{"countersAvailable":true,
"adapters":[{"description":"G","vendorId":4318,"deviceId":1,"luid":59000}],
"memory":[{"name":"luid_0x00000000_0x0000E678_phys_0","dedicatedUsage":1,"sharedUsage":1}],
"engines":[
{"name":"pid_1_luid_0x00000000_0x0000E678_phys_0_eng_0_engtype_3D","utilization":70},
{"name":"pid_2_luid_0x00000000_0x0000E678_phys_0_eng_0_engtype_3D","utilization":60},
{"name":"pid_3_luid_0x00000000_0x0000E678_phys_0_eng_1_engtype_Copy","utilization":-5},
{"name":"garbage","utilization":50}]}"#;
    let reading = parse(json.as_bytes());
    assert_eq!(reading.adapters[0].utilization_percent, Some(100.0));
}

#[test]
fn an_idle_adapter_with_counters_is_zero_and_without_counters_it_is_unknown() {
    let idle = r#"{"countersAvailable":true,
"adapters":[{"description":"G","vendorId":4318,"deviceId":1,"luid":59000}],
"memory":[{"name":"luid_0x00000000_0x0000E678_phys_0","dedicatedUsage":0,"sharedUsage":0}],
"engines":[],"processes":[]}"#;
    let adapter = &parse(idle.as_bytes()).adapters[0];
    assert_eq!(adapter.utilization_percent, Some(0.0));
    assert_eq!(adapter.memory.unwrap().dedicated_used_bytes, Some(0));

    let blind = r#"{"countersAvailable":false,
"adapters":[{"description":"Basic Render","vendorId":5140,"deviceId":140,"luid":7}],
"memory":[],"engines":[],"processes":[]}"#;
    let reading = parse(blind.as_bytes());
    let adapter = &reading.adapters[0];
    assert_eq!(adapter.vendor, GpuVendor::Microsoft);
    assert_eq!(adapter.utilization_percent, None);
    assert_eq!(adapter.memory, None);
}

#[test]
fn processes_carry_the_adapter_and_both_kinds_of_memory() {
    let reading = parse(TWO_ADAPTERS.as_bytes());
    let [first, second] = reading.processes.as_slice() else {
        panic!("two processes expected");
    };
    assert_eq!(
        (first.pid, first.adapter_id.as_str()),
        (4040, "luid:luid_0x00000000_0x0000e678")
    );
    assert_eq!(first.dedicated_bytes, Some(1_073_741_824));
    assert_eq!(first.shared_bytes, Some(52_428_800));
    assert_eq!(first.memory_status, SourceStatus::Ok);
    assert_eq!(second.dedicated_bytes, None, "an absent figure is not zero");
    assert_eq!(second.shared_bytes, Some(1_048_576));
}

#[test]
fn no_adapter_is_unsupported_and_garbage_is_unknown() {
    let none = parse(br#"{"countersAvailable":true,"adapters":[],"memory":[]}"#);
    assert_eq!(none.state.status, SourceStatus::Unsupported);
    for garbage in [&b""[..], b"not json", b"[1]", b"{\"adapters\":5}"] {
        assert_eq!(
            parse(garbage).state.status,
            SourceStatus::Unknown,
            "{garbage:?}"
        );
    }
}

#[test]
fn counter_names_are_taken_apart() {
    let name = "pid_4040_luid_0x00000000_0x0000E678_phys_0_eng_12_engtype_VideoEncode";
    assert_eq!(luid_of(name).as_deref(), Some("luid_0x00000000_0x0000e678"));
    assert_eq!(pid_of(name), Some(4040));
    assert_eq!(engine_of(name), Some(("12".into(), "videoencode".into())));
    assert_eq!(
        luid_of("luid_0x00000000_0x0000E678_phys_0").as_deref(),
        Some("luid_0x00000000_0x0000e678")
    );
    assert_eq!(luid_of("luid_0x1_0x2"), None);
    assert_eq!(luid_of("nothing"), None);
    assert_eq!(pid_of("luid_0x00000000_0x0000E678_phys_0"), None);
    assert_eq!(pid_of("pid_x_luid"), None);
    assert_eq!(engine_of("pid_1_luid_0x00000000_0x0000E678_phys_0"), None);
}

#[test]
fn the_luid_of_a_negative_registry_value_keeps_its_bits() {
    assert_eq!(luid_key(-1), "luid_0xffffffff_0xffffffff");
    assert_eq!(luid_key(0x1_0000_00ab), "luid_0x00000001_0x000000ab");
}

#[test]
fn the_process_list_is_bounded() {
    let rows: Vec<String> = (0..MAX_PROCESSES + 20)
        .map(|pid| {
            format!(r#"{{"name":"pid_{pid}_luid_0x00000000_0x0000E678_phys_0","dedicatedUsage":1,"sharedUsage":1}}"#)
        })
        .collect();
    let json = format!(
        r#"{{"countersAvailable":false,"adapters":[{{"description":"G","vendorId":1,"deviceId":1,"luid":59000}}],"processes":[{}]}}"#,
        rows.join(",")
    );
    assert_eq!(parse(json.as_bytes()).processes.len(), MAX_PROCESSES);
}
