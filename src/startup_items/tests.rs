use super::*;
use crate::{
    config::CONFIG_FILE,
    policy::{self, EntryPoint, Flags},
    scheduler::Context,
};
use serde_json::json;
use std::fs;

#[test]
fn protects_nodestats_system_paths_windows_core_and_remote_critical_units() {
    // NodeStats itself
    let (changeable, reason) = classify_changeability(
        StartupItemKind::LaunchAgent,
        StartupItemScope::User,
        "com.nodestats.agent",
        "com.nodestats.agent",
        Some("/Applications/NodeStats.app/Contents/MacOS/nodestats"),
        true,
        None,
    );
    assert!(!changeable);
    assert_eq!(reason.as_deref(), Some("Protected: NodeStats itself"));

    // /System/* path
    let (changeable, reason) = classify_changeability(
        StartupItemKind::LaunchAgent,
        StartupItemScope::User,
        "com.apple.Finder",
        "Finder",
        Some("/System/Library/CoreServices/Finder.app/Contents/MacOS/Finder"),
        true,
        None,
    );
    assert!(!changeable);
    assert_eq!(reason.as_deref(), Some("Protected: system component"));

    // Windows core service
    let (changeable, reason) = classify_changeability(
        StartupItemKind::WindowsService,
        StartupItemScope::System,
        "RpcSs",
        "Remote Procedure Call",
        Some(r"C:\WINDOWS\system32\svchost.exe -k rpcss -p"),
        true,
        None,
    );
    assert!(!changeable);
    assert_eq!(reason.as_deref(), Some("Protected: Windows core service"));

    // Remote SSH unit protected on remote nodes, generic system reason on local nodes
    let (remote_changeable, remote_reason) = classify_changeability(
        StartupItemKind::SystemdUnit,
        StartupItemScope::System,
        "sshd.service",
        "sshd.service",
        None,
        false,
        None,
    );
    assert!(!remote_changeable);
    assert_eq!(
        remote_reason.as_deref(),
        Some("Protected: remote access or network service")
    );

    let (local_changeable, local_reason) = classify_changeability(
        StartupItemKind::SystemdUnit,
        StartupItemScope::System,
        "sshd.service",
        "sshd.service",
        None,
        true,
        None,
    );
    assert!(!local_changeable);
    assert_eq!(local_reason.as_deref(), Some("Needs administrator rights"));

    // Normal system item
    let (sys_changeable, sys_reason) = classify_changeability(
        StartupItemKind::LaunchDaemon,
        StartupItemScope::System,
        "com.example.daemon",
        "com.example.daemon",
        Some("/Library/Application Support/Example/daemon"),
        false,
        None,
    );
    assert!(!sys_changeable);
    assert_eq!(sys_reason.as_deref(), Some("Needs administrator rights"));

    // Normal user item
    let (user_changeable, user_reason) = classify_changeability(
        StartupItemKind::LaunchAgent,
        StartupItemScope::User,
        "com.example.agent",
        "com.example.agent",
        Some("/Applications/Example.app/Contents/MacOS/Example"),
        false,
        None,
    );
    assert!(user_changeable);
    assert!(user_reason.is_none());
}

