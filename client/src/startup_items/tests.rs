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
