use super::*;

/// Invented residencies in the shape of the state channels, for a window of 10000 units.
fn channel(group: &str, subgroup: &str, name: &str, states: &[(&str, u64)]) -> StateChannel {
    StateChannel {
        group: group.to_owned(),
        subgroup: subgroup.to_owned(),
        name: name.to_owned(),
        states: states
            .iter()
            .map(|(name, residency)| StateResidency {
                name: (*name).to_owned(),
                residency: *residency,
            })
            .collect(),
    }
}

fn gpu_states(states: &[(&str, u64)]) -> StateChannel {
    channel(GPU_GROUP, GPU_STATES_SUBGROUP, GPU_STATES_CHANNEL, states)
}

fn gpu_throttle(states: &[(&str, u64)]) -> StateChannel {
    channel(
        GPU_GROUP,
        GPU_THROTTLE_SUBGROUP,
        GPU_THROTTLE_CHANNEL,
        states,
    )
}

fn neural_data(name: &str, states: &[(&str, u64)]) -> StateChannel {
    channel("PMP7", NEURAL_SUBGROUP, name, states)
}

fn neural_throttle(name: &str, states: &[(&str, u64)]) -> StateChannel {
    channel(THROTTLE_GROUP, THROTTLE_SUBGROUP, name, states)
}

/// The clocks of P1 to P13 in MHz, as the system helper and the power manager report them.
const CLOCKS: [u32; 13] = [
    338, 486, 636, 796, 888, 988, 1084, 1182, 1278, 1374, 1470, 1578, 1620,
];

fn idle_gpu() -> StateChannel {
    gpu_states(&[("OFF", 9300), ("P1", 700)])
}

#[test]
fn idle_gpu_reads_its_off_share_and_the_lowest_clock() {
    let activity = gpu_activity(
        &[idle_gpu(), gpu_throttle(&[("NO_CLTM", 10000)])],
        &CLOCKS,
        Some(16),
    )
    .expect("the idle channel has residency");
    assert_eq!(activity.core_count, Some(16));
    assert_eq!(activity.active_percent, Some(7.0));
    assert_eq!(activity.average_mhz, Some(338));
    assert_eq!(activity.max_mhz, Some(1620));
    assert_eq!(activity.throttled_percent, Some(0.0));
    assert_eq!(
        activity.states,
        vec![GpuState {
            mhz: Some(338),
            percent: 7.0
        }]
    );
}

#[test]
fn loaded_gpu_splits_the_window_over_its_busy_states() {
    let channels = [
        gpu_states(&[("OFF", 0), ("P4", 4100), ("P5", 5900)]),
        gpu_throttle(&[("NO_CLTM", 10000)]),
    ];
    let activity = gpu_activity(&channels, &CLOCKS, Some(16)).unwrap();
    assert_eq!(activity.active_percent, Some(100.0));
    // (41 % at 796 MHz + 59 % at 888 MHz) weighted by residency.
    assert_eq!(activity.average_mhz, Some(850));
    assert_eq!(activity.max_mhz, Some(1620));
    assert_eq!(
        activity.states,
        vec![
            GpuState {
                mhz: Some(796),
                percent: 41.0
            },
            GpuState {
                mhz: Some(888),
                percent: 59.0
            },
        ]
    );
}

#[test]
fn throttling_counts_every_state_except_no_cltm() {
    let activity = gpu_activity(
        &[
            gpu_states(&[("OFF", 5000), ("P3", 5000)]),
            gpu_throttle(&[("NO_CLTM", 6000), ("CLTM_1", 3000), ("CLTM_2", 1000)]),
        ],
        &CLOCKS,
        None,
    )
    .unwrap();
    assert_eq!(activity.throttled_percent, Some(40.0));
}

#[test]
fn a_missing_gpu_channel_leaves_only_the_parts_that_exist() {
    let only_cores = gpu_activity(&[], &CLOCKS, Some(16)).unwrap();
    assert_eq!(only_cores.core_count, Some(16));
    assert_eq!(only_cores.active_percent, None);
    assert!(only_cores.states.is_empty());
    assert_eq!(only_cores.throttled_percent, None);
    assert_eq!(gpu_activity(&[], &CLOCKS, None), None);
}

#[test]
fn a_channel_without_residency_gives_no_value_and_never_a_zero() {
    let silent = gpu_states(&[("OFF", 0), ("P1", 0)]);
    let activity = gpu_activity(&[silent], &CLOCKS, None);
    assert_eq!(activity, None);
}