#[test]
fn macos_parsers_handle_disabled_overrides_and_running_pids() {
    let disabled_text = r#"
disabled services = {
    "com.example.disabled" => disabled
    "com.example.enabled" => enabled
    "com.legacy.off" => true
    "com.legacy.on" => false
    "com.unknown.state" => maybe
}
"#;
    let disabled = macos::parse_print_disabled(disabled_text);
    assert_eq!(disabled.get("com.example.disabled"), Some(&true));
    assert_eq!(disabled.get("com.example.enabled"), Some(&false));
    assert_eq!(disabled.get("com.legacy.off"), Some(&true));
    assert_eq!(disabled.get("com.legacy.on"), Some(&false));
    assert_eq!(disabled.get("com.unknown.state"), None);

    let list_text = "PID\tStatus\tLabel\n412\t0\tcom.example.enabled\n-\t0\tcom.example.disabled\n";
    let running = macos::parse_launchctl_list(list_text);
    assert_eq!(running.get("com.example.enabled"), Some(&Some(412)));
    assert_eq!(running.get("com.example.disabled"), Some(&None));
    assert_eq!(running.get("Label"), None);

    // Disabled override takes precedence over plist Disabled=false
    let entry = macos::PlistEntry {
        label: "com.example.disabled".to_owned(),
        program: Some("/Applications/Example.app/Contents/MacOS/helper".to_owned()),
        disabled: false,
    };
    let item = macos::assemble_item(
        &entry,
        StartupItemKind::LaunchAgent,
        StartupItemScope::User,
        &disabled,
        &running,
        true,
    );
    assert!(!item.enabled);
    assert!(!item.running);
    assert_eq!(item.pid, None);
    assert_eq!(item.publisher.as_deref(), Some("com.example"));
    assert!(item.changeable);

    let enabled_entry = macos::PlistEntry {
        label: "com.example.enabled".to_owned(),
        program: Some("/Applications/Example.app/Contents/MacOS/main".to_owned()),
        disabled: true,
    };
    let item = macos::assemble_item(
        &enabled_entry,
        StartupItemKind::LaunchAgent,
        StartupItemScope::User,
        &disabled,
        &running,
        true,
    );
    assert!(item.enabled);
    assert!(item.running);
    assert_eq!(item.pid, Some(412));
}

#[cfg(target_os = "macos")]
#[test]
fn macos_plist_xml_parser_extracts_label_program_and_disabled() {
    let xml = br#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.acme.updater</string>
  <key>ProgramArguments</key>
  <array>
    <string>/Applications/Acme.app/Contents/MacOS/updater</string>
    <string>--background</string>
  </array>
  <key>Disabled</key><true/>
</dict>
</plist>"#;
    let value = plist::Value::from_reader_xml(&xml[..]).unwrap();
    let parsed = macos::parse_plist_value(&value, "fallback").unwrap();
    assert_eq!(parsed.label, "com.acme.updater");
    assert_eq!(
        parsed.program.as_deref(),
        Some("/Applications/Acme.app/Contents/MacOS/updater")
    );
    assert!(parsed.disabled);
}

#[test]
fn linux_parsers_handle_systemd_and_xdg_autostart() {
    let unit_files = linux::parse_unit_files(
        "ssh.service enabled enabled\nnginx.service disabled enabled\ngetty@.service static enabled\nfoo.service static enabled\n",
    );
    assert_eq!(unit_files.len(), 3);
    let active = linux::parse_active_units(
        "● ssh.service loaded active running OpenBSD Secure Shell server\nnginx.service loaded inactive dead nginx\n",
    );
    let pids =
        linux::parse_show_pids("Id=ssh.service\nMainPID=1201\n\nId=nginx.service\nMainPID=0\n");
    let items =
        linux::assemble_systemd(&unit_files, &active, &pids, StartupItemScope::System, false);
    assert_eq!(items.len(), 2, "static units are omitted");
    let ssh = items.iter().find(|i| i.name == "ssh.service").unwrap();
    assert!(ssh.enabled);
    assert!(ssh.running);
    assert_eq!(ssh.pid, Some(1201));
    assert!(!ssh.changeable);
    assert_eq!(
        ssh.change_reason.as_deref(),
        Some("Protected: remote access or network service")
    );

    let desktop = linux::parse_desktop_entry(
        "[Desktop Entry]\nType=Application\nName=Slack\nExec=\"/usr/bin/slack\" --startup\nHidden=false\nX-GNOME-Autostart-enabled=false\n",
        "slack",
    )
    .unwrap();
    assert_eq!(desktop.name, "Slack");
    assert_eq!(desktop.exec.as_deref(), Some("/usr/bin/slack"));
    assert!(!desktop.enabled);

    let hidden = linux::parse_desktop_entry(
        "[Desktop Entry]\nType=Application\nName=HiddenApp\nExec=/bin/true\nHidden=true\n",
        "hidden",
    )
    .unwrap();
    assert!(!hidden.enabled);

    let link = linux::parse_desktop_entry("[Desktop Entry]\nType=Link\nName=Web\n", "web");
    assert!(link.is_none());
}

