//! The graphics clock states, the Neural Engine activity and the throttling of the two, from the
//! state channels of IOReport.
//!
//! A state channel holds the time one window spent in each state. Shares are computed from those
//! residencies only, so no elapsed time is needed. Every reading is absent unless its channel is
//! present and has residency; a missing channel never reads as zero. The wire shape is documented
//! in `docs/spec/sections/hardware.md`.

use crate::hardware::round;
use serde::Serialize;

pub(crate) const GPU_GROUP: &str = "GPU Stats";
const GPU_STATES_SUBGROUP: &str = "GPU Performance States";
const GPU_STATES_CHANNEL: &str = "GPUPH";
const GPU_THROTTLE_SUBGROUP: &str = "CLTM-induced GPU Performance States";
const GPU_THROTTLE_CHANNEL: &str = "GPU_CLTM";
const NOT_THROTTLED: &str = "NO_CLTM";
const NEURAL_GROUP_PREFIX: &str = "PMP";
const NEURAL_SUBGROUP: &str = "SOC-NI Util BW";
const NEURAL_CHANNEL_MARK: &str = "ANE";
/// The lowest data step of the Neural Engine counters. Residency here means the engine moved little data.
const NEURAL_LOWEST_STEP: &str = "2GB/s";
const THROTTLE_GROUP: &str = "SoC Stats";
const THROTTLE_SUBGROUP: &str = "Events";
const THROTTLE_PREFIX: &str = "ANE_THROTTLE";
const THROTTLE_IDLE: &str = "INACT";
const PERCENT_DIGITS: i32 = 1;
const MHZ_DIGITS: i32 = 0;
/// Most clock states of the graphics cores in one reading. Matches `APPLE_GPU_MAX_STATES`.
const MAX_GPU_STATES: usize = 32;

/// The residency of one state of a channel over the window, in the units of the channel.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct StateResidency {
    pub(crate) name: String,
    pub(crate) residency: u64,
}

/// One state channel with the residency of each of its states.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct StateChannel {
    pub(crate) group: String,
    pub(crate) subgroup: String,
    pub(crate) name: String,
    pub(crate) states: Vec<StateResidency>,
}

/// One clock state of the graphics cores: its share of the window and its clock when known.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GpuState {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) mhz: Option<u32>,
    pub(crate) percent: f64,
}

/// What the graphics cores did over the window. Absent parts are left out of the JSON.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GpuActivity {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) core_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) active_percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) average_mhz: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) max_mhz: Option<u32>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) states: Vec<GpuState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) throttled_percent: Option<f64>,
}

/// What the Neural Engine did over the window. There is no utilisation figure, only data activity.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NeuralEngine {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) core_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) data_active_percent: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) throttled_percent: Option<f64>,
}

/// Which state channels a reader subscribes to. The graphics channels are cheap and read on every
/// collection. The Neural Engine channels cost several milliseconds per window and are read less often.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Subset {
    Graphics,
    Neural,
}

impl Subset {
    /// Whether this subset reads the channel with this group, subgroup and name.
    #[cfg(any(target_os = "macos", test))]
    pub(crate) fn selects(self, group: &str, subgroup: &str, name: &str) -> bool {
        match self {
            Self::Graphics => {
                group == GPU_GROUP
                    && ((subgroup == GPU_STATES_SUBGROUP && name == GPU_STATES_CHANNEL)
                        || (subgroup == GPU_THROTTLE_SUBGROUP && name == GPU_THROTTLE_CHANNEL))
            }
            Self::Neural => {
                (group.starts_with(NEURAL_GROUP_PREFIX)
                    && subgroup == NEURAL_SUBGROUP
                    && name.contains(NEURAL_CHANNEL_MARK))
                    || (group == THROTTLE_GROUP
                        && subgroup == THROTTLE_SUBGROUP
                        && name.starts_with(THROTTLE_PREFIX))
            }
        }
    }
}

/// The number of performance states (`P1`, `P2`...) of the GPU state channel, without the off state.
/// `None` when the channel is absent.
pub(crate) fn performance_state_count(channels: &[StateChannel]) -> Option<usize> {
    let channel = find(channels, GPU_GROUP, GPU_STATES_SUBGROUP, GPU_STATES_CHANNEL)?;
    Some(performance_states(channel).count())
}

/// The GPU clock states, the throttling and the core count. `clocks[i]` is the clock of `P{i+1}` in
/// MHz; a state beyond the list has no clock.
pub(crate) fn gpu_activity(
    channels: &[StateChannel],
    clocks: &[u32],
    core_count: Option<u32>,
) -> Option<GpuActivity> {
    let states = find(channels, GPU_GROUP, GPU_STATES_SUBGROUP, GPU_STATES_CHANNEL)
        .and_then(|channel| gpu_states(channel, clocks));
    let throttled = find(
        channels,
        GPU_GROUP,
        GPU_THROTTLE_SUBGROUP,
        GPU_THROTTLE_CHANNEL,
    )
    .and_then(throttled_share);
    if states.is_none() && throttled.is_none() && core_count.is_none() {
        return None;
    }
    let (states, active_percent, average_mhz, max_mhz) = states.unwrap_or_default();
    Some(GpuActivity {
        core_count,
        active_percent,
        average_mhz,
        max_mhz,
        states,
        throttled_percent: throttled,
    })
}

