//! Battery readings from the Windows battery classes of the `root/wmi` namespace.
//!
//! A bounded PowerShell query joins the static data, the full charge capacity, the cycle count and
//! the live status of each battery by instance name. The parser works on the JSON the query
//! prints, so it is tested on fixtures. Capacities are milliwatt hours, rates are milliwatts.

use super::model::{
    BatteryReading, CapacityBasis, ChargeState, DeviceKind, DeviceSource, PowerDevice,
    estimate_minutes, manufacture_date, plausible_temperature_c, serial_number,
};
use crate::hardware::{SourceState, round};
use serde::Deserialize;

#[cfg(windows)]
use crate::hardware::powershell;
#[cfg(windows)]
use std::time::Duration;

/// The longest the query may run.
#[cfg(windows)]
const QUERY_TIMEOUT: Duration = Duration::from_secs(10);
/// The most batteries one reading carries.
const MAX_BATTERIES: usize = 8;
const MILLI: f64 = 1e-3;
const KELVIN_OFFSET: f64 = 273.15;
/// WMI reports an unknown rate or voltage as the largest 32 bit value.
const UNKNOWN_U32: i64 = 0xFFFF_FFFF;
const MAX_TEXT_CHARS: usize = 64;

/// The query. It prints one JSON array with one object per battery.
#[cfg(windows)]
const QUERY: &str = r#"
[Console]::OutputEncoding=[Text.Encoding]::UTF8
$ErrorActionPreference='SilentlyContinue'
$static=@{}
foreach($s in Get-CimInstance -Namespace root/wmi BatteryStaticData){$static[$s.InstanceName]=$s}
$temp=@{}
try{foreach($t in Get-CimInstance -Namespace root/wmi BatteryTemperature -ErrorAction SilentlyContinue){$temp[$t.InstanceName]=$t.Temperature}}catch{}
$full=@{}
foreach($f in Get-CimInstance -Namespace root/wmi BatteryFullChargedCapacity){$full[$f.InstanceName]=$f.FullChargedCapacity}
$cycles=@{}
foreach($c in Get-CimInstance -Namespace root/wmi BatteryCycleCount){$cycles[$c.InstanceName]=$c.CycleCount}
$list=@()
foreach($b in Get-CimInstance -Namespace root/wmi BatteryStatus){
$i=$b.InstanceName
$list+=@{instance=$i;manufacturer=$static[$i].ManufactureName;model=$static[$i].DeviceName;chemistry=$static[$i].Chemistry;serialNumber=$(if($null -ne $static[$i].SerialNumber){"$($static[$i].SerialNumber)"});manufactureYear=$static[$i].ManufactureDate.Year;manufactureMonth=$static[$i].ManufactureDate.Month;manufactureDay=$static[$i].ManufactureDate.Day;temperatureDk=$temp[$i];designMwh=$static[$i].DesignedCapacity;fullMwh=$full[$i];cycleCount=$cycles[$i];remainingMwh=$b.RemainingCapacity;voltageMv=$b.Voltage;chargeRateMw=$b.ChargeRate;dischargeRateMw=$b.DischargeRate;charging=[bool]$b.Charging;discharging=[bool]$b.Discharging;powerOnline=[bool]$b.PowerOnline}
}
ConvertTo-Json -InputObject @($list) -Compress -Depth 3
"#;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Row {
    instance: String,
    manufacturer: Option<String>,
    model: Option<String>,
    chemistry: Option<String>,
    /// Sensitive. Never logged. May arrive as a string or integer from WMI.
    #[serde(default, deserialize_with = "deserialize_optional_string_or_number")]
    serial_number: Option<String>,
    manufacture_year: Option<f64>,
    manufacture_month: Option<f64>,
    manufacture_day: Option<f64>,
    /// Tenths of a Kelvin, from `root/wmi BatteryTemperature`. Absent on most machines.
    temperature_dk: Option<f64>,
    design_mwh: Option<i64>,
    full_mwh: Option<i64>,
    cycle_count: Option<i64>,
    remaining_mwh: Option<i64>,
    voltage_mv: Option<i64>,
    charge_rate_mw: Option<i64>,
    discharge_rate_mw: Option<i64>,
    #[serde(default)]
    charging: bool,
    #[serde(default)]
    discharging: bool,
    #[serde(default)]
    power_online: bool,
}

/// Queries the batteries of this machine.
#[cfg(windows)]
pub(crate) fn read() -> BatteryReading {
    match powershell::run_json(QUERY, QUERY_TIMEOUT) {
        Some(bytes) => parse(&bytes),
        None => BatteryReading {
            devices: Vec::new(),
            mains_online: None,
            state: SourceState::unknown("the battery query did not finish in time"),
        },
    }
}

