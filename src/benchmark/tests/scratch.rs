use crate::benchmark::scratch::without_verbatim_prefix;
use std::path::PathBuf;

fn simplified(path: &str) -> PathBuf {
    without_verbatim_prefix(PathBuf::from(path))
}

#[test]
fn a_verbatim_local_path_becomes_the_ordinary_drive_path() {
    assert_eq!(
        simplified(r"\\?\C:\Users\baran\state"),
        PathBuf::from(r"C:\Users\baran\state")
    );
}

#[test]
fn a_verbatim_network_path_becomes_the_ordinary_share_path() {
    assert_eq!(
        simplified(r"\\?\UNC\host\share\state"),
        PathBuf::from(r"\\host\share\state")
    );
}

#[test]
fn ordinary_paths_are_returned_unchanged() {
    for path in [r"C:\Users\baran", "/var/lib/nodestats", r"\\host\share", ""] {
        assert_eq!(simplified(path), PathBuf::from(path), "{path}");
    }
}
