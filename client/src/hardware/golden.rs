//! Golden JSON files that fix the wire shape of the hardware sections.
//!
//! The same files are parsed by the contract test `shared/test/hardware-sections.test.mjs`, so the
//! agent and the zod schemas cannot drift apart. The files are embedded in the test binary, so it
//! runs on a machine that has no source tree. Setting `NODESTATS_UPDATE_GOLDEN` rewrites the files
//! from the current output instead of comparing; `pnpm format` brings them into the style of the
//! repository afterwards.

use serde_json::Value;
use std::{env, fs, path::PathBuf};

const UPDATE_VARIABLE: &str = "NODESTATS_UPDATE_GOLDEN";
const GOLDEN_DIRECTORY: &str = "src/hardware/golden";

/// Asserts that `$actual` equals the golden file `$name`, which is embedded at compile time.
macro_rules! assert_golden {
    ($name:literal, $actual:expr $(,)?) => {
        $crate::hardware::golden::assert_matches(
            $name,
            include_str!(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/src/hardware/golden/",
                $name,
                ".json"
            )),
            $actual,
        )
    };
}
pub(crate) use assert_golden;

fn path_of(name: &str) -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join(GOLDEN_DIRECTORY)
        .join(format!("{name}.json"))
}

/// Asserts that `actual` equals `embedded`, the content of the golden file called `name`.
pub(crate) fn assert_matches(name: &str, embedded: &str, actual: &Value) {
    if env::var_os(UPDATE_VARIABLE).is_some() {
        let text = serde_json::to_string_pretty(actual).expect("a value serializes");
        fs::write(path_of(name), format!("{text}\n")).expect("the golden file is writable");
        return;
    }
    let expected: Value = serde_json::from_str(embedded).expect("a golden file is valid JSON");
    assert_eq!(actual, &expected, "golden file {name}");
}
