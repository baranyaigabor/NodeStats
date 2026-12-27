//! Links the SMART scan to the external drives of the inventory, so one drive never shows a SMART card and an
//! "unknown" card at once, and every drive without SMART says why.
//!
//! The scan runs on the slow tier and the inventory on the medium tier, so the scan publishes a [`Board`]: what
//! smartctl listed and what each listed device gave. The inventory reads the latest board. A drive is linked to a
//! device only through the device node: the BSD name on macOS, the block device name on Linux and the disk number
//! on Windows. Model and serial never link them, because a bridge can report a placeholder serial and two identical
//! enclosures share a model.
//!
//! The wire form carries reason codes only. The sentences are in the frontend.

use crate::{system_inventory::external::Protocol, volume_drives::Drive};
use serde::Serialize;
use std::sync::Mutex;

/// The state of the SMART collector as the inventory may use it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) enum Collector {
    /// SMART collection is not running on this agent (turned off, or a workload agent).
    #[default]
    Off,
    /// The collector runs, but no scan has finished yet.
    Waiting,
    /// The bundled smartctl is not installed.
    Missing,
    /// The operating system refused to run the bundled smartctl.
    Refused,
    /// smartctl ran, but its device list could not be read.
    ListFailed,
    /// smartctl listed devices, or listed none.
    Listed,
}

/// What one listed device gave.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Outcome {
    Readable,
    Denied,
    /// The read failed or timed out.
    Failed,
    /// smartctl answered, but the device gave no SMART health data.
    Unsupported,
}

/// One device that smartctl listed. `drive` is `None` when its name does not name a whole drive this module can
/// match, so it is never taken for a drive it may not be.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct Attached {
    pub drive: Option<Drive>,
    pub outcome: Outcome,
}

/// The latest SMART scan, as the inventory reads it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Board {
    pub collector: Collector,
    pub devices: Vec<Attached>,
}

/// Why an external drive has no SMART values. The codes are the contract; the sentences are in the frontend.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum Reason {
    /// SMART collection is turned off on this agent.
    Disabled,
    /// The first SMART scan has not finished.
    Unchecked,
    /// macOS does not pass SMART data through USB enclosures.
    MacosUsb,
    /// SD cards do not report SMART data.
    SdCard,
    /// The bundled smartctl is missing.
    NoTool,
    /// Access was denied. Reading SMART needs administrator rights.
    Denied,
    /// The read failed or timed out.
    Failed,
    /// smartctl answered, but the connection gives no SMART data for this drive.
    Unsupported,
    /// smartctl did not list this drive.
    NotListed,
    /// smartctl listed a device that cannot be matched to this drive, so its status is not known.
    Unmatched,
}

/// The SMART state of one external drive.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub(crate) enum State {
    /// The drive has a SMART card in the Storage tab.
    Readable,
    Unavailable {
        reason: Reason,
    },
}

static BOARD: Mutex<Board> = Mutex::new(Board {
    collector: Collector::Off,
    devices: Vec::new(),
});

impl Board {
    /// A board for a scan that ran but could not list its devices.
    pub(crate) fn listing_failed() -> Self {
        Self {
            collector: Collector::ListFailed,
            devices: Vec::new(),
        }
    }
}

/// Publishes the board of the latest scan.
pub(crate) fn publish(board: Board) {
    *BOARD
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner()) = board;
}

/// The board of the latest scan, or [`Collector::Off`] when no collector runs.
pub(crate) fn current() -> Board {
    BOARD
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone()
}

