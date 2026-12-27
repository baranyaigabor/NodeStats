//! Links each mounted volume to the physical drive it sits on, so the queue and latency readings of
//! the drive are also reported under the volume.
//!
//! The I/O counters are keyed by the device name, while volumes are keyed by their mount point. This
//! module resolves the mount point to its whole drive and copies the drive's rows under the volume
//! key with the scope [`PHYSICAL_DRIVE_SCOPE`], so every volume on one drive shows the same values.
//!
//! The resolution is pure over the text the operating system provides: the mount table and sysfs on
//! Linux, the I/O registry on macOS, and the disk extents on Windows. Only the functions that read
//! that text touch the operating system. Network, virtual and unresolvable mounts resolve to nothing.

use crate::metrics::{Metric, id};
use std::time::{Duration, Instant};

#[cfg(any(target_os = "macos", test))]
use std::collections::HashSet;
#[cfg(any(target_os = "macos", target_os = "linux", test))]
use std::collections::{BTreeSet, HashMap};
#[cfg(any(target_os = "linux", test))]
use std::{fs, path::Path};

/// Scope of a reading that describes the whole physical drive behind a volume, not the volume alone.
pub(crate) const PHYSICAL_DRIVE_SCOPE: &str = "physical drive";

/// Reason shown for a volume that spans several drives, where no single drive reading applies.
const SEVERAL_DRIVES: &str =
    "This volume spans several physical drives, so no single drive reading applies.";

/// How long a resolved mapping is kept when the mount points have not changed. Windows gives no cheap sign of a
/// drive that came back under another number, so its mapping is resolved again sooner.
const REFRESH_INTERVAL: Duration = Duration::from_secs(if cfg!(windows) { 30 } else { 300 });

/// The readings a volume takes from its drive: the key suffix, the label and the unit.
const DRIVE_READINGS: [(&str, &str, &str); 10] = [
    ("latency.read", "read latency", "ms"),
    ("latency.write", "write latency", "ms"),
    ("queue_depth", "average queue depth", "ops"),
    ("inflight", "operations in flight", "ops"),
    ("iops.read", "read operations per second", "ops/s"),
    ("iops.write", "write operations per second", "ops/s"),
    ("errors.read", "read errors", "count"),
    ("errors.write", "write errors", "count"),
    ("retries.read", "read retries", "count"),
    ("retries.write", "write retries", "count"),
];

/// Whether this platform reports a reading of the drive at all. Only macOS counts errors and retries per drive,
/// so the other platforms show no row for them, not a zero.
fn offered(suffix: &str) -> bool {
    cfg!(target_os = "macos")
        || !matches!(
            suffix,
            "errors.read" | "errors.write" | "retries.read" | "retries.write"
        )
}

/// The physical drive of one volume.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Drive {
    /// The device name the I/O counters use: a BSD name, a block device name or a PDH instance.
    #[cfg_attr(
        not(any(target_os = "macos", target_os = "linux", test)),
        allow(dead_code)
    )]
    Named(String),
    /// The disk number of a Windows volume. The PDH instance whose leading number matches is its drive.
    #[cfg_attr(not(any(windows, test)), allow(dead_code))]
    Number(u32),
    /// The volume spans several drives, so no single drive reading applies.
    #[cfg_attr(
        not(any(target_os = "macos", target_os = "linux", windows, test)),
        allow(dead_code)
    )]
    Several,
}

/// One volume and the drive it sits on.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Link {
    /// Key prefix of the volume, `storage.<id(mount point)>`.
    pub prefix: String,
    /// Mount point, used in the labels of the copied readings.
    pub label: String,
    pub drive: Drive,
}

/// The volume to drive links, kept between samples. The operating system is asked again only when the
/// mount points or the devices behind them change, or the last answer is older than
/// [`REFRESH_INTERVAL`]. A drive that is plugged in again keeps its mount point but can get another
/// device name, and its old name can go to another drive.
#[derive(Default)]
pub(crate) struct Mapping {
    mounts: Vec<String>,
    devices: String,
    resolved: Option<Instant>,
    links: Vec<Link>,
}

impl Mapping {
    /// The links of `mounts` as of `now`.
    pub(crate) fn links(&mut self, mounts: &[String], now: Instant) -> &[Link] {
        self.links_with(mounts, mounted_devices(), now, resolve)
    }