/// Turns the JSON of the query into devices.
///
/// Anything that is not a JSON array of battery objects is an unreadable source. An empty array is
/// a machine without a battery.
pub(crate) fn parse(json: &[u8]) -> BatteryReading {
    let Ok(rows) = serde_json::from_slice::<Vec<Row>>(json) else {
        return BatteryReading {
            devices: Vec::new(),
            mains_online: None,
            state: SourceState::unknown("the battery query returned unexpected output"),
        };
    };
    if rows.is_empty() {
        return BatteryReading::none("no battery is present");
    }
    let mut devices: Vec<PowerDevice> = rows.iter().take(MAX_BATTERIES).map(device).collect();
    devices.sort_by(|left, right| left.id.cmp(&right.id));
    let mains_online = Some(rows.iter().any(|row| row.power_online));
    BatteryReading {
        devices,
        mains_online,
        state: SourceState::ok(),
    }
}

fn device(row: &Row) -> PowerDevice {
    let id = format!("wmi:{}", sanitize(&row.instance));
    let mut device = PowerDevice::new(id, DeviceKind::Battery, DeviceSource::Wmi);
    device.name = Some(sanitize(&row.instance));
    device.manufacturer = text(row.manufacturer.as_deref());
    device.model = text(row.model.as_deref());
    device.technology = text(row.chemistry.as_deref());
    device.serial_number = row.serial_number.as_deref().and_then(serial_number);
    device.manufacture_date = match (
        row.manufacture_year,
        row.manufacture_month,
        row.manufacture_day,
    ) {
        (Some(year), Some(month), Some(day)) => manufacture_date(year, month, day),
        _ => None,
    };
    // BatteryTemperature is in tenths of a Kelvin.
    device.temperature_c = row
        .temperature_dk
        .and_then(|deci_kelvin| plausible_temperature_c(deci_kelvin / 10.0 - KELVIN_OFFSET));
    device.cycle_count = row
        .cycle_count
        .filter(|cycles| *cycles >= 0 && *cycles != UNKNOWN_U32)
        .and_then(|cycles| u32::try_from(cycles).ok());
    device.design_wh = milli_watt_hours(row.design_mwh);
    device.full_charge_wh = milli_watt_hours(row.full_mwh);
    device.current_wh = milli_watt_hours(row.remaining_mwh);
    if device.design_wh.is_some() || device.full_charge_wh.is_some() || device.current_wh.is_some()
    {
        device.capacity_basis = Some(CapacityBasis::Reported);
    }
    device.voltage_v = row
        .voltage_mv
        .filter(|millivolts| *millivolts > 0 && *millivolts != UNKNOWN_U32)
        .map(|millivolts| millivolts as f64 * MILLI);
    device.ac_online = Some(row.power_online);
    device.percent = match (device.current_wh, device.full_charge_wh) {
        (Some(now), Some(full)) if full > 0.0 => Some(round(100.0 * now / full, 1).min(100.0)),
        _ => None,
    };
    device.state = Some(charge_state(row, device.percent));
    device.charge_rate_w = charge_rate(row);
    apply_times(&mut device);
    device.derive_health();
    device
}

fn charge_state(row: &Row, percent: Option<f64>) -> ChargeState {
    if row.charging {
        ChargeState::Charging
    } else if row.discharging {
        ChargeState::Discharging
    } else if row.power_online {
        match percent {
            Some(percent) if percent >= 100.0 => ChargeState::Full,
            _ => ChargeState::NotCharging,
        }
    } else {
        ChargeState::Unknown
    }
}

fn charge_rate(row: &Row) -> Option<f64> {
    let milliwatts = |rate: Option<i64>| {
        rate.filter(|rate| (0..UNKNOWN_U32).contains(rate))
            .map(|rate| rate as f64 * MILLI)
    };
    if row.charging {
        milliwatts(row.charge_rate_mw).map(|watts| round(watts, 3))
    } else if row.discharging {
        milliwatts(row.discharge_rate_mw).map(|watts| round(-watts, 3))
    } else {
        None
    }
}

fn apply_times(device: &mut PowerDevice) {
    let Some(rate) = device.charge_rate_w else {
        return;
    };
    device.time_to_empty_minutes =
        estimate_minutes(None, device.state == Some(ChargeState::Discharging), || {
            device.current_wh.map(|wh| wh / -rate)
        });
    device.time_to_full_minutes =
        estimate_minutes(None, device.state == Some(ChargeState::Charging), || {
            let (full, now) = (device.full_charge_wh?, device.current_wh?);
            Some((full - now).max(0.0) / rate)
        });
}

fn milli_watt_hours(value: Option<i64>) -> Option<f64> {
    value
        .filter(|value| *value > 0 && *value != UNKNOWN_U32)
        .map(|value| round(value as f64 * MILLI, 3))
}

fn sanitize(text: &str) -> String {
    text.chars()
        .take(MAX_TEXT_CHARS)
        .map(|character| {
            if character.is_ascii_alphanumeric() {
                character
            } else {
                '_'
            }
        })
        .collect()
}

fn deserialize_optional_string_or_number<'de, D>(
    deserializer: D,
) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value: Option<serde_json::Value> = Option::deserialize(deserializer)?;
    Ok(match value {
        Some(serde_json::Value::String(s)) => Some(s),
        Some(serde_json::Value::Number(n)) => Some(n.to_string()),
        _ => None,
    })
}

fn text(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(|text| text.chars().take(MAX_TEXT_CHARS).collect())
}

#[cfg(test)]
mod tests;
