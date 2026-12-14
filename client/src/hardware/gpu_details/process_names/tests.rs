use super::*;

#[test]
fn the_current_process_has_a_name() {
    let names = resolve(&[std::process::id()]);
    assert!(
        names
            .get(&std::process::id())
            .is_some_and(|name| !name.is_empty())
    );
}

#[test]
fn a_vanished_process_has_no_name_and_no_error() {
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .arg("--help")
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let pid = child.id();
    child.wait().unwrap();
    assert!(!resolve(&[pid]).contains_key(&pid));
}

#[test]
fn no_pids_resolve_to_nothing() {
    assert!(resolve(&[]).is_empty());
}