#[test]
fn windows_parser_handles_startup_approved_services_and_tasks() {
    assert!(windows::startup_approved_enabled(None));
    assert!(windows::startup_approved_enabled(Some(0x02)));
    assert!(windows::startup_approved_enabled(Some(0x06)));
    assert!(!windows::startup_approved_enabled(Some(0x03)));
    assert!(!windows::startup_approved_enabled(Some(0x07)));

    let payload = json!({
        "items": [
            {
                "kind": "registryRun",
                "scope": "user",
                "key": "HKCU\\Run\\OneDrive",
                "name": "OneDrive",
                "path": "C:\\Users\\me\\AppData\\Local\\Microsoft\\OneDrive\\OneDrive.exe",
                "approvedByte": 3
            },
            {
                "kind": "startupFolder",
                "scope": "user",
                "key": "UserStartup\\Notes.lnk",
                "name": "Notes",
                "path": "C:\\Users\\me\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\Notes.lnk",
                "approvedByte": 2
            },
            {
                "kind": "windowsService",
                "scope": "system",
                "key": "RpcSs",
                "name": "Remote Procedure Call",
                "path": "C:\\WINDOWS\\system32\\svchost.exe -k rpcss -p",
                "enabled": true,
                "running": true,
                "pid": 888
            },
            {
                "kind": "scheduledTask",
                "scope": "user",
                "key": "\\MyTask",
                "name": "MyTask",
                "publisher": "Example Corp",
                "path": "C:\\Tools\\mytask.exe",
                "enabled": true,
                "running": false
            }
        ],
        "partialReasons": ["Could not read CommonStartup folder"]
    })
    .to_string();

    let collected = windows::parse_windows_report(&payload, false).unwrap();
    assert_eq!(collected.items.len(), 4);
    assert_eq!(collected.partial_reasons.len(), 1);
    let onedrive = collected
        .items
        .iter()
        .find(|i| i.name == "OneDrive")
        .unwrap();
    assert!(!onedrive.enabled);
    assert!(onedrive.changeable);

    let notes = collected.items.iter().find(|i| i.name == "Notes").unwrap();
    assert!(notes.enabled);

    let rpcss = collected
        .items
        .iter()
        .find(|i| i.name == "Remote Procedure Call")
        .unwrap();
    assert!(rpcss.running);
    assert_eq!(rpcss.pid, Some(888));
    assert!(!rpcss.changeable);
    assert_eq!(
        rpcss.change_reason.as_deref(),
        Some("Protected: Windows core service")
    );

    let task = collected.items.iter().find(|i| i.name == "MyTask").unwrap();
    assert_eq!(task.publisher.as_deref(), Some("Example Corp"));
}

#[test]
fn render_sorts_dedups_and_keeps_stable_ids() {
    let a = build_item(
        StartupItemKind::LaunchAgent,
        StartupItemScope::User,
        "com.example.a",
        "Alpha",
        Some("com.example"),
        None,
        true,
        false,
        None,
        true,
    );
    let a_dup = a.clone();
    let b = build_item(
        StartupItemKind::LaunchDaemon,
        StartupItemScope::System,
        "com.example.b",
        "Beta",
        Some("com.example"),
        None,
        true,
        true,
        Some(42),
        true,
    );
    let mut collected = Collected::default();
    collected.items.extend([b, a, a_dup]);
    let value = render(finish(collected)).unwrap();
    assert_eq!(value["total"], 2);
    assert_eq!(value["items"].as_array().unwrap().len(), 2);
    assert_eq!(value["items"][0]["name"], "Alpha");
    assert_eq!(value["items"][1]["name"], "Beta");
    assert_eq!(value["items"][1]["pid"], 42);
    assert_eq!(value["partialReasons"], json!([]));
    assert!(
        value["items"][0]["id"]
            .as_str()
            .unwrap()
            .starts_with("launchAgent:")
    );
}