    fn links_with(
        &mut self,
        mounts: &[String],
        devices: String,
        now: Instant,
        answer: impl FnOnce(&[String]) -> Vec<Link>,
    ) -> &[Link] {
        let stale = self
            .resolved
            .is_none_or(|at| now.saturating_duration_since(at) >= REFRESH_INTERVAL);
        if stale || self.mounts != mounts || self.devices != devices {
            self.links = answer(mounts);
            self.mounts = mounts.to_vec();
            self.devices = devices;
            self.resolved = Some(now);
        }
        &self.links
    }
}

/// The device behind every mount point as one text, cheap enough to compare on each collection.
#[cfg(target_os = "macos")]
fn mounted_devices() -> String {
    let mut pairs: Vec<String> = crate::macos::mount_devices()
        .into_iter()
        .map(|(mount, device)| format!("{mount}\0{device}"))
        .collect();
    pairs.sort_unstable();
    pairs.join("\n")
}

/// The device behind every mount point as one text, cheap enough to compare on each collection.
#[cfg(target_os = "linux")]
fn mounted_devices() -> String {
    fs::read_to_string("/proc/self/mountinfo").unwrap_or_default()
}

/// Other platforms have no cheap mount table, so only the mount points and the age count there.
#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn mounted_devices() -> String {
    String::new()
}

/// Copies the readings of each volume's drive under the volume key. A volume on one drive gets that
/// drive's readings with the physical drive scope. A volume on several drives gets a missing reading
/// for each field, with the reason. A drive without a reading in `io` gets no row.
pub(crate) fn drive_rows(links: &[Link], io: &[Metric]) -> Vec<Metric> {
    let mut rows = Vec::new();
    for link in links {
        let device = match &link.drive {
            Drive::Named(name) => Some(name.clone()),
            Drive::Number(number) => io
                .iter()
                .filter_map(|metric| crate::io_metrics::device_name(&metric.label))
                .find(|name| pdh_disk_number(name) == Some(*number))
                .map(str::to_owned),
            Drive::Several => None,
        };
        for (suffix, label, unit) in DRIVE_READINGS {
            let key = format!("{}.{suffix}", link.prefix);
            // The same name as the volume rows of `devices.rs` use.
            let volume = if link.label == "/" {
                "Root volume"
            } else {
                &link.label
            };
            let volume_label = format!("{volume} {label}");
            if link.drive == Drive::Several {
                if offered(suffix) {
                    rows.push(Metric::missing(
                        &key,
                        &volume_label,
                        "storage",
                        unit,
                        PHYSICAL_DRIVE_SCOPE,
                        SEVERAL_DRIVES,
                    ));
                }
                continue;
            }
            let Some(device) = &device else { continue };
            let source = format!("storage.{}.{suffix}", id(device));
            if let Some(value) = io
                .iter()
                .find(|metric| metric.key == source)
                .and_then(|metric| metric.value)
            {
                rows.push(Metric::new(
                    key,
                    volume_label,
                    "storage",
                    unit,
                    value,
                    PHYSICAL_DRIVE_SCOPE,
                ));
            }
        }
    }
    rows
}

/// The disk number a PDH PhysicalDisk instance starts with, as in `0 C: D:`. `_Total` has none.
pub(crate) fn pdh_disk_number(instance: &str) -> Option<u32> {
    let digits = instance.split(' ').next()?;
    if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    digits.parse().ok()
}

/// The single drive of a volume, [`Drive::Several`] for a volume that spans more, or none.
#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn drive_from(drives: BTreeSet<String>) -> Option<Drive> {
    match drives.len() {
        0 => None,
        1 => drives.into_iter().next().map(Drive::Named),
        _ => Some(Drive::Several),
    }
}

/// The link of a mount point to its drive.
#[cfg(any(target_os = "macos", target_os = "linux", windows, test))]
fn link(mount: &str, drive: Drive) -> Link {
    Link {
        prefix: format!("storage.{}", id(mount)),
        label: mount.to_owned(),
        drive,
    }
}

/// The name one slice up: `disk3s1s1` is a snapshot of `disk3s1`, and `disk3s1` a slice of `disk3`.
#[cfg(any(target_os = "macos", test))]
fn slice_parent(name: &str) -> Option<&str> {
    let (parent, digits) = name.rsplit_once('s')?;
    let numbered = !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit());
    (numbered && parent.starts_with("disk") && parent.len() > "disk".len()).then_some(parent)
}

