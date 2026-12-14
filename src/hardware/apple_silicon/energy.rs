//! Chip power from one IOReport energy window.
//!
//! The `Energy Model` group holds cumulative energy counters. Their delta over a window divided by
//! the window length is the average power. Every channel carries its own unit label (`mJ`, `uJ`,
//! `nJ`), and the unit of one domain differs between chip generations, so the unit is converted per
//! channel and a label that is not recognised makes the domain `unsupported` instead of scaling it
//! with a guess.
//!
//! An account without elevated rights reads an exact zero from the always powered domains on some
//! macOS releases. A CPU or DRAM counter that does not advance over a real window is therefore
//! reported as `denied`, never as 0 W, and a zero from a domain that may idle is `unknown` while
//! those counters are withheld.

use crate::hardware::{SourceState, SourceStatus, round};
use serde::Serialize;
use std::time::Duration;

/// The IOReport group that holds the energy counters.
pub(crate) const ENERGY_GROUP: &str = "Energy Model";

const DIE_PREFIX: &str = "DIE_";
const CPU_CHANNEL: &str = "CPU Energy";
const GPU_CHANNEL: &str = "GPU Energy";
const ANE_CHANNEL_PREFIX: &str = "ANE";
const DRAM_CHANNEL_PREFIX: &str = "DRAM";
const JOULES_PER_UNIT: [(&str, f64); 5] = [
    ("J", 1.0),
    ("mJ", 1e-3),
    ("uJ", 1e-6),
    ("\u{b5}J", 1e-6),
    ("nJ", 1e-9),
];
const WATT_DIGITS: i32 = 3;
const MIN_WINDOW: Duration = Duration::from_millis(50);
const MIN_FLOOR_WINDOW: Duration = Duration::from_millis(200);
const MAX_PLAUSIBLE_WATTS: f64 = 600.0;
const MAX_UNIT_CHARS: usize = 16;

/// One channel of an IOReport delta sample.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Channel {
    pub(crate) group: String,
    pub(crate) name: String,
    pub(crate) unit: String,
    pub(crate) value: i64,
}

/// The energy channels of one window and how long the window was.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Window {
    pub(crate) channels: Vec<Channel>,
    pub(crate) elapsed: Duration,
}

/// The power of one domain over the window.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct DomainReading {
    pub(crate) status: SourceStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) watts: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) reason: Option<String>,
}

impl DomainReading {
    fn measured(watts: f64) -> Self {
        Self {
            status: SourceStatus::Ok,
            watts: Some(round(watts, WATT_DIGITS)),
            reason: None,
        }
    }

    fn without_value(state: SourceState) -> Self {
        Self {
            status: state.status,
            watts: None,
            reason: state.reason,
        }
    }

    fn is_ok(&self) -> bool {
        self.status == SourceStatus::Ok
    }

    fn is_zero(&self) -> bool {
        self.is_ok() && self.watts == Some(0.0)
    }
}

/// The chip power of one window, by domain.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChipEnergy {
    pub(crate) window_ms: u64,
    pub(crate) cpu: DomainReading,
    pub(crate) gpu: DomainReading,
    pub(crate) ane: DomainReading,
    pub(crate) dram: DomainReading,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) combined_watts: Option<f64>,
}

impl ChipEnergy {
    /// The state of the energy source as a whole.
    ///
    /// A source with at least one measured domain is `ok`, and the domains that are missing are
    /// named in the reason, so a partial reading is never confused with a refused one.
    pub(crate) fn state(&self) -> SourceState {
        let domains = self.domains();
        let missing: Vec<&str> = domains
            .iter()
            .filter(|(_, reading)| !reading.is_ok())
            .map(|(name, _)| *name)
            .collect();
        if missing.is_empty() {
            return SourceState::ok();
        }
        if missing.len() < domains.len() {
            return SourceState::because(
                SourceStatus::Ok,
                format!("no reading for: {}", missing.join(", ")),
            );
        }
        let statuses = domains.map(|(_, reading)| reading.status);
        let status = if statuses.contains(&SourceStatus::Denied) {
            SourceStatus::Denied
        } else if statuses
            .iter()
            .all(|status| *status == SourceStatus::Unsupported)
        {
            SourceStatus::Unsupported
        } else {
            SourceStatus::Unknown
        };
        SourceState::because(status, "no energy domain could be read")
    }