#[test]
fn nothing_is_collected_without_startup_inventory_capability() {
    let (dir, policy) = policy::testing::handle(EntryPoint::Host, Flags::default());
    let mut provider = StartupItems::new(Arc::clone(&policy));
    let context = Context {
        interval: Duration::from_secs(300),
    };
    assert_eq!(provider.grant(), Grant::Withheld);
    assert!(provider.collect(&context).is_none());

    fs::write(
        dir.path().join(CONFIG_FILE),
        "allow_startup_inventory = true\n",
    )
    .unwrap();
    policy.fresh();
    assert_eq!(provider.grant(), Grant::Given);

    let (_local_dir, local_policy) =
        policy::testing::handle(EntryPoint::DesktopLocal, Flags::default());
    let local_provider = StartupItems::new(local_policy);
    assert_eq!(local_provider.grant(), Grant::Given);
}

#[test]
fn xdg_hidden_toggle_round_trips_and_preserves_other_sections() {
    let original = "# Autostart entry\n[Desktop Entry]\nType=Application\nName=Slack\nExec=/usr/bin/slack\nX-GNOME-Autostart-enabled=false\n\n[Desktop Action Open]\nName=Open\n";
    let parsed_initial = linux::parse_desktop_entry(original, "slack").unwrap();
    assert!(!parsed_initial.enabled);

    let enabled = linux::toggle_desktop_hidden(original, false);
    assert!(enabled.contains("Hidden=false\n"));
    assert!(enabled.contains("X-GNOME-Autostart-enabled=true\n"));
    assert!(enabled.contains("# Autostart entry\n"));
    assert!(enabled.contains("[Desktop Action Open]\nName=Open\n"));
    let parsed_enabled = linux::parse_desktop_entry(&enabled, "slack").unwrap();
    assert!(parsed_enabled.enabled);

    let disabled = linux::toggle_desktop_hidden(&enabled, true);
    assert!(disabled.contains("Hidden=true\n"));
    assert!(!disabled.contains("Hidden=false"));
    let parsed_disabled = linux::parse_desktop_entry(&disabled, "slack").unwrap();
    assert!(!parsed_disabled.enabled);

    let reenabled = linux::toggle_desktop_hidden(&disabled, false);
    assert!(reenabled.contains("Hidden=false\n"));
    assert!(!reenabled.contains("Hidden=true"));
    let parsed_reenabled = linux::parse_desktop_entry(&reenabled, "slack").unwrap();
    assert!(parsed_reenabled.enabled);
}

#[test]
fn windows_startup_approved_byte_flip_round_trips_and_preserves_metadata() {
    let existing = [
        0x02, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb,
    ];
    let disabled = windows::toggle_startup_approved_bytes(Some(&existing), false);
    assert_eq!(disabled.len(), 12);
    assert_eq!(disabled[0], 0x03);
    assert_eq!(&disabled[1..], &existing[1..]);
    assert!(!windows::startup_approved_enabled(Some(disabled[0])));

    let enabled = windows::toggle_startup_approved_bytes(Some(&disabled), true);
    assert_eq!(enabled.len(), 12);
    assert_eq!(enabled[0], 0x02);
    assert_eq!(&enabled[1..], &existing[1..]);
    assert!(windows::startup_approved_enabled(Some(enabled[0])));

    let fresh = windows::toggle_startup_approved_bytes(None, false);
    assert_eq!(fresh.len(), 12);
    assert_eq!(fresh[0], 0x03);
    assert!(!windows::startup_approved_enabled(Some(fresh[0])));

    assert_eq!(
        windows::parse_byte_csv("2, 0, 0, 0"),
        Some(vec![2, 0, 0, 0])
    );
    assert_eq!(windows::parse_byte_csv("  "), None);
    assert_eq!(windows::parse_byte_csv("2,999"), None);

    assert_eq!(
        windows::startup_approved_target(
            StartupItemKind::RegistryRun,
            StartupItemScope::User,
            r"HKCU\Run\OneDrive"
        ),
        ActionTarget::WindowsRegistryRun {
            name: "OneDrive".to_owned()
        }
    );
    assert_eq!(
        windows::startup_approved_target(
            StartupItemKind::StartupFolder,
            StartupItemScope::User,
            r"UserStartup\Notes.lnk"
        ),
        ActionTarget::WindowsStartupFolder {
            filename: "Notes.lnk".to_owned()
        }
    );
    assert_eq!(
        windows::startup_approved_target(
            StartupItemKind::RegistryRun,
            StartupItemScope::System,
            r"HKLM\Run\Thing"
        ),
        ActionTarget::None
    );
    assert_eq!(windows::ps_single_quote("Bob's App"), "'Bob''s App'");
}