/// The drive a device name belongs to. `parents` maps each media object of the I/O registry to the media
/// objects directly above it. A media object without any above is a whole physical disk. A container lists
/// its physical stores, so the walk ends at the disks under the volume. A name the registry does not list,
/// such as a snapshot, is looked up under its volume.
#[cfg(any(target_os = "macos", test))]
fn drive_of_media(parents: &HashMap<String, Vec<String>>, device: &str) -> Option<Drive> {
    let mut start = device;
    while !parents.contains_key(start) {
        start = slice_parent(start)?;
    }
    let mut roots = BTreeSet::new();
    let mut seen = HashSet::new();
    let mut pending = vec![start];
    while let Some(name) = pending.pop() {
        if !seen.insert(name) {
            continue;
        }
        match parents.get(name) {
            Some(above) if !above.is_empty() => {
                pending.extend(above.iter().map(String::as_str));
            }
            Some(_) => {
                roots.insert(name.to_owned());
            }
            None => {}
        }
    }
    drive_from(roots)
}

/// The device and the source of one mount point in a mount table.
#[cfg(any(target_os = "linux", test))]
struct MountSource {
    /// The major and minor number of the device. Btrfs reports zero, which names no device.
    device: Option<(u32, u32)>,
    source: String,
}

/// Undoes the octal escapes of a mount table field, such as `\040` for a space.
#[cfg(any(target_os = "linux", test))]
fn unescape(field: &str) -> String {
    field
        .replace(r"\040", " ")
        .replace(r"\011", "\t")
        .replace(r"\012", "\n")
        .replace(r"\134", "\\")
}

/// Every mount point in `/proc/self/mountinfo`.
#[cfg(any(target_os = "linux", test))]
pub(crate) fn mount_points(text: &str) -> std::collections::HashSet<std::path::PathBuf> {
    mount_table(text).into_keys().map(Into::into).collect()
}

/// The source of each mount point in `/proc/self/mountinfo`. A later line for the same mount point
/// replaces an earlier one, because the newer mount covers it.
#[cfg(any(target_os = "linux", test))]
fn mount_table(text: &str) -> HashMap<String, MountSource> {
    text.lines()
        .filter_map(|line| {
            let fields: Vec<&str> = line.split_ascii_whitespace().collect();
            // The optional fields end with a lone dash, followed by the file system type and the source.
            let dash = fields.iter().position(|field| *field == "-")?;
            let point = unescape(fields.get(4)?);
            let device = fields.get(2).and_then(|pair| {
                let (major, minor) = pair.split_once(':')?;
                Some((major.parse().ok()?, minor.parse().ok()?))
            });
            let source = fields.get(dash + 2).copied().unwrap_or_default().to_owned();
            Some((point, MountSource { device, source }))
        })
        .collect()
}

/// Collects the whole disks under a sysfs block device. A partition gives its disk, and a device
/// stacked on others (device mapper, md) gives the disks of its slaves.
#[cfg(any(target_os = "linux", test))]
fn block_disks(node: &Path, depth: u32, disks: &mut BTreeSet<String>) {
    const MAX_DEPTH: u32 = 8;
    let Ok(node) = fs::canonicalize(node) else {
        return;
    };
    if depth < MAX_DEPTH
        && let Ok(slaves) = fs::read_dir(node.join("slaves"))
    {
        let mut any = false;
        for slave in slaves.flatten() {
            any = true;
            block_disks(&slave.path(), depth + 1, disks);
        }
        if any {
            return;
        }
    }
    let disk = if node.join("partition").exists() {
        node.parent()
    } else {
        Some(node.as_path())
    };
    if let Some(name) = disk.and_then(Path::file_name) {
        disks.insert(name.to_string_lossy().into_owned());
    }
}