#[test]
fn clocks_stay_absent_when_a_busy_state_has_no_known_clock() {
    // Only P1 to P13 have a clock. P14 carries residency here, so no average or maximum is shown.
    let channels = [gpu_states(&[("OFF", 8000), ("P13", 1000), ("P14", 1000)])];
    let activity = gpu_activity(&channels, &CLOCKS, None).unwrap();
    assert_eq!(activity.active_percent, Some(20.0));
    assert_eq!(activity.average_mhz, None);
    assert_eq!(activity.max_mhz, None);
    assert_eq!(activity.states.last().unwrap().mhz, None);
    assert_eq!(activity.states[0].mhz, Some(1620));
}

#[test]
fn no_clocks_at_all_leaves_the_states_without_a_clock() {
    let channels = [gpu_states(&[("OFF", 9000), ("P1", 1000)])];
    let activity = gpu_activity(&channels, &[], None).unwrap();
    assert_eq!(activity.states[0].mhz, None);
    assert_eq!(activity.states[0].percent, 10.0);
    assert_eq!(activity.average_mhz, None);
}

#[test]
fn the_performance_state_count_leaves_out_the_off_state() {
    let names: Vec<(String, u64)> = (1..=15).map(|index| (format!("P{index}"), 10)).collect();
    let mut states = vec![("OFF", 10u64)];
    states.extend(
        names
            .iter()
            .map(|(name, residency)| (name.as_str(), *residency)),
    );
    let channels = [gpu_states(&states)];
    assert_eq!(performance_state_count(&channels), Some(15));
    assert_eq!(performance_state_count(&[]), None);
}

#[test]
fn neural_engine_reports_the_busiest_data_counter_and_its_throttling() {
    let channels = [
        neural_data("SOC-NI8 ANE UP", &[("   2GB/s", 9000), ("   4GB/s", 1000)]),
        neural_data("SOC-NI9 ANEXL U", &[("   2GB/s", 10000), ("   4GB/s", 0)]),
        neural_throttle("ANE_THROTTLE_HW_TRIG", &[("INACT", 9000), ("ACTIVE", 1000)]),
        neural_throttle("ANE_THROTTLE_SW_TRIG", &[("INACT", 10000)]),
    ];
    let engine = neural_engine(&channels, Some(16)).unwrap();
    assert_eq!(engine.core_count, Some(16));
    assert_eq!(engine.data_active_percent, Some(10.0));
    assert_eq!(engine.throttled_percent, Some(10.0));
}

#[test]
fn an_idle_neural_engine_reads_zero_in_its_lowest_step() {
    let channels = [neural_data("SOC-NI8 ANE UP", &[("   2GB/s", 10000)])];
    let engine = neural_engine(&channels, None).unwrap();
    assert_eq!(engine.data_active_percent, Some(0.0));
    assert_eq!(engine.throttled_percent, None);
}

#[test]
fn a_neural_channel_without_residency_or_a_named_lowest_step_is_absent() {
    let silent = [neural_data("SOC-NI8 ANE UP", &[("   2GB/s", 0)])];
    assert_eq!(neural_engine(&silent, None), None);
    let renamed = [neural_data("SOC-NI8 ANE UP", &[("low", 10000)])];
    assert_eq!(neural_engine(&renamed, None), None);
}

#[test]
fn only_the_channels_of_each_subset_are_selected() {
    let graphics = Subset::Graphics;
    let neural = Subset::Neural;
    assert!(graphics.selects(GPU_GROUP, GPU_STATES_SUBGROUP, GPU_STATES_CHANNEL));
    assert!(graphics.selects(GPU_GROUP, GPU_THROTTLE_SUBGROUP, GPU_THROTTLE_CHANNEL));
    assert!(!graphics.selects(GPU_GROUP, GPU_STATES_SUBGROUP, "GPUPH2"));
    assert!(neural.selects("PMP0", NEURAL_SUBGROUP, "SOC-NI8 ANE UP"));
    assert!(neural.selects(THROTTLE_GROUP, THROTTLE_SUBGROUP, "ANE_THROTTLE_HW_TRIG"));
    assert!(!neural.selects("PMP0", NEURAL_SUBGROUP, "SOC-NI8 CPU"));
    assert!(!neural.selects("Energy Model", "", "ANE Energy"));
    assert!(!graphics.selects("PMP0", NEURAL_SUBGROUP, "SOC-NI8 ANE UP"));
}