/// The Neural Engine data activity and throttling. `None` when neither channel has residency.
pub(crate) fn neural_engine(
    channels: &[StateChannel],
    core_count: Option<u32>,
) -> Option<NeuralEngine> {
    let data_active_percent = channels
        .iter()
        .filter(|channel| {
            channel.group.starts_with(NEURAL_GROUP_PREFIX)
                && channel.subgroup == NEURAL_SUBGROUP
                && channel.name.contains(NEURAL_CHANNEL_MARK)
        })
        .filter_map(data_active_share)
        .reduce(f64::max);
    let throttled_percent = channels
        .iter()
        .filter(|channel| {
            channel.group == THROTTLE_GROUP
                && channel.subgroup == THROTTLE_SUBGROUP
                && channel.name.starts_with(THROTTLE_PREFIX)
        })
        .filter_map(throttle_share)
        .reduce(f64::max);
    if data_active_percent.is_none() && throttled_percent.is_none() && core_count.is_none() {
        return None;
    }
    Some(NeuralEngine {
        core_count,
        data_active_percent,
        throttled_percent,
    })
}

type GpuStates = (Vec<GpuState>, Option<f64>, Option<u32>, Option<u32>);

/// The clock states of one channel, their active share, the average clock of the window and the
/// highest clock the cores can reach. The average needs a known clock for each state that had residency, so it is
/// never guessed.
fn gpu_states(channel: &StateChannel, clocks: &[u32]) -> Option<GpuStates> {
    let total = total_residency(channel)?;
    let mut performance: Vec<(u32, u64)> = performance_states(channel).collect();
    if performance.len() > MAX_GPU_STATES {
        return None;
    }
    performance.sort_by_key(|(index, _)| *index);
    let active: u64 = performance.iter().map(|(_, residency)| residency).sum();
    let clock_of = |index: u32| {
        clocks
            .get(usize::try_from(index).ok()?.checked_sub(1)?)
            .copied()
    };
    let states = performance
        .iter()
        .map(|(index, residency)| GpuState {
            mhz: clock_of(*index),
            percent: percent(*residency, total),
        })
        .collect();
    let busy: Vec<(u64, Option<u32>)> = performance
        .iter()
        .filter(|(_, residency)| *residency > 0)
        .map(|(index, residency)| (*residency, clock_of(*index)))
        .collect();
    let known = busy.iter().all(|(_, mhz)| mhz.is_some());
    let average = if active > 0 && known && !busy.is_empty() {
        let weighted: f64 = busy
            .iter()
            .map(|(residency, mhz)| *residency as f64 * f64::from(mhz.unwrap_or_default()))
            .sum();
        let average = round(weighted / active as f64, MHZ_DIGITS) as u32;
        Some(average)
    } else {
        None
    };
    // The highest clock the chip publishes, not the highest one of this window. A busy state above the published
    // ones shows that the list is not complete, so there is no maximum then.
    let maximum = clocks.iter().copied().max().filter(|_| known);
    Some((states, Some(percent(active, total)), average, maximum))
}

/// The share of the window in which the chip held the clock down. Everything but `NO_CLTM` counts.
fn throttled_share(channel: &StateChannel) -> Option<f64> {
    let total = total_residency(channel)?;
    let held: u64 = channel
        .states
        .iter()
        .filter(|state| state.name != NOT_THROTTLED)
        .map(|state| state.residency)
        .sum();
    Some(percent(held, total))
}

/// The share of the window in which the engine moved more than its lowest data step. The lowest
/// step must be named, so a channel with another layout gives no reading.
fn data_active_share(channel: &StateChannel) -> Option<f64> {
    let total = total_residency(channel)?;
    let lowest = channel
        .states
        .iter()
        .find(|state| state.name.trim() == NEURAL_LOWEST_STEP)?;
    Some(percent(total - lowest.residency.min(total), total))
}

/// The share of the window in which one Neural Engine throttle source was active. The idle state
/// must be named, and the active share is the rest of the window.
fn throttle_share(channel: &StateChannel) -> Option<f64> {
    let total = total_residency(channel)?;
    let idle = channel
        .states
        .iter()
        .find(|state| state.name == THROTTLE_IDLE)?;
    Some(percent(total - idle.residency.min(total), total))
}

/// The state channel with this group, subgroup and name.
fn find<'a>(
    channels: &'a [StateChannel],
    group: &str,
    subgroup: &str,
    name: &str,
) -> Option<&'a StateChannel> {
    channels.iter().find(|channel| {
        channel.group == group && channel.subgroup == subgroup && channel.name == name
    })
}

/// The performance states of a channel with their index: `P1` is 1. The off state is not one.
fn performance_states(channel: &StateChannel) -> impl Iterator<Item = (u32, u64)> + '_ {
    channel.states.iter().filter_map(|state| {
        let digits = state.name.strip_prefix('P')?;
        if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        let index: u32 = digits.parse().ok().filter(|index| *index > 0)?;
        Some((index, state.residency))
    })
}

/// The residency of all states of a channel, or `None` when the channel has no residency at all.
fn total_residency(channel: &StateChannel) -> Option<u64> {
    let total = channel
        .states
        .iter()
        .fold(0u64, |sum, state| sum.saturating_add(state.residency));
    (total > 0).then_some(total)
}

fn percent(part: u64, total: u64) -> f64 {
    round(part as f64 * 100.0 / total as f64, PERCENT_DIGITS)
}

#[cfg(test)]
mod tests;