/// Resolves the mount points on Linux under the filesystem `root`, so tests can use a prepared tree.
/// The device of a mount comes from its major and minor number in sysfs. A btrfs mount has an anonymous
/// number, so its source names the partition instead. A network mount has neither and resolves to nothing.
#[cfg(any(target_os = "linux", test))]
fn resolve_linux(root: &Path, mounts: &[String]) -> Vec<Link> {
    let table = fs::read_to_string(root.join("proc/self/mountinfo"))
        .map(|text| mount_table(&text))
        .unwrap_or_default();
    mounts
        .iter()
        .filter_map(|mount| {
            let entry = table.get(mount)?;
            let mut disks = BTreeSet::new();
            if let Some((major, minor)) = entry.device.filter(|(major, _)| *major != 0) {
                let node = root.join(format!("sys/dev/block/{major}:{minor}"));
                block_disks(&node, 0, &mut disks);
            }
            if disks.is_empty()
                && let Some(name) = entry
                    .source
                    .strip_prefix("/dev/")
                    .filter(|name| !name.is_empty() && !name.contains('/'))
            {
                block_disks(&root.join("sys/class/block").join(name), 0, &mut disks);
            }
            Some(link(mount, drive_from(disks)?))
        })
        .collect()
}

/// Resolves the mount points on macOS. The device of each mount comes from the kernel's mount table, and
/// the drive from the media objects of the I/O registry.
#[cfg(target_os = "macos")]
fn resolve(mounts: &[String]) -> Vec<Link> {
    let devices = crate::macos::mount_devices();
    let parents = crate::macos::media_parents();
    mounts
        .iter()
        .filter_map(|mount| {
            let drive = drive_of_media(&parents, devices.get(mount)?)?;
            Some(link(mount, drive))
        })
        .collect()
}

/// Resolves the mount points on Linux from `/proc/self/mountinfo` and sysfs.
#[cfg(target_os = "linux")]
fn resolve(mounts: &[String]) -> Vec<Link> {
    resolve_linux(Path::new("/"), mounts)
}

/// Resolves the mount points on Windows from the disk extents of each local volume.
#[cfg(windows)]
fn resolve(mounts: &[String]) -> Vec<Link> {
    mounts
        .iter()
        .filter_map(|mount| Some(link(mount, windows_drive(mount)?)))
        .collect()
}

