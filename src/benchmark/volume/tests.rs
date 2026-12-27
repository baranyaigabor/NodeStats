use super::*;
use crate::benchmark::{model::is_volume_key, scratch::Scratch};
use std::fs;

const GIB: u64 = 1 << 30;

fn volume_at(mount_point: &Path, file_system: &str) -> Mounted {
    Mounted {
        mount_point: mount_point.to_path_buf(),
        file_system: file_system.to_owned(),
        read_only: false,
        available: 10 * GIB,
    }
}

#[test]
fn a_local_writable_volume_with_room_resolves_to_its_key_and_mount_point() {
    let dir = tempfile::tempdir().unwrap();
    let volumes = [volume_at(dir.path(), "apfs")];
    let target = resolve(&key_of(dir.path()), &volumes, GIB).unwrap();
    assert_eq!(target.key, key_of(dir.path()));
    assert_eq!(target.mount_point, dir.path());
    assert_eq!(target.label, dir.path().to_string_lossy());
}

#[test]
fn an_unknown_key_is_refused_with_the_reason() {
    let dir = tempfile::tempdir().unwrap();
    let volumes = [volume_at(dir.path(), "apfs")];
    let refusal = resolve("00000000", &volumes, GIB).unwrap_err();
    assert_eq!(refusal, Refusal::Unknown);
    assert!(refusal.to_string().contains("no mounted volume"));
}

#[test]
fn network_virtual_read_only_and_full_volumes_are_refused() {
    let dir = tempfile::tempdir().unwrap();
    let key = key_of(dir.path());
    let label = dir.path().to_string_lossy().into_owned();

    let network = [volume_at(dir.path(), "smbfs")];
    assert_eq!(
        resolve(&key, &network, GIB).unwrap_err(),
        Refusal::Network(label.clone())
    );

    let virtual_fs = [volume_at(dir.path(), "devfs")];
    assert_eq!(
        resolve(&key, &virtual_fs, GIB).unwrap_err(),
        Refusal::Virtual(label.clone())
    );

    let mut read_only = volume_at(dir.path(), "apfs");
    read_only.read_only = true;
    assert_eq!(
        resolve(&key, &[read_only], GIB).unwrap_err(),
        Refusal::ReadOnly(label.clone())
    );

    let mut full = volume_at(dir.path(), "apfs");
    full.available = GIB;
    assert_eq!(
        resolve(&key, &[full], 2 * GIB).unwrap_err(),
        Refusal::Space {
            label,
            available: GIB,
            needed: 2 * GIB,
        }
    );
}

#[test]
fn a_path_that_is_not_a_directory_is_refused_as_unknown() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("plain.txt");
    fs::write(&file, b"x").unwrap();
    let volumes = [volume_at(&file, "apfs")];
    assert_eq!(
        resolve(&key_of(&file), &volumes, GIB).unwrap_err(),
        Refusal::Unknown
    );
}

#[test]
fn a_permission_error_on_the_volume_is_named_as_not_writable() {
    let target = Target {
        key: String::from("00000001"),
        label: String::from("/Volumes/Archive"),
        mount_point: PathBuf::from("/Volumes/Archive"),
    };
    let denied = io::Error::from(io::ErrorKind::PermissionDenied);
    assert_eq!(
        write_refusal(&target, &denied),
        Some(Refusal::NotWritable(String::from("/Volumes/Archive")))
    );
    assert_eq!(write_refusal(&target, &io::Error::other("disk")), None);
}

#[test]
fn volume_keys_have_eight_lower_case_hex_digits() {
    assert!(is_volume_key(&key_of(Path::new("/Volumes/Archive"))));
    assert!(is_volume_key("0a1b2c3d"));
    for bad in [
        "",
        "0A1B2C3D",
        "0a1b2c3",
        "0a1b2c3dd",
        "/Volumes",
        "0a1b2c3g",
    ] {
        assert!(!is_volume_key(bad), "{bad}");
    }
}

#[test]
fn a_scratch_directory_on_a_volume_is_private_and_removed_with_its_parent() {
    let mount = tempfile::tempdir().unwrap();
    let parent = mount.path().join(VOLUME_DIRECTORY);
    {
        let scratch = Scratch::on_volume(mount.path(), "run-one").unwrap();
        assert_eq!(scratch.path(), parent.join("run-run-one"));
        fs::write(
            scratch.path().join(crate::benchmark::scratch::TEST_FILE),
            b"data",
        )
        .unwrap();
        assert!(scratch.path().is_dir());
    }
    assert!(
        !parent.exists(),
        "the empty benchmark directory is removed too"
    );
    assert!(mount.path().is_dir(), "the volume itself is never removed");
}