/// The drive a smartctl device name names, when the name is one of the forms this module matches: `/dev/disk4`
/// (macOS), `/dev/sdb`, `/dev/nvme0`, `/dev/nvme0n1` or `/dev/mmcblk0` (Linux), `PhysicalDrive1` (Windows). Anything else is `None`.
pub(crate) fn drive_of_device(name: &str) -> Option<Drive> {
    let node = name.strip_prefix("/dev/").unwrap_or(name);
    if let Some(number) = node
        .strip_prefix(r"\\.\PhysicalDrive")
        .or_else(|| node.strip_prefix("PhysicalDrive"))
    {
        return number.parse().ok().map(Drive::Number);
    }
    if cfg!(windows) {
        return windows_disk(node).map(Drive::Number);
    }
    let whole_disk = |prefix: &str, rest: &str| {
        rest.strip_prefix(prefix).is_some_and(|digits| {
            !digits.is_empty() && digits.bytes().all(|byte| byte.is_ascii_digit())
        })
    };
    // smartctl names an NVMe drive by its controller on Linux, and the system names it by its first namespace.
    if whole_disk("nvme", node) {
        return Some(Drive::Named(format!("{node}n1")));
    }
    let is_whole_drive = (node.strip_prefix("sd").is_some_and(|letters| {
        !letters.is_empty() && letters.bytes().all(|byte| byte.is_ascii_lowercase())
    })) || whole_disk("disk", node)
        || whole_disk("mmcblk", node)
        || node
            .strip_prefix("nvme")
            .and_then(|rest| rest.split_once('n'))
            .is_some_and(|(controller, namespace)| {
                whole_disk("", controller) && whole_disk("", namespace)
            });
    is_whole_drive.then(|| Drive::Named(node.to_owned()))
}

/// The disk number of a name smartctl uses on Windows: it calls `PhysicalDrive0` `sda`, `PhysicalDrive1` `sdb` and so on,
/// and goes on with `sdaa` after `sdz`.
fn windows_disk(node: &str) -> Option<u32> {
    let letters = node.strip_prefix("sd")?;
    if !(1..=2).contains(&letters.len()) || !letters.bytes().all(|byte| byte.is_ascii_lowercase()) {
        return None;
    }
    let position = letters.bytes().fold(0, |position, letter| {
        position * 26 + u32::from(letter - b'a') + 1
    });
    Some(position - 1)
}