/// The drive of a local volume such as `C:\`, from its disk extents. Remote, optical and unknown volumes
/// are skipped before they are opened, so no network share is touched.
#[cfg(windows)]
fn windows_drive(mount: &str) -> Option<Drive> {
    use windows_sys::Win32::{
        Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
        Storage::FileSystem::{
            CreateFileW, FILE_SHARE_READ, FILE_SHARE_WRITE, GetDriveTypeW,
            IOCTL_VOLUME_GET_VOLUME_DISK_EXTENTS, OPEN_EXISTING,
        },
        System::{
            IO::DeviceIoControl,
            Ioctl::VOLUME_DISK_EXTENTS,
            WindowsProgramming::{DRIVE_FIXED, DRIVE_REMOVABLE},
        },
    };
    let root: Vec<u16> = mount.encode_utf16().chain([0]).collect();
    let kind = unsafe { GetDriveTypeW(root.as_ptr()) };
    if kind != DRIVE_FIXED && kind != DRIVE_REMOVABLE {
        return None;
    }
    let path: Vec<u16> = format!(r"\\.\{}", mount.trim_end_matches('\\'))
        .encode_utf16()
        .chain([0])
        .collect();
    // Opening the volume without access rights is enough for its extents.
    let handle = unsafe {
        CreateFileW(
            path.as_ptr(),
            0,
            FILE_SHARE_READ | FILE_SHARE_WRITE,
            std::ptr::null(),
            OPEN_EXISTING,
            0,
            std::ptr::null_mut(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return None;
    }
    // Eight byte words hold the header and about eighty extents. A volume with more still reports its count.
    let mut words = [0u64; 256];
    let mut returned = 0;
    unsafe {
        DeviceIoControl(
            handle,
            IOCTL_VOLUME_GET_VOLUME_DISK_EXTENTS,
            std::ptr::null(),
            0,
            words.as_mut_ptr().cast(),
            size_of_val(&words) as u32,
            &mut returned,
            std::ptr::null_mut(),
        );
        CloseHandle(handle);
    }
    let extents = unsafe { &*words.as_ptr().cast::<VOLUME_DISK_EXTENTS>() };
    match extents.NumberOfDiskExtents {
        0 => None,
        1 => Some(Drive::Number(extents.Extents[0].DiskNumber)),
        _ => Some(Drive::Several),
    }
}

/// Other platforms have no drive resolution yet, so their volumes show no drive readings.
#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
fn resolve(_mounts: &[String]) -> Vec<Link> {
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    fn metric(key: String, label: &str, unit: &'static str, value: f64) -> Metric {
        Metric::new(key, label, "storage", unit, value, "host")
    }

    fn named(prefix: &str, label: &str, device: &str) -> Link {
        Link {
            prefix: prefix.into(),
            label: label.into(),
            drive: Drive::Named(device.into()),
        }
    }

    fn find<'a>(rows: &'a [Metric], key: &str) -> Option<&'a Metric> {
        rows.iter().find(|row| row.key == key)
    }

    #[test]
    fn a_volume_shows_the_readings_of_its_drive_under_its_own_key() {
        let prefix = format!("storage.{}", id("/Volumes/Archive"));
        let link = named(&prefix, "/Volumes/Archive", "disk7");
        let io = [metric(
            format!("storage.{}.latency.read", id("disk7")),
            "disk7 read latency",
            "ms",
            2.5,
        )];
        let rows = drive_rows(&[link], &io);
        let row = find(&rows, &format!("{prefix}.latency.read"))
            .expect("the drive's read latency under the volume key");
        assert_eq!(row.value, Some(2.5));
        assert_eq!(row.scope, PHYSICAL_DRIVE_SCOPE);
        assert_eq!(row.unit, "ms");
    }

    #[test]
    fn two_volumes_on_one_drive_show_the_same_values() {
        let io = [
            metric(
                format!("storage.{}.latency.write", id("disk6")),
                "disk6 write latency",
                "ms",
                1.25,
            ),
            metric(
                format!("storage.{}.inflight", id("disk6")),
                "disk6 operations in flight",
                "ops",
                3.0,
            ),
        ];
        let links = [
            named("storage.aaaaaaaa", "/", "disk6"),
            named("storage.bbbbbbbb", "/Volumes/Archive", "disk6"),
        ];
        let rows = drive_rows(&links, &io);
        for prefix in ["storage.aaaaaaaa", "storage.bbbbbbbb"] {
            assert_eq!(
                find(&rows, &format!("{prefix}.latency.write")).and_then(|r| r.value),
                Some(1.25)
            );
            assert_eq!(
                find(&rows, &format!("{prefix}.inflight")).and_then(|r| r.value),
                Some(3.0)
            );
        }
    }

    #[test]
    fn a_volume_on_several_drives_gets_a_reason_and_no_value() {
        let link = Link {
            prefix: "storage.cccccccc".into(),
            label: "/Volumes/Pool".into(),
            drive: Drive::Several,
        };
        let rows = drive_rows(&[link], &[]);
        let offered_count = DRIVE_READINGS
            .iter()
            .filter(|(suffix, _, _)| offered(suffix))
            .count();
        assert_eq!(rows.len(), offered_count);
        for row in &rows {
            assert_eq!(row.value, None);
            assert_eq!(row.scope, PHYSICAL_DRIVE_SCOPE);
            assert_eq!(row.reason, Some(SEVERAL_DRIVES));
        }
    }

    #[test]
    fn a_volume_shows_the_operations_errors_and_retries_of_its_drive() {
        let prefix = "storage.ffffffff";
        let io = [
            metric(
                format!("storage.{}.iops.read", id("disk4")),
                "disk4 read operations per second",
                "ops/s",
                0.0,
            ),
            metric(
                format!("storage.{}.errors.write", id("disk4")),
                "disk4 write errors",
                "count",
                3.0,
            ),
            metric(
                format!("storage.{}.retries.read", id("disk4")),
                "disk4 read retries",
                "count",
                0.0,
            ),
        ];
        let rows = drive_rows(&[named(prefix, "/Volumes/Backup 2", "disk4")], &io);
        let value = |suffix: &str| find(&rows, &format!("{prefix}.{suffix}")).and_then(|r| r.value);
        // An idle disk is a real zero, and a count of zero is still a count.
        assert_eq!(value("iops.read"), Some(0.0));
        assert_eq!(value("errors.write"), Some(3.0));
        assert_eq!(value("retries.read"), Some(0.0));
        assert_eq!(value("iops.write"), None);
        let errors = find(&rows, &format!("{prefix}.errors.write")).unwrap();
        assert_eq!((errors.unit, errors.scope), ("count", PHYSICAL_DRIVE_SCOPE));
    }

    #[test]
    fn every_reading_label_of_a_drive_names_the_drive_it_belongs_to() {
        for (_, label, _) in DRIVE_READINGS {
            let reading = format!("disk4 {label}");
            assert_eq!(
                crate::io_metrics::device_name(&reading),
                Some("disk4"),
                "{reading}"
            );
        }
    }

    #[test]
    fn a_bind_mount_is_a_mount_point_of_its_own() {
        let text = "\
36 1 8:1 / / rw - ext4 /dev/sda1 rw
40 36 8:1 /srv/data /mnt/my\\040data rw - ext4 /dev/sda1 rw
";
        let points = mount_points(text);
        assert!(points.contains(Path::new("/mnt/my data")));
        assert_eq!(points.len(), 2);
    }

    #[test]
    fn the_root_volume_is_named_like_its_other_rows() {
        let io = [metric(
            format!("storage.{}.iops.read", id("disk0")),
            "disk0 read operations per second",
            "ops/s",
            1.0,
        )];
        let rows = drive_rows(&[named("storage.aaaaaaaa", "/", "disk0")], &io);
        assert_eq!(rows[0].label, "Root volume read operations per second");
    }

    #[test]
    fn a_drive_without_a_reading_adds_no_row() {
        let link = named("storage.dddddddd", "/Volumes/Ext", "disk9");
        let io = [metric(
            format!("storage.{}.inflight", id("disk7")),
            "disk7 operations in flight",
            "ops",
            1.0,
        )];
        assert!(drive_rows(&[link], &io).is_empty());
    }

    #[test]
    fn a_windows_volume_finds_the_pdh_instance_of_its_disk_number() {
        let link = Link {
            prefix: "storage.eeeeeeee".into(),
            label: "E:\\".into(),
            drive: Drive::Number(1),
        };
        let io = [
            metric(
                format!("storage.{}.latency.read", id("0 C: D:")),
                "0 C: D: read latency",
                "ms",
                9.0,
            ),
            metric(
                format!("storage.{}.latency.read", id("1 E:")),
                "1 E: read latency",
                "ms",
                4.0,
            ),
        ];
        let rows = drive_rows(&[link], &io);
        assert_eq!(
            find(&rows, "storage.eeeeeeee.latency.read").and_then(|r| r.value),
            Some(4.0)
        );
    }

    #[test]
    fn the_pdh_instance_names_give_their_disk_number() {
        assert_eq!(pdh_disk_number("0 C: D:"), Some(0));
        assert_eq!(pdh_disk_number("12 E:"), Some(12));
        assert_eq!(pdh_disk_number("_Total"), None);
        assert_eq!(pdh_disk_number("1x C:"), None);
        assert_eq!(pdh_disk_number(""), None);
    }

    #[test]
    fn an_apfs_volume_resolves_through_its_container_to_the_physical_disk() {
        let parents = registry(&[
            ("disk0", &[]),
            ("disk0s2", &["disk0"]),
            ("disk3", &["disk0s2"]),
            ("disk3s1", &["disk3"]),
            ("disk6", &[]),
            ("disk6s2", &["disk6"]),
            ("disk7", &["disk6s2"]),
            ("disk7s1", &["disk7"]),
        ]);
        assert_eq!(
            drive_of_media(&parents, "disk7s1"),
            Some(Drive::Named("disk6".into()))
        );
        assert_eq!(
            drive_of_media(&parents, "disk3s1"),
            Some(Drive::Named("disk0".into()))
        );
    }

    #[test]
    fn a_snapshot_resolves_through_its_volume() {
        let parents = registry(&[
            ("disk0", &[]),
            ("disk0s2", &["disk0"]),
            ("disk3", &["disk0s2"]),
        ]);
        assert_eq!(
            drive_of_media(&parents, "disk3s1s1"),
            Some(Drive::Named("disk0".into()))
        );
    }

    #[test]
    fn a_container_over_two_physical_disks_spans_several_drives() {
        let parents = registry(&[
            ("disk0", &[]),
            ("disk0s3", &["disk0"]),
            ("disk6", &[]),
            ("disk6s3", &["disk6"]),
            ("disk8", &["disk0s3", "disk6s3"]),
            ("disk8s1", &["disk8"]),
        ]);
        assert_eq!(drive_of_media(&parents, "disk8s1"), Some(Drive::Several));
    }

    #[test]
    fn an_unknown_device_resolves_to_nothing() {
        let parents = registry(&[("disk0", &[])]);
        assert_eq!(drive_of_media(&parents, "disk9s1"), None);
        assert_eq!(drive_of_media(&parents, "fuse0"), None);
    }

    fn registry(entries: &[(&str, &[&str])]) -> HashMap<String, Vec<String>> {
        entries
            .iter()
            .map(|(name, above)| {
                (
                    (*name).to_owned(),
                    above.iter().map(|name| (*name).to_owned()).collect(),
                )
            })
            .collect()
    }

    #[test]
    fn the_slice_above_a_name_is_its_volume_or_its_disk() {
        assert_eq!(slice_parent("disk3s1s1"), Some("disk3s1"));
        assert_eq!(slice_parent("disk10s2"), Some("disk10"));
        assert_eq!(slice_parent("disk3"), None);
        assert_eq!(slice_parent("s1"), None);
    }

    #[test]
    fn mount_points_unescape_their_octal_codes() {
        assert_eq!(unescape(r"/mnt/Ext\040Drive"), "/mnt/Ext Drive");
        assert_eq!(unescape(r"/mnt/a\134040"), r"/mnt/a\040");
    }

    /// A prepared sysfs and procfs tree under a fresh directory, removed on drop.
    struct Tree(std::path::PathBuf);

    impl Tree {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "nodestats-volume-drives-{}-{name}",
                std::process::id()
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }

        fn dir(&self, path: &str) -> std::path::PathBuf {
            let dir = self.0.join(path);
            fs::create_dir_all(&dir).unwrap();
            dir
        }

        fn partition(&self, disk: &str, name: &str) -> std::path::PathBuf {
            let dir = self.dir(&format!("sys/devices/pci/block/{disk}/{name}"));
            fs::write(dir.join("partition"), "1\n").unwrap();
            dir
        }

        fn link(&self, target: &Path, path: &str) {
            let path = self.0.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            #[cfg(unix)]
            std::os::unix::fs::symlink(target, path).unwrap();
            #[cfg(not(unix))]
            panic!("no symbolic link from {path:?} to {target:?}");
        }

        fn write(&self, path: &str, text: &str) {
            let path = self.0.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
    }

    impl Drop for Tree {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    #[cfg_attr(windows, ignore = "the prepared tree needs symbolic links")]
    fn linux_volumes_resolve_through_sysfs_partitions_stacks_and_btrfs_sources() {
        let tree = Tree::new("linux");
        let sda1 = tree.partition("sda", "sda1");
        let sdb1 = tree.partition("sdb", "sdb1");
        let sdc1 = tree.partition("sdc", "sdc1");
        let sda2 = tree.partition("sda", "sda2");
        let sdb2 = tree.partition("sdb", "sdb2");
        tree.link(&sda1, "sys/dev/block/8:1");
        tree.link(&sdb1, "sys/dev/block/8:17");
        tree.link(&sda2, "sys/dev/block/8:2");
        tree.link(&sdb2, "sys/dev/block/8:18");
        // Btrfs anonymous device, named only by its source.
        tree.link(&sdc1, "sys/class/block/sdc1");
        // A device mapper volume over one partition of sda, and one over two disks.
        let single = tree.dir("sys/devices/virtual/block/dm-1");
        fs::create_dir_all(single.join("slaves")).unwrap();
        tree.link(&sda2, "sys/devices/virtual/block/dm-1/slaves/sda2");
        tree.link(&single, "sys/dev/block/253:1");
        let spanning = tree.dir("sys/devices/virtual/block/dm-0");
        fs::create_dir_all(spanning.join("slaves")).unwrap();
        tree.link(&sda2, "sys/devices/virtual/block/dm-0/slaves/sda2");
        tree.link(&sdb2, "sys/devices/virtual/block/dm-0/slaves/sdb2");
        tree.link(&spanning, "sys/dev/block/253:0");
        tree.write(
            "proc/self/mountinfo",
            "25 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n\
             30 25 8:17 / /data rw - ext4 /dev/sdb1 rw\n\
             31 25 0:45 / /mnt/btrfs rw - btrfs /dev/sdc1 rw\n\
             32 25 253:0 / /mnt/Ext\\040Drive rw - ext4 /dev/mapper/pool rw\n\
             33 25 253:1 / /mnt/single rw - ext4 /dev/mapper/solo rw\n\
             34 25 0:50 / /mnt/nas rw - nfs4 server:/export rw\n\
             35 25 0:51 / /run tmpfs rw - tmpfs tmpfs rw\n",
        );
        let mounts: Vec<String> = [
            "/",
            "/data",
            "/mnt/btrfs",
            "/mnt/Ext Drive",
            "/mnt/single",
            "/mnt/nas",
            "/run",
            "/absent",
        ]
        .map(String::from)
        .to_vec();
        let links = resolve_linux(&tree.0, &mounts);
        let drive = |mount: &str| {
            links
                .iter()
                .find(|link| link.label == mount)
                .map(|link| link.drive.clone())
        };
        assert_eq!(drive("/"), Some(Drive::Named("sda".into())));
        assert_eq!(drive("/data"), Some(Drive::Named("sdb".into())));
        assert_eq!(drive("/mnt/btrfs"), Some(Drive::Named("sdc".into())));
        assert_eq!(drive("/mnt/Ext Drive"), Some(Drive::Several));
        assert_eq!(drive("/mnt/single"), Some(Drive::Named("sda".into())));
        assert_eq!(drive("/mnt/nas"), None);
        assert_eq!(drive("/run"), None);
        assert_eq!(drive("/absent"), None);
    }

    #[test]
    fn the_drive_map_is_asked_again_only_when_the_volumes_change_or_it_ages() {
        let calls = Cell::new(0);
        let answer = |mounts: &[String]| -> Vec<Link> {
            calls.set(calls.get() + 1);
            mounts
                .iter()
                .map(|mount| link(mount, Drive::Several))
                .collect()
        };
        let start = Instant::now();
        let at = |seconds| start + Duration::from_secs(seconds);
        let root = ["/".to_owned()];
        let mut mapping = Mapping::default();
        mapping.links_with(&root, "disk10".into(), at(0), answer);
        mapping.links_with(&root, "disk10".into(), at(1), answer);
        assert_eq!(calls.get(), 1);
        let more = ["/".to_owned(), "/Volumes/Archive".to_owned()];
        assert_eq!(
            mapping
                .links_with(&more, "disk10".into(), at(2), answer)
                .len(),
            2
        );
        assert_eq!(calls.get(), 2);
        mapping.links_with(&more, "disk10".into(), at(2 + 300), answer);
        assert_eq!(calls.get(), 3);
        // The same mount points after a replug, now on another device.
        mapping.links_with(&more, "disk6".into(), at(2 + 301), answer);
        assert_eq!(calls.get(), 4);
    }

    #[cfg(target_os = "macos")]
    fn attached_mounts() -> Vec<String> {
        sysinfo::Disks::new_with_refreshed_list()
            .list()
            .iter()
            .map(|disk| disk.mount_point().to_string_lossy().into_owned())
            .collect()
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "reads the I/O registry of the attached drives; run with --ignored --nocapture"]
    fn attached_drives_resolve_to_their_disks() {
        let mounts = attached_mounts();
        let links = resolve(&mounts);
        for link in &links {
            println!("{} -> {:?}", link.label, link.drive);
        }
        assert!(links.iter().any(|link| link.label == "/"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "samples the I/O registry twice; read a file on a volume during the pause to see latency"]
    fn attached_drive_readings_reach_their_volumes() {
        // The data volume shares the internal drive with the root volume, so both show the same values.
        let mounts = attached_mounts();
        let links = resolve(&mounts);
        let mut history = crate::io_metrics::History::default();
        history.sample(crate::io_metrics::Snapshot::default());
        std::thread::sleep(Duration::from_secs(8));
        let metrics = history.sample(crate::io_metrics::Snapshot::default());
        for row in drive_rows(&links, &metrics) {
            println!(
                "{} | {} = {:?} {} | scope {} | reason {:?}",
                row.label, row.key, row.value, row.unit, row.scope, row.reason
            );
        }
    }
}
