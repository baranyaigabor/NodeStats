use super::*;
use serde_json::json;

const GIB: u64 = 1024 * 1024 * 1024;

fn swap(total: u64, used: u64) -> Result<RawSwap, Failure> {
    Ok(RawSwap {
        total_bytes: total,
        used_bytes: used,
        encrypted: true,
    })
}

fn raw(level: i32, free: i32) -> RawPressure {
    RawPressure {
        level: Ok(level),
        free_percent: Ok(free),
        swap: swap(21 * GIB, 19 * GIB),
    }
}

#[test]
fn the_three_pressure_codes_of_the_kernel_are_named() {
    let cases = [
        (1, PressureLevel::Normal),
        (2, PressureLevel::Warning),
        (4, PressureLevel::Critical),
    ];
    for (code, level) in cases {
        let (pressure, state) = interpret(&raw(code, 50));
        assert_eq!(pressure.level, Some(level));
        assert_eq!(state, SourceState::ok());
    }
}

#[test]
fn a_healthy_reading_carries_free_memory_and_swap() {
    let (pressure, _) = interpret(&raw(1, 50));

    assert_eq!(pressure.free_percent, Some(50));
    assert_eq!(pressure.swap_total_bytes, Some(21 * GIB));
    assert_eq!(pressure.swap_used_bytes, Some(19 * GIB));
    assert_eq!(pressure.swap_encrypted, Some(true));
}

#[test]
fn an_unknown_pressure_code_is_left_out_and_named() {
    let (pressure, state) = interpret(&raw(3, 50));

    assert_eq!(pressure.level, None);
    assert_eq!(pressure.free_percent, Some(50));
    assert_eq!(state.status, SourceStatus::Ok);
    assert_eq!(state.reason.as_deref(), Some("no reading for: level"));
}

#[test]
fn out_of_range_values_are_dropped() {
    let mut reading = raw(1, 250);
    reading.swap = swap(GIB, 2 * GIB);

    let (pressure, state) = interpret(&reading);

    assert_eq!(pressure.free_percent, None);
    assert_eq!(pressure.swap_used_bytes, None);
    assert_eq!(
        state.reason.as_deref(),
        Some("no reading for: freePercent, swap")
    );
}

#[test]
fn zero_swap_is_a_real_value() {
    let mut reading = raw(1, 0);
    reading.swap = swap(0, 0);

    let (pressure, _) = interpret(&reading);

    assert_eq!(pressure.free_percent, Some(0));
    assert_eq!(pressure.swap_total_bytes, Some(0));
    assert_eq!(pressure.swap_used_bytes, Some(0));
}

#[test]
fn a_partly_missing_kernel_keeps_the_source_ok() {
    let reading = RawPressure {
        level: Ok(1),
        free_percent: Err(Failure::Missing),
        swap: Err(Failure::Denied),
    };

    let (pressure, state) = interpret(&reading);

    assert_eq!(pressure.level, Some(PressureLevel::Normal));
    assert_eq!(state.status, SourceStatus::Ok);
    assert_eq!(
        state.reason.as_deref(),
        Some("no reading for: freePercent, swap")
    );
}

#[test]
fn nothing_readable_is_classified_by_the_failures() {
    let all = |failure| RawPressure {
        level: Err(failure),
        free_percent: Err(failure),
        swap: Err(failure),
    };

    assert_eq!(
        interpret(&all(Failure::Missing)).1.status,
        SourceStatus::Unsupported
    );
    assert_eq!(
        interpret(&all(Failure::Denied)).1.status,
        SourceStatus::Denied
    );
    assert_eq!(
        interpret(&all(Failure::Other)).1.status,
        SourceStatus::Unknown
    );
    let mixed = RawPressure {
        level: Err(Failure::Missing),
        free_percent: Err(Failure::Other),
        swap: Err(Failure::Missing),
    };
    assert_eq!(interpret(&mixed).1.status, SourceStatus::Unknown);
}

#[test]
fn serialization_uses_camel_case_and_leaves_out_missing_values() {
    let (pressure, _) = interpret(&raw(2, 7));

    assert_eq!(
        serde_json::to_value(pressure).unwrap(),
        json!({
            "level": "warning",
            "freePercent": 7,
            "swapTotalBytes": 21 * GIB,
            "swapUsedBytes": 19 * GIB,
            "swapEncrypted": true
        })
    );
    assert_eq!(
        serde_json::to_value(MemoryPressure::default()).unwrap(),
        json!({})
    );
}