/// The SMART state of one external drive, from the latest board. `device` is the drive's device name in the volume
/// map, `macos` tells the platform, and both are passed in so the rule is tested on every platform. `None` is no claim:
/// the drive may be a device that smartctl read under another name, so nothing is said about it.
pub(crate) fn state_of(
    board: &Board,
    device: Option<&Drive>,
    protocol: Option<Protocol>,
    macos: bool,
) -> Option<State> {
    let unavailable = |reason| Some(State::Unavailable { reason });
    if board.collector == Collector::Off {
        return unavailable(Reason::Disabled);
    }
    let linked = device.and_then(|device| {
        board
            .devices
            .iter()
            .find(|attached| attached.drive.as_ref() == Some(device))
    });
    match linked.map(|attached| attached.outcome) {
        Some(Outcome::Readable) => return Some(State::Readable),
        Some(Outcome::Denied) => return unavailable(Reason::Denied),
        _ => {}
    }
    // A platform fact holds whatever smartctl says: SD cards never report SMART, and macOS does not pass it
    // through USB enclosures. A Thunderbolt drive gets no such claim.
    if protocol == Some(Protocol::Sd) {
        return unavailable(Reason::SdCard);
    }
    if macos && protocol == Some(Protocol::Usb) {
        return unavailable(Reason::MacosUsb);
    }
    match board.collector {
        Collector::Waiting => return unavailable(Reason::Unchecked),
        Collector::Missing => return unavailable(Reason::NoTool),
        Collector::Refused => return unavailable(Reason::Denied),
        Collector::ListFailed => return unavailable(Reason::Failed),
        Collector::Off | Collector::Listed => {}
    }
    match linked.map(|attached| attached.outcome) {
        Some(Outcome::Failed) => return unavailable(Reason::Failed),
        Some(Outcome::Unsupported) => return unavailable(Reason::Unsupported),
        _ => {}
    }
    // A device that cannot be matched may be this drive under another name. When it gave SMART data, that data may be
    // this drive's own card, so the drive gets no claim at all. Without data, the drive is only said to be unmatched.
    let unmatched: Vec<&Attached> = board
        .devices
        .iter()
        .filter(|attached| attached.drive.is_none())
        .collect();
    if unmatched
        .iter()
        .any(|attached| attached.outcome == Outcome::Readable)
    {
        return None;
    }
    if !unmatched.is_empty() {
        return unavailable(Reason::Unmatched);
    }
    unavailable(Reason::NotListed)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The state of a drive that is expected to get one.
    fn claim(
        board: &Board,
        device: Option<&Drive>,
        protocol: Option<Protocol>,
        macos: bool,
    ) -> State {
        state_of(board, device, protocol, macos).expect("the drive gets a claim")
    }

    fn named(name: &str) -> Option<Drive> {
        Some(Drive::Named(name.to_owned()))
    }

    fn board(collector: Collector, devices: Vec<Attached>) -> Board {
        Board { collector, devices }
    }

    fn attached(drive: Option<Drive>, outcome: Outcome) -> Attached {
        Attached { drive, outcome }
    }

    #[test]
    fn device_names_link_only_to_the_whole_drive_they_name() {
        assert_eq!(drive_of_device("/dev/disk4"), named("disk4"));
        assert_eq!(drive_of_device("/dev/sdb"), named("sdb"));
        assert_eq!(drive_of_device("/dev/nvme0n1"), named("nvme0n1"));
        assert_eq!(drive_of_device("/dev/mmcblk0"), named("mmcblk0"));
        assert_eq!(drive_of_device("/dev/sdb1"), None);
        assert_eq!(drive_of_device("/dev/nvme0"), named("nvme0n1"));
        assert_eq!(drive_of_device("/dev/nvme"), None);
        assert_eq!(drive_of_device("/dev/disk"), None);
        assert_eq!(drive_of_device("/dev/pd0"), None);
        assert_eq!(
            drive_of_device(r"\\.\PhysicalDrive2"),
            Some(Drive::Number(2))
        );
    }

    #[test]
    fn windows_names_count_the_physical_drives() {
        assert_eq!(windows_disk("sda"), Some(0));
        assert_eq!(windows_disk("sdb"), Some(1));
        assert_eq!(windows_disk("sdz"), Some(25));
        assert_eq!(windows_disk("sdaa"), Some(26));
        assert_eq!(windows_disk("sd"), None);
        assert_eq!(windows_disk("sda1"), None);
        assert_eq!(windows_disk("csmi0,0"), None);
    }

    #[test]
    fn the_wire_form_has_codes_and_no_sentence() {
        let readable = serde_json::to_value(State::Readable).unwrap();
        assert_eq!(readable, serde_json::json!({"status": "readable"}));
        let unsupported = serde_json::to_value(State::Unavailable {
            reason: Reason::MacosUsb,
        })
        .unwrap();
        assert_eq!(
            unsupported,
            serde_json::json!({"status": "unavailable", "reason": "macos-usb"})
        );
        assert_eq!(
            serde_json::to_value(Reason::NotListed).unwrap(),
            "not-listed"
        );
    }

    #[test]
    fn a_drive_with_a_readable_device_shows_a_smart_card_and_no_reason() {
        let drive = named("disk4");
        let board = board(
            Collector::Listed,
            vec![attached(drive.clone(), Outcome::Readable)],
        );
        assert_eq!(
            claim(&board, drive.as_ref(), Some(Protocol::Other), false),
            State::Readable
        );
    }

    #[test]
    fn a_switched_off_collector_says_so_for_every_drive() {
        let drive = named("disk4");
        let board = board(Collector::Off, Vec::new());
        assert_eq!(
            claim(&board, drive.as_ref(), Some(Protocol::Usb), true),
            State::Unavailable {
                reason: Reason::Disabled
            }
        );
    }

    #[test]
    fn macos_usb_and_sd_cards_get_their_platform_reason_and_thunderbolt_gets_no_claim() {
        let board = board(Collector::Listed, Vec::new());
        let disk = named("disk5");
        assert_eq!(
            claim(&board, disk.as_ref(), Some(Protocol::Usb), true),
            State::Unavailable {
                reason: Reason::MacosUsb
            }
        );
        assert_eq!(
            claim(&board, disk.as_ref(), Some(Protocol::Usb), false),
            State::Unavailable {
                reason: Reason::NotListed
            }
        );
        assert_eq!(
            claim(&board, disk.as_ref(), Some(Protocol::Sd), true),
            State::Unavailable {
                reason: Reason::SdCard
            }
        );
        assert_eq!(
            claim(&board, disk.as_ref(), Some(Protocol::Thunderbolt), true),
            State::Unavailable {
                reason: Reason::NotListed
            }
        );
    }

    #[test]
    fn a_denied_device_is_denied_even_on_macos_usb() {
        let drive = named("sdb");
        let board = board(
            Collector::Listed,
            vec![attached(drive.clone(), Outcome::Denied)],
        );
        assert_eq!(
            claim(&board, drive.as_ref(), Some(Protocol::Usb), true),
            State::Unavailable {
                reason: Reason::Denied
            }
        );
    }

    #[test]
    fn an_unsupported_device_is_not_called_denied_and_a_failed_one_is_not_called_unsupported() {
        let board = board(
            Collector::Listed,
            vec![
                attached(named("sdb"), Outcome::Unsupported),
                attached(named("sdc"), Outcome::Failed),
            ],
        );
        assert_eq!(
            claim(&board, named("sdb").as_ref(), Some(Protocol::Usb), false),
            State::Unavailable {
                reason: Reason::Unsupported
            }
        );
        assert_eq!(
            claim(&board, named("sdc").as_ref(), Some(Protocol::Usb), false),
            State::Unavailable {
                reason: Reason::Failed
            }
        );
    }

    #[test]
    fn a_drive_that_cannot_be_matched_is_unmatched_unless_its_device_gave_data() {
        let without_data = board(Collector::Listed, vec![attached(None, Outcome::Failed)]);
        assert_eq!(
            claim(
                &without_data,
                named("sdd").as_ref(),
                Some(Protocol::Usb),
                false
            ),
            State::Unavailable {
                reason: Reason::Unmatched
            }
        );
        let with_data = board(Collector::Listed, vec![attached(None, Outcome::Readable)]);
        assert_eq!(
            state_of(
                &with_data,
                named("sdd").as_ref(),
                Some(Protocol::Usb),
                false
            ),
            None
        );
    }

    #[test]
    fn collector_states_explain_a_drive_that_has_no_device() {
        for (collector, reason) in [
            (Collector::Waiting, Reason::Unchecked),
            (Collector::Missing, Reason::NoTool),
            (Collector::Refused, Reason::Denied),
            (Collector::ListFailed, Reason::Failed),
        ] {
            let board = board(collector, Vec::new());
            assert_eq!(
                claim(&board, named("sdb").as_ref(), Some(Protocol::Usb), false),
                State::Unavailable { reason }
            );
        }
    }

    #[test]
    fn a_readable_internal_nvme_drive_does_not_silence_a_usb_drive_that_was_not_listed() {
        let board = board(
            Collector::Listed,
            vec![attached(drive_of_device("/dev/nvme0"), Outcome::Readable)],
        );
        assert_eq!(
            claim(&board, named("sda").as_ref(), Some(Protocol::Usb), false),
            State::Unavailable {
                reason: Reason::NotListed
            }
        );
    }

    #[test]
    fn a_drive_that_smartctl_did_not_list_says_so() {
        let board = board(Collector::Listed, Vec::new());
        assert_eq!(
            claim(
                &board,
                named("disk9").as_ref(),
                Some(Protocol::Thunderbolt),
                true
            ),
            State::Unavailable {
                reason: Reason::NotListed
            }
        );
    }

    #[test]
    fn the_board_is_published_and_read_back() {
        publish(board(
            Collector::Listed,
            vec![attached(named("sdb"), Outcome::Readable)],
        ));
        assert_eq!(current().devices.len(), 1);
        publish(Board::default());
        assert_eq!(current().collector, Collector::Off);
    }

    #[test]
    fn an_unmatched_device_that_gave_smart_data_makes_no_claim_for_the_other_drives() {
        // smartctl read a device it names in another way, which may be this drive's own card.
        let board = board(Collector::Listed, vec![attached(None, Outcome::Readable)]);
        assert_eq!(
            state_of(
                &board,
                named("sdd").as_ref(),
                Some(Protocol::Thunderbolt),
                true
            ),
            None
        );
        assert_eq!(
            state_of(&board, named("sdd").as_ref(), Some(Protocol::Usb), false),
            None
        );
        // A platform fact still holds for USB on macOS and for SD cards.
        assert_eq!(
            state_of(&board, named("sdd").as_ref(), Some(Protocol::Usb), true),
            Some(State::Unavailable {
                reason: Reason::MacosUsb
            })
        );
    }
}