#[cfg(unix)]
#[test]
fn a_scratch_directory_is_refused_when_the_benchmark_directory_is_a_symbolic_link() {
    let mount = tempfile::tempdir().unwrap();
    let elsewhere = tempfile::tempdir().unwrap();
    fs::write(elsewhere.path().join("keep.txt"), b"keep").unwrap();
    std::os::unix::fs::symlink(elsewhere.path(), mount.path().join(VOLUME_DIRECTORY)).unwrap();
    assert!(Scratch::on_volume(mount.path(), "run-one").is_err());
    assert_eq!(
        fs::read(elsewhere.path().join("keep.txt")).unwrap(),
        b"keep"
    );
    assert_eq!(fs::read_dir(elsewhere.path()).unwrap().count(), 1);
}

#[test]
fn a_scratch_directory_is_refused_when_the_benchmark_name_is_a_file() {
    let mount = tempfile::tempdir().unwrap();
    fs::write(mount.path().join(VOLUME_DIRECTORY), b"not ours").unwrap();
    assert!(Scratch::on_volume(mount.path(), "run-one").is_err());
    assert_eq!(
        fs::read(mount.path().join(VOLUME_DIRECTORY)).unwrap(),
        b"not ours"
    );
}

#[test]
fn a_sweep_removes_only_our_leftovers_and_keeps_everything_else() {
    let mount = tempfile::tempdir().unwrap();
    let parent = mount.path().join(VOLUME_DIRECTORY);
    let leftover = parent.join("run-0123abcd");
    fs::create_dir_all(&leftover).unwrap();
    fs::write(leftover.join(crate::benchmark::scratch::TEST_FILE), b"x").unwrap();

    let foreign = parent.join("run-notes");
    fs::create_dir_all(&foreign).unwrap();
    fs::write(foreign.join("notes.txt"), b"mine").unwrap();

    let stray = parent.join("readme.txt");
    fs::write(&stray, b"keep").unwrap();

    assert_eq!(sweep_volume(mount.path()), 1);
    assert!(!leftover.exists());
    assert_eq!(fs::read(foreign.join("notes.txt")).unwrap(), b"mine");
    assert_eq!(fs::read(&stray).unwrap(), b"keep");
    assert!(
        parent.is_dir(),
        "the directory stays while anything else is in it"
    );
}

#[cfg(unix)]
#[test]
fn a_sweep_removes_a_link_without_following_it() {
    let mount = tempfile::tempdir().unwrap();
    let outside = tempfile::tempdir().unwrap();
    fs::write(outside.path().join("victim.bin"), b"victim").unwrap();
    let parent = mount.path().join(VOLUME_DIRECTORY);
    fs::create_dir_all(&parent).unwrap();
    std::os::unix::fs::symlink(outside.path(), parent.join("run-0123abcd")).unwrap();

    assert_eq!(sweep_volume(mount.path()), 1);
    assert!(!parent.join("run-0123abcd").exists());
    assert_eq!(
        fs::read(outside.path().join("victim.bin")).unwrap(),
        b"victim"
    );
    assert!(!parent.exists());
}

#[cfg(unix)]
#[test]
fn a_sweep_does_nothing_to_a_benchmark_name_that_is_not_our_directory() {
    let mount = tempfile::tempdir().unwrap();
    let elsewhere = tempfile::tempdir().unwrap();
    let leftover = elsewhere.path().join("run-0123abcd");
    fs::create_dir_all(&leftover).unwrap();
    fs::write(leftover.join(crate::benchmark::scratch::TEST_FILE), b"x").unwrap();
    std::os::unix::fs::symlink(elsewhere.path(), mount.path().join(VOLUME_DIRECTORY)).unwrap();

    assert_eq!(sweep_volume(mount.path()), 0);
    assert!(leftover.exists());
}