#[test]
fn macos_and_linux_service_arg_builders_target_user_domain_only() {
    assert_eq!(
        macos::launchctl_action_specs(501, "com.example.agent", StartupItemAction::Disable),
        vec![
            vec!["disable", "gui/501/com.example.agent"],
            vec!["disable", "user/501/com.example.agent"],
        ]
    );
    assert_eq!(
        macos::launchctl_action_specs(501, "com.example.agent", StartupItemAction::Restart),
        vec![
            vec!["kickstart", "-k", "gui/501/com.example.agent"],
            vec!["kickstart", "-k", "user/501/com.example.agent"],
        ]
    );
    assert_eq!(
        macos::launchctl_action_specs(501, "com.example.agent", StartupItemAction::Stop),
        vec![
            vec!["kill", "SIGTERM", "gui/501/com.example.agent"],
            vec!["kill", "SIGTERM", "user/501/com.example.agent"],
        ]
    );
    assert_eq!(
        linux::systemctl_user_args("syncthing.service", StartupItemAction::Enable),
        vec!["--user", "enable", "--", "syncthing.service"]
    );
    assert_eq!(
        linux::systemctl_user_args("syncthing.service", StartupItemAction::Restart),
        vec!["--user", "restart", "--", "syncthing.service"]
    );
}