    fn domains(&self) -> [(&'static str, &DomainReading); 4] {
        [
            ("cpu", &self.cpu),
            ("gpu", &self.gpu),
            ("ane", &self.ane),
            ("dram", &self.dram),
        ]
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Domain {
    Cpu,
    Gpu,
    Ane,
    Dram,
}

impl Domain {
    fn always_powered(self) -> bool {
        matches!(self, Self::Cpu | Self::Dram)
    }

    fn label(self) -> &'static str {
        match self {
            Self::Cpu => "CPU",
            Self::Gpu => "GPU",
            Self::Ane => "ANE",
            Self::Dram => "DRAM",
        }
    }
}

#[derive(Default)]
struct Tallies {
    cpu: Tally,
    gpu: Tally,
    ane: Tally,
    dram: Tally,
}

impl Tallies {
    fn of(&mut self, domain: Domain) -> &mut Tally {
        match domain {
            Domain::Cpu => &mut self.cpu,
            Domain::Gpu => &mut self.gpu,
            Domain::Ane => &mut self.ane,
            Domain::Dram => &mut self.dram,
        }
    }
}

#[derive(Default)]
struct Tally {
    plain_joules: Option<f64>,
    per_die_joules: Option<f64>,
    rejection: Option<SourceState>,
}

impl Tally {
    fn add(&mut self, channel: &Channel, per_die: bool) {
        let Some(scale) = joules_per_unit(&channel.unit) else {
            self.reject(SourceState::unsupported(format!(
                "unrecognised energy unit '{}'",
                bounded(&channel.unit)
            )));
            return;
        };
        if channel.value < 0 {
            self.reject(SourceState::unknown("the energy counter went backwards"));
            return;
        }
        let joules = channel.value as f64 * scale;
        let slot = if per_die {
            &mut self.per_die_joules
        } else {
            &mut self.plain_joules
        };
        *slot = Some(slot.unwrap_or_default() + joules);
    }

    fn reject(&mut self, state: SourceState) {
        self.rejection.get_or_insert(state);
    }

    fn reading(self, domain: Domain, elapsed: Duration) -> DomainReading {
        if let Some(state) = self.rejection {
            return DomainReading::without_value(state);
        }
        let Some(joules) = self.plain_joules.or(self.per_die_joules) else {
            return DomainReading::without_value(SourceState::unsupported(format!(
                "the energy model has no {} channel",
                domain.label()
            )));
        };
        let watts = joules / elapsed.as_secs_f64();
        if !watts.is_finite() || watts > MAX_PLAUSIBLE_WATTS {
            return DomainReading::without_value(SourceState::unknown(format!(
                "the {} energy counter is out of range",
                domain.label()
            )));
        }
        if watts == 0.0 && domain.always_powered() && elapsed >= MIN_FLOOR_WINDOW {
            return DomainReading::without_value(SourceState::denied(format!(
                "the {} energy counter does not advance for this account although the domain is always powered; elevated access may be required",
                domain.label()
            )));
        }
        DomainReading::measured(watts)
    }
}

/// Converts one window to power per domain.
///
/// Channels of other groups are ignored. Where a chip reports one channel per die (`DIE_0_` and
/// so on) the dies are added up, unless the chip also reports a total, which then wins so that no
/// energy is counted twice.
pub(crate) fn summarize(window: &Window) -> ChipEnergy {
    let window_ms = u64::try_from(window.elapsed.as_millis()).unwrap_or(u64::MAX);
    if window.elapsed < MIN_WINDOW {
        let state = SourceState::unknown("the sampling window is too short");
        return all_domains(window_ms, &state);
    }
    let mut tallies = Tallies::default();
    for channel in window.channels.iter().filter(|c| c.group == ENERGY_GROUP) {
        let (name, per_die) = strip_die(&channel.name);
        if let Some(domain) = domain_of(name) {
            tallies.of(domain).add(channel, per_die);
        }
    }
    let cpu = tallies.cpu.reading(Domain::Cpu, window.elapsed);
    let dram = tallies.dram.reading(Domain::Dram, window.elapsed);
    let withheld = cpu.status == SourceStatus::Denied || dram.status == SourceStatus::Denied;
    let gpu = distrust_zero(tallies.gpu.reading(Domain::Gpu, window.elapsed), withheld);
    let ane = distrust_zero(tallies.ane.reading(Domain::Ane, window.elapsed), withheld);
    let combined_watts = combined(&cpu, &gpu, &ane);
    ChipEnergy {
        window_ms,
        cpu,
        gpu,
        ane,
        dram,
        combined_watts,
    }
}

fn all_domains(window_ms: u64, state: &SourceState) -> ChipEnergy {
    let reading = || DomainReading::without_value(state.clone());
    ChipEnergy {
        window_ms,
        cpu: reading(),
        gpu: reading(),
        ane: reading(),
        dram: reading(),
        combined_watts: None,
    }
}

fn distrust_zero(reading: DomainReading, withheld: bool) -> DomainReading {
    if withheld && reading.is_zero() {
        return DomainReading::without_value(SourceState::unknown(
            "a zero cannot be told from a withheld reading while the CPU or DRAM counter is withheld",
        ));
    }
    reading
}

fn combined(cpu: &DomainReading, gpu: &DomainReading, ane: &DomainReading) -> Option<f64> {
    let parts = [cpu, gpu, ane];
    parts.iter().all(|reading| reading.is_ok()).then(|| {
        round(
            parts.iter().filter_map(|reading| reading.watts).sum(),
            WATT_DIGITS,
        )
    })
}

/// Whether `name` is a channel that carries the energy of one of the chip domains.
pub(crate) fn is_tracked(name: &str) -> bool {
    domain_of(strip_die(name).0).is_some()
}

fn strip_die(name: &str) -> (&str, bool) {
    name.strip_prefix(DIE_PREFIX)
        .and_then(|rest| rest.split_once('_'))
        .filter(|(index, _)| !index.is_empty() && index.bytes().all(|byte| byte.is_ascii_digit()))
        .map_or((name, false), |(_, rest)| (rest, true))
}

fn domain_of(name: &str) -> Option<Domain> {
    match name {
        CPU_CHANNEL => Some(Domain::Cpu),
        GPU_CHANNEL => Some(Domain::Gpu),
        _ if is_numbered(name, ANE_CHANNEL_PREFIX) => Some(Domain::Ane),
        _ if is_numbered(name, DRAM_CHANNEL_PREFIX) => Some(Domain::Dram),
        _ => None,
    }
}

fn is_numbered(name: &str, prefix: &str) -> bool {
    name.strip_prefix(prefix)
        .is_some_and(|digits| digits.bytes().all(|byte| byte.is_ascii_digit()))
}

fn joules_per_unit(unit: &str) -> Option<f64> {
    JOULES_PER_UNIT
        .iter()
        .find_map(|(label, scale)| (*label == unit.trim()).then_some(*scale))
}

fn bounded(unit: &str) -> String {
    unit.chars().take(MAX_UNIT_CHARS).collect()
}

#[cfg(test)]
mod tests;