#[test]
fn a_remembered_volume_is_swept_by_the_next_run_and_forgotten() {
    let state = tempfile::tempdir().unwrap();
    let mount = tempfile::tempdir().unwrap();
    let parent = mount.path().join(VOLUME_DIRECTORY);
    let leftover = parent.join("run-0123abcd");
    fs::create_dir_all(&leftover).unwrap();
    fs::write(leftover.join(crate::benchmark::scratch::TEST_FILE), b"x").unwrap();

    let pending = Pending::new(state.path());
    pending.remember(mount.path()).unwrap();
    assert_eq!(pending.sweep_when(|_| true), 1);
    assert!(!leftover.exists());
    assert_eq!(
        pending.sweep_when(|_| true),
        0,
        "a swept volume is no longer remembered"
    );
}

#[test]
fn a_volume_without_its_leftover_or_with_one_that_stays_is_still_remembered() {
    let state = tempfile::tempdir().unwrap();
    let mount = tempfile::tempdir().unwrap();
    let pending = Pending::new(state.path());
    pending.remember(mount.path()).unwrap();

    // Another drive can be mounted at this path, so the one with the leftover may still come back.
    assert_eq!(pending.sweep_when(|_| true), 0);
    assert_eq!(pending.list(), vec![mount.path().to_path_buf()]);

    // A directory with a foreign file is never removed.
    let leftover = mount.path().join(VOLUME_DIRECTORY).join("run-0123abcd");
    fs::create_dir_all(&leftover).unwrap();
    fs::write(leftover.join("notes.txt"), b"x").unwrap();
    assert_eq!(pending.sweep_when(|_| true), 0);
    assert_eq!(pending.list(), vec![mount.path().to_path_buf()]);
}

#[test]
fn a_volume_that_is_not_mounted_is_kept_by_the_sweep_and_never_forgotten() {
    let state = tempfile::tempdir().unwrap();
    let mount = tempfile::tempdir().unwrap();
    let leftover = mount.path().join(VOLUME_DIRECTORY).join("run-0123abcd");
    fs::create_dir_all(&leftover).unwrap();
    fs::write(leftover.join(crate::benchmark::scratch::TEST_FILE), b"x").unwrap();
    let pending = Pending::new(state.path());
    pending.remember(mount.path()).unwrap();

    // A plain directory is not a mounted volume, so nothing is swept and the volume stays remembered.
    assert_eq!(pending.sweep(), 0);
    assert!(leftover.exists());
    pending.forget(mount.path(), "ffffffff");
    assert_eq!(pending.list(), vec![mount.path().to_path_buf()]);
}

#[test]
fn a_directory_that_is_not_a_mount_point_is_not_a_mounted_volume() {
    let dir = tempfile::tempdir().unwrap();
    assert!(!is_mounted(dir.path()));
    assert!(!is_mounted(&dir.path().join("missing")));
}

#[test]
fn a_volume_that_is_not_mounted_stays_remembered_for_a_later_run() {
    let state = tempfile::tempdir().unwrap();
    let gone = tempfile::tempdir().unwrap();
    let gone_path = gone.path().to_path_buf();
    let pending = Pending::new(state.path());
    pending.remember(&gone_path).unwrap();
    drop(gone);
    assert_eq!(pending.sweep(), 0);
    let kept = Pending::new(state.path()).list();
    assert_eq!(kept, vec![gone_path]);
}

#[test]
fn a_volume_whose_run_directory_is_still_there_is_not_forgotten() {
    let state = tempfile::tempdir().unwrap();
    let mount = tempfile::tempdir().unwrap();
    let leftover = mount.path().join(VOLUME_DIRECTORY).join("run-0123abcd");
    fs::create_dir_all(&leftover).unwrap();
    let pending = Pending::new(state.path());
    pending.remember(mount.path()).unwrap();
    pending.forget_when(mount.path(), "0123abcd", |_| true);
    assert_eq!(pending.list(), vec![mount.path().to_path_buf()]);
    pending.forget_when(mount.path(), "ffffffff", |_| true);
    assert!(pending.list().is_empty());
}

#[test]
fn a_sweep_also_removes_the_attribute_file_macos_leaves_beside_the_test_file() {
    let mount = tempfile::tempdir().unwrap();
    let leftover = mount.path().join(VOLUME_DIRECTORY).join("run-0123abcd");
    fs::create_dir_all(&leftover).unwrap();
    let test_file = crate::benchmark::scratch::TEST_FILE;
    fs::write(leftover.join(test_file), b"x").unwrap();
    fs::write(leftover.join(format!("._{test_file}")), b"x").unwrap();
    assert_eq!(sweep_volume(mount.path()), 1);
    assert!(!mount.path().join(VOLUME_DIRECTORY).exists());
}
