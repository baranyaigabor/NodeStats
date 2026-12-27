//! Reads the real hardware of the machine the tests run on and prints what each section reports.
//!
//! The tests are ignored by default because their output depends on the machine. Run them with
//! `cargo test hardware::live -- --ignored --nocapture` on a host or a VM to see the payloads the
//! agent would send, and to confirm that a section stays within its size bound. The power test reads
//! the environment like the agent does, so `NODESTATS_NUT_HOST` turns the UPS adapter on.

use super::{gpu_details::GpuDetailsSection, power_devices::PowerSection};
use crate::{
    policy::{EntryPoint, Flags, PolicyHandle},
    scheduler::Context,
    sections::{MAX_SECTION_BYTES, SectionProvider},
};
use serde_json::Value;
use std::{env, sync::Arc, thread, time::Duration};

const SECTION_INTERVAL: Duration = Duration::from_secs(10);
const WINDOW_PAUSE: Duration = Duration::from_secs(2);
const COLLECTIONS: usize = 2;

/// Collects `section` a few times, as the scheduler does, and returns the last payload.
fn collect_live(section: &mut dyn SectionProvider) -> Value {
    let context = Context {
        interval: SECTION_INTERVAL,
    };
    let mut latest = None;
    for _ in 0..COLLECTIONS {
        latest = section.collect(&context);
        thread::sleep(WINDOW_PAUSE);
    }
    latest.unwrap_or(Value::Null)
}

/// Prints `payload` under the name of its section and checks the size bound of the registry.
fn print_section(name: &str, payload: &Value) {
    let text = serde_json::to_string_pretty(payload).unwrap();
    println!("=== {name} ({} bytes) ===\n{text}", text.len());
    assert!(
        text.len() < MAX_SECTION_BYTES,
        "{name} is larger than the registry accepts"
    );
}

#[cfg(target_os = "macos")]
#[test]
#[ignore = "reads the real hardware of this machine"]
fn the_apple_silicon_section_of_this_machine() {
    let mut section = super::apple_silicon::AppleSiliconSection::new();
    print_section("appleSilicon", &collect_live(&mut section));
}

#[test]
#[ignore = "reads the real hardware of this machine"]
fn the_gpu_details_section_of_this_machine() {
    let policy = Arc::new(PolicyHandle::load(
        EntryPoint::Host,
        None,
        Flags::default(),
        &|name| env::var(name).ok(),
    ));
    let mut section = GpuDetailsSection::new(&policy);
    print_section("gpuDetails", &collect_live(&mut section));
}

#[test]
#[ignore = "reads the real hardware of this machine"]
fn the_power_section_of_this_machine() {
    let handle = PolicyHandle::load(EntryPoint::Host, None, Flags::default(), &|name| {
        env::var(name).ok()
    });
    let mut section = PowerSection::new(handle);
    print_section("power", &collect_live(&mut section));
}