#[test]
fn execute_action_enforces_policy_read_only_protection_and_returns_observed_state() {
    let (dir, policy) = policy::testing::handle(EntryPoint::Host, Flags::default());
    let sample_item = build_item(
        StartupItemKind::LaunchAgent,
        StartupItemScope::User,
        "com.example.helper",
        "com.example.helper",
        Some("com.example"),
        Some("/Applications/Example.app/Contents/MacOS/helper"),
        true,
        true,
        Some(123),
        false,
    );
    let system_item = build_item(
        StartupItemKind::LaunchDaemon,
        StartupItemScope::System,
        "com.example.daemon",
        "com.example.daemon",
        Some("com.example"),
        Some("/Library/Example/daemon"),
        true,
        true,
        Some(456),
        false,
    );
    let xdg_item = build_item(
        StartupItemKind::XdgAutostart,
        StartupItemScope::User,
        "user:app.desktop",
        "App",
        None,
        Some("/usr/bin/app"),
        true,
        false,
        None,
        false,
    );
    let protected_item = build_item(
        StartupItemKind::SystemdUnit,
        StartupItemScope::User,
        "com.nodestats.agent",
        "NodeStats Agent",
        None,
        Some("/Applications/NodeStats.app/Contents/MacOS/nodestats"),
        true,
        true,
        Some(789),
        false,
    );

    let make_collected = |items: &[StartupItem], observed_enabled: bool| {
        let mut c = Collected::default();
        for it in items {
            let mut copy = it.clone();
            if it.id == sample_item.id {
                copy.enabled = observed_enabled;
                copy.running = false;
                copy.pid = None;
            }
            c.items.push(copy);
        }
        c.targets.insert(
            sample_item.id.clone(),
            ActionTarget::MacosLaunchd {
                label: "com.example.helper".to_owned(),
            },
        );
        c.targets.insert(
            xdg_item.id.clone(),
            ActionTarget::LinuxXdg {
                path: PathBuf::from("/tmp/app.desktop"),
            },
        );
        c
    };

    // 1. Default policy denies (allow_service_control defaults to false)
    let auth = Authority::system(&policy, Duration::ZERO, Duration::from_secs(30));
    let denied_default = execute_action_with(
        StartupItemActionCommand {
            id: sample_item.id.clone(),
            action: StartupItemAction::Disable,
        },
        &auth,
        |_| make_collected(std::slice::from_ref(&sample_item), true),
        |_, _, _| panic!("executor must not run when denied"),
    );
    assert_eq!(denied_default.status, "denied");
    assert!(denied_default.reason.unwrap().contains("serviceControl"));

    // 2. Read-only mode denies even when allow_service_control = true
    fs::write(
        dir.path().join(CONFIG_FILE),
        "allow_service_control = true\nread_only = true\n",
    )
    .unwrap();
    let denied_ro = execute_action_with(
        StartupItemActionCommand {
            id: sample_item.id.clone(),
            action: StartupItemAction::Disable,
        },
        &auth,
        |_| make_collected(std::slice::from_ref(&sample_item), true),
        |_, _, _| panic!("executor must not run in read-only mode"),
    );
    assert_eq!(denied_ro.status, "denied");
    assert!(denied_ro.reason.unwrap().contains("read-only"));

    // 3. Grant serviceControl, read_only = false
    fs::write(
        dir.path().join(CONFIG_FILE),
        "allow_service_control = true\nread_only = false\n",
    )
    .unwrap();

    // System scope refused with "Needs administrator rights"
    let denied_system = execute_action_with(
        StartupItemActionCommand {
            id: system_item.id.clone(),
            action: StartupItemAction::Disable,
        },
        &auth,
        |_| make_collected(std::slice::from_ref(&system_item), true),
        |_, _, _| panic!("executor must not run for system item"),
    );
    assert_eq!(denied_system.status, "denied");
    assert_eq!(
        denied_system.reason.as_deref(),
        Some("Needs administrator rights")
    );

    // Protected NodeStats item refused
    let denied_protected = execute_action_with(
        StartupItemActionCommand {
            id: protected_item.id.clone(),
            action: StartupItemAction::Disable,
        },
        &auth,
        |_| make_collected(std::slice::from_ref(&protected_item), true),
        |_, _, _| panic!("executor must not run for protected item"),
    );
    assert_eq!(denied_protected.status, "denied");
    assert_eq!(
        denied_protected.reason.as_deref(),
        Some("Protected: NodeStats itself")
    );

    // Service lifecycle action refused on XDG autostart item
    let unsupported = execute_action_with(
        StartupItemActionCommand {
            id: xdg_item.id.clone(),
            action: StartupItemAction::Restart,
        },
        &auth,
        |_| make_collected(std::slice::from_ref(&xdg_item), true),
        |_, _, _| panic!("executor must not run for non-service restart"),
    );
    assert_eq!(unsupported.status, "notSupported");

    // Re-read returns OBSERVED state (true), NOT requested state (false)
    let mut call_index = 0usize;
    let res = execute_action_with(
        StartupItemActionCommand {
            id: sample_item.id.clone(),
            action: StartupItemAction::Disable,
        },
        &auth,
        |_| {
            call_index += 1;
            // Even after Disable ran, the host still reports enabled = true
            make_collected(std::slice::from_ref(&sample_item), true)
        },
        |_, _, action| {
            assert_eq!(action, StartupItemAction::Disable);
            ActionOutcome::Ok
        },
    );
    assert_eq!(call_index, 2, "must re-read live state after mutation");
    assert_eq!(res.status, "done");
    assert_eq!(
        res.observed,
        Some(ObservedStartupState {
            enabled: true,
            running: false,
            pid: None,
        })
    );
}
