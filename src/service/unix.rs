use super::{Action, Manager, checked};
use crate::status::location::{Platform, system_directory};
use anyhow::{Context, Result, bail};
use std::{
    fs,
    io::Write,
    path::Path,
    process::{Command, Stdio},
};

const EXECUTABLE: &str = "/usr/local/bin/nodestats";
const PACKAGE_MANAGER_PATHS: &[&str] = &[
    "/opt/homebrew/bin/nodestats",
    "/usr/bin/nodestats",
    "/usr/local/bin/nodestats",
];

fn find_tool(candidates: &[&'static str]) -> Result<&'static str> {
    candidates
        .iter()
        .copied()
        .find(|path| Path::new(path).is_file())
        .with_context(|| format!("Expected {}", candidates.join(" or ")))
}

fn sudo() -> Result<Command> {
    Ok(Command::new(find_tool(&["/usr/bin/sudo", "/bin/sudo"])?))
}

pub fn check_setup() -> Result<()> {
    // SAFETY: getuid/geteuid take no pointers and do not alter process state.
    if unsafe { libc::getuid() == 0 || libc::geteuid() == 0 } {
        bail!(
            "Run nodestats setup as your regular user. It will request sudo for boot registration."
        );
    }
    let _ = sudo()?;
    Ok(())
}

fn managed_executable_path(executable: &Path, candidates: &[&Path]) -> Option<String> {
    if let Some(matched) = candidates
        .iter()
        .find(|candidate| *candidate == &executable)
    {
        return Some(matched.to_string_lossy().into_owned());
    }
    let canonical_exec = fs::canonicalize(executable).ok()?;
    for candidate in candidates {
        if fs::canonicalize(candidate).ok().as_ref() == Some(&canonical_exec) {
            return Some(candidate.to_string_lossy().into_owned());
        }
    }
    None
}

fn install_executable(executable: &Path) -> Result<String> {
    let candidates: Vec<&Path> = PACKAGE_MANAGER_PATHS.iter().map(Path::new).collect();
    if let Some(managed) = managed_executable_path(executable, &candidates) {
        return Ok(managed);
    }
    let install = find_tool(&["/usr/bin/install", "/bin/install"])?;
    if !Path::new("/usr/local/bin").is_dir() {
        checked(
            sudo()?.args([install, "-d", "-m", "0755", "/usr/local/bin"]),
            "Preparing the installation directory",
        )?;
    }
    checked(
        sudo()?
            .args([install, "-m", "0755"])
            .arg(executable)
            .arg(EXECUTABLE),
        "Installing the NodeStats executable",
    )?;
    Ok(EXECUTABLE.to_owned())
}

fn install_config(config: &[u8], destination: &str, mode: &str) -> Result<()> {
    let mut file = tempfile::NamedTempFile::new()?;
    file.write_all(config)?;
    file.flush()?;
    let install = find_tool(&["/usr/bin/install", "/bin/install"])?;
    checked(
        sudo()?
            .args([install, "-m", mode])
            .arg(file.path())
            .arg(destination),
        "Installing the NodeStats service definition",
    )
}

fn username() -> Result<String> {
    let id = find_tool(&["/usr/bin/id", "/bin/id"])?;
    let output = Command::new(id).arg("-un").output()?;
    if !output.status.success() {
        bail!("Could not find the current operating-system user.");
    }
    let name = String::from_utf8(output.stdout)?.trim_end().to_owned();
    if name.is_empty() {
        bail!("The operating-system user has no name.");
    }
    Ok(name)
}

pub fn install(manager: &Manager, executable: &Path, state: &Path) -> Result<()> {
    let state = state
        .to_str()
        .context("Use a UTF-8 path for the agent state directory")?;
    let binary = install_executable(executable)?;
    match manager {
        #[cfg(target_os = "macos")]
        Manager::Launchd => install_launchd(&binary, state),
        #[cfg(target_os = "linux")]
        Manager::Systemd => install_systemd(&binary, state),
        #[cfg(target_os = "linux")]
        Manager::OpenRc => install_openrc(&binary, state),
    }
}

fn manage(tool: &'static str, args: &[&str], elevated: bool, operation: &str) -> Result<()> {
    let mut command = if elevated {
        let mut cmd = sudo()?;
        cmd.arg(tool);
        cmd
    } else {
        Command::new(tool)
    };
    checked(command.args(args), operation)
}

fn installed(tool: &str, args: &[&str]) -> Result<bool> {
    Ok(Command::new(tool)
        .args(args)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()?
        .success())
}

#[cfg(target_os = "macos")]
const PLIST: &str = "/Library/LaunchDaemons/com.nodestats.agent.plist";
#[cfg(target_os = "macos")]
const JOB: &str = "system/com.nodestats.agent";
#[cfg(target_os = "macos")]
const PREPARE_PLIST: &str = "/Library/LaunchDaemons/com.nodestats.agent.prepare.plist";
#[cfg(target_os = "macos")]
const PREPARE_JOB: &str = "system/com.nodestats.agent.prepare";
#[cfg(target_os = "macos")]
const LAUNCHCTL: &str = "/bin/launchctl";

#[cfg(target_os = "macos")]
fn plist_xml(config: plist::Dictionary) -> Result<Vec<u8>> {
    let mut xml = Vec::new();
    plist::Value::Dictionary(config).to_writer_xml(&mut xml)?;
    Ok(xml)
}

/// The definition of the background agent. It runs as `user`, never as root.
#[cfg(target_os = "macos")]
fn launchd_agent_plist(binary: &str, state: &str, user: &str) -> Result<Vec<u8>> {
    use plist::Value;
    plist_xml(
        [
            ("Label".to_owned(), "com.nodestats.agent".into()),
            ("UserName".to_owned(), user.into()),
            (
                "ProgramArguments".to_owned(),
                Value::Array(
                    [binary, "run", "--managed", "--state-dir", state]
                        .into_iter()
                        .map(Value::from)
                        .collect(),
                ),
            ),
            ("RunAtLoad".to_owned(), Value::Boolean(true)),
            ("KeepAlive".to_owned(), Value::Boolean(true)),
            ("ThrottleInterval".to_owned(), Value::Integer(30.into())),
        ]
        .into_iter()
        .collect(),
    )
}

/// The definition of the one-shot job that recreates the status directory on every boot.
///
/// `/var/run` is emptied at boot and the agent does not run as root, so a root job hands the
/// directory to the agent's user before the agent publishes its world-readable status cache.
#[cfg(target_os = "macos")]
fn launchd_prepare_plist(user: &str, directory: &Path) -> Result<Vec<u8>> {
    use plist::Value;
    let directory = directory
        .to_str()
        .context("Use a UTF-8 path for the status directory")?;
    plist_xml(
        [
            ("Label".to_owned(), "com.nodestats.agent.prepare".into()),
            (
                "ProgramArguments".to_owned(),
                Value::Array(
                    [
                        "/usr/bin/install",
                        "-d",
                        "-m",
                        "0755",
                        "-o",
                        user,
                        directory,
                    ]
                    .into_iter()
                    .map(Value::from)
                    .collect(),
                ),
            ),
            ("RunAtLoad".to_owned(), Value::Boolean(true)),
        ]
        .into_iter()
        .collect(),
    )
}

#[cfg(target_os = "macos")]
fn load_launchd_job(job: &str, plist: &str, starting: &str) -> Result<()> {
    if installed(LAUNCHCTL, &["print", job])? {
        manage(
            LAUNCHCTL,
            &["bootout", job],
            true,
            "Stopping the previous NodeStats job",
        )?;
    }
    manage(
        LAUNCHCTL,
        &["enable", job],
        true,
        "Enabling NodeStats at boot",
    )?;
    manage(LAUNCHCTL, &["bootstrap", "system", plist], true, starting)
}

#[cfg(target_os = "macos")]
fn install_launchd(binary: &str, state: &str) -> Result<()> {
    let user = username()?;
    let directory = system_directory(Platform::Macos, None);
    install_config(&launchd_agent_plist(binary, state, &user)?, PLIST, "0644")?;
    install_config(
        &launchd_prepare_plist(&user, &directory)?,
        PREPARE_PLIST,
        "0644",
    )?;
    load_launchd_job(
        PREPARE_JOB,
        PREPARE_PLIST,
        "Preparing the NodeStats status directory",
    )?;
    load_launchd_job(JOB, PLIST, "Starting NodeStats")
}

#[cfg(target_os = "linux")]
fn systemctl() -> Result<&'static str> {
    find_tool(&["/usr/bin/systemctl", "/bin/systemctl"])
}

#[cfg(any(target_os = "linux", test))]
fn systemd_argument(value: &str) -> String {
    let mut quoted = String::from("\"");
    for character in value.chars() {
        match character {
            '\\' => quoted.push_str("\\\\"),
            '"' => quoted.push_str("\\\""),
            '%' => quoted.push_str("%%"),
            '\n' => quoted.push_str("\\n"),
            '\r' => quoted.push_str("\\r"),
            '\t' => quoted.push_str("\\t"),
            c if c.is_ascii_control() => quoted.push_str(&format!("\\x{:02x}", c as u32)),
            c => quoted.push(c),
        }
    }
    quoted.push('"');
    quoted
}

/// The unit of the background agent.
///
/// `RuntimeDirectory` makes systemd create the world-readable status directory for the agent's
/// user at every start and remove it on stop, so a stopped service never leaves a stale cache.
#[cfg(any(target_os = "linux", test))]
fn systemd_unit(uid: u32, binary: &str, state: &str) -> Result<String> {
    let directory = system_directory(Platform::Linux, None);
    let runtime = directory
        .file_name()
        .and_then(|name| name.to_str())
        .context("The status directory has no name")?;
    let state = systemd_argument(state);
    Ok(format!(
        "[Unit]\nDescription=NodeStats agent\nAfter=network.target\n\n[Service]\nUser={uid}\nExecStart=:{binary} run --managed --state-dir {state}\nRuntimeDirectory={runtime}\nRuntimeDirectoryMode=0755\nRestart=always\nRestartSec=30s\nNoNewPrivileges=yes\n\n[Install]\nWantedBy=multi-user.target\n"
    ))
}

#[cfg(target_os = "linux")]
fn install_systemd(binary: &str, state: &str) -> Result<()> {
    // SAFETY: getuid has no arguments or side effects.
    let uid = unsafe { libc::getuid() };
    let service = systemd_unit(uid, binary, state)?;
    install_config(
        service.as_bytes(),
        "/etc/systemd/system/nodestats.service",
        "0644",
    )?;
    let systemctl = systemctl()?;
    manage(systemctl, &["daemon-reload"], true, "Reloading systemd")?;
    manage(
        systemctl,
        &["enable", "nodestats.service"],
        true,
        "Enabling NodeStats at boot",
    )?;
    manage(
        systemctl,
        &["restart", "nodestats.service"],
        true,
        "Starting NodeStats",
    )
}

/// The unit of an ESXi collector. It has no status directory of its own, so it never touches the one of the normal agent.
#[cfg(any(target_os = "linux", test))]
fn esxi_systemd_unit(uid: u32, binary: &str, state: &str) -> String {
    let state = systemd_argument(state);
    format!(
        "[Unit]\nDescription=NodeStats ESXi collector\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nUser={uid}\nExecStart=:{binary} esxi run --state-dir {state}\nRestart=always\nRestartSec=30s\nNoNewPrivileges=yes\n\n[Install]\nWantedBy=multi-user.target\n"
    )
}

/// Installs `esxi run` of this executable as the systemd unit `unit`, runs it as the current user, and enables it at boot.
/// No other unit is changed.
#[cfg(target_os = "linux")]
pub fn install_esxi_systemd(unit: &str, state: &Path) -> Result<()> {
    check_setup()?;
    let state = state
        .to_str()
        .context("Use a UTF-8 path for the ESXi state directory")?;
    let executable = std::env::current_exe().context("Locating the NodeStats executable")?;
    let binary = install_executable(&executable)?;
    // SAFETY: getuid has no arguments or side effects.
    let uid = unsafe { libc::getuid() };
    install_config(
        esxi_systemd_unit(uid, &binary, state).as_bytes(),
        &format!("/etc/systemd/system/{unit}"),
        "0644",
    )?;
    let systemctl = systemctl()?;
    manage(systemctl, &["daemon-reload"], true, "Reloading systemd")?;
    manage(
        systemctl,
        &["enable", unit],
        true,
        "Enabling the ESXi collector at boot",
    )?;
    manage(
        systemctl,
        &["restart", unit],
        true,
        "Starting the ESXi collector",
    )
}

#[cfg(any(target_os = "linux", test))]
fn sh_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

#[cfg(target_os = "linux")]
fn openrc_service() -> Result<&'static str> {
    find_tool(&[
        "/sbin/rc-service",
        "/usr/sbin/rc-service",
        "/usr/bin/rc-service",
    ])
}

/// The init script of the background agent.
///
/// `start_pre` provisions the world-readable status directory for the agent's user, because
/// `/run` is emptied at boot.
#[cfg(any(target_os = "linux", test))]
fn openrc_script(openrc_run: &str, user: &str, binary: &str, state: &str) -> Result<String> {
    let directory = system_directory(Platform::Linux, None);
    let directory = sh_quote(
        directory
            .to_str()
            .context("Use a UTF-8 path for the status directory")?,
    );
    let user = sh_quote(user);
    let command_path = sh_quote(binary);
    let state = sh_quote(state);
    Ok(format!(
        "#!{openrc_run}\nname=NodeStats\ncommand={command_path}\ncommand_user={user}\ncommand_args='run --managed'\nexport NODESTATS_STATE_DIR={state}\nsupervisor=supervise-daemon\nrespawn_delay=30\nrespawn_max=0\n\nstart_pre() {{\n\tcheckpath --directory --owner {user} --mode 0755 {directory}\n}}\n"
    ))
}

#[cfg(target_os = "linux")]
fn install_openrc(binary: &str, state: &str) -> Result<()> {
    let openrc_run = find_tool(&["/sbin/openrc-run", "/usr/sbin/openrc-run"])?;
    let service = openrc_script(openrc_run, &username()?, binary, state)?;
    install_config(service.as_bytes(), "/etc/init.d/nodestats", "0755")?;
    let update = find_tool(&[
        "/sbin/rc-update",
        "/usr/sbin/rc-update",
        "/usr/bin/rc-update",
    ])?;
    manage(
        update,
        &["add", "nodestats", "default"],
        true,
        "Enabling NodeStats at boot",
    )?;
    let rc = openrc_service()?;
    let verb = if installed(rc, &["nodestats", "status"])? {
        "restart"
    } else {
        "start"
    };
    manage(rc, &["nodestats", verb], true, "Starting NodeStats")
}

pub fn control(manager: &Manager, action: Action) -> Result<()> {
    let (_verb, operation) = match action {
        Action::Status => ("status", "Checking the NodeStats service"),
        Action::Start => ("start", "Starting NodeStats"),
        Action::Stop => ("stop", "Stopping NodeStats"),
        Action::Restart => ("restart", "Restarting NodeStats"),
    };
    match manager {
        #[cfg(target_os = "macos")]
        Manager::Launchd => match action {
            Action::Status => manage(LAUNCHCTL, &["print", JOB], false, operation),
            Action::Start if installed(LAUNCHCTL, &["print", JOB])? => {
                manage(LAUNCHCTL, &["kickstart", JOB], true, operation)
            }
            Action::Start => manage(LAUNCHCTL, &["bootstrap", "system", PLIST], true, operation),
            Action::Stop => manage(LAUNCHCTL, &["bootout", JOB], true, operation),
            Action::Restart if installed(LAUNCHCTL, &["print", JOB])? => {
                manage(LAUNCHCTL, &["kickstart", "-k", JOB], true, operation)
            }
            Action::Restart => manage(LAUNCHCTL, &["bootstrap", "system", PLIST], true, operation),
        },
        #[cfg(target_os = "linux")]
        Manager::Systemd => manage(
            systemctl()?,
            &["--no-pager", _verb, "nodestats.service"],
            !matches!(action, Action::Status),
            operation,
        ),
        #[cfg(target_os = "linux")]
        Manager::OpenRc => manage(
            openrc_service()?,
            &["nodestats", _verb],
            !matches!(action, Action::Status),
            operation,
        ),
    }
}

#[cfg(test)]
mod common_tests {
    use super::*;

    #[test]
    fn managed_executable_path_prefers_package_manager_locations() {
        let dir = tempfile::tempdir().unwrap();
        let cellar_bin = dir.path().join("cellar-nodestats");
        fs::write(&cellar_bin, b"").unwrap();
        let homebrew_link = dir.path().join("homebrew-nodestats");
        std::os::unix::fs::symlink(&cellar_bin, &homebrew_link).unwrap();

        let candidates = [
            Path::new("/opt/homebrew/bin/nodestats"),
            Path::new("/usr/bin/nodestats"),
            Path::new("/usr/local/bin/nodestats"),
            homebrew_link.as_path(),
        ];

        assert_eq!(
            managed_executable_path(Path::new("/opt/homebrew/bin/nodestats"), &candidates),
            Some("/opt/homebrew/bin/nodestats".to_owned())
        );
        assert_eq!(
            managed_executable_path(Path::new("/usr/bin/nodestats"), &candidates),
            Some("/usr/bin/nodestats".to_owned())
        );
        assert_eq!(
            managed_executable_path(&cellar_bin, &candidates),
            Some(homebrew_link.to_string_lossy().into_owned())
        );
        assert_eq!(
            managed_executable_path(Path::new("/tmp/downloads/nodestats"), &candidates),
            None
        );
    }
}

#[cfg(test)]
mod service_definition_tests {
    use super::*;

    #[test]
    fn service_manager_treats_state_paths_as_data() {
        assert_eq!(
            systemd_argument(r#"/home/A $ B%20/"quoted""#),
            r#""/home/A $ B%%20/\"quoted\"""#
        );
        assert_eq!(
            sh_quote("/home/O'Brian/$(false)"),
            "'/home/O'\\''Brian/$(false)'"
        );
    }

    #[test]
    fn the_systemd_unit_provisions_the_world_readable_status_directory() {
        let unit = systemd_unit(1000, "/usr/local/bin/nodestats", "/home/a/state").unwrap();
        assert!(unit.contains("User=1000\n"));
        assert!(unit.contains("RuntimeDirectory=nodestats\n"));
        assert!(unit.contains("RuntimeDirectoryMode=0755\n"));
        assert!(unit.contains(
            "ExecStart=:/usr/local/bin/nodestats run --managed --state-dir \"/home/a/state\"\n"
        ));
        assert!(unit.contains("NoNewPrivileges=yes\n"));
    }

    #[test]
    fn the_esxi_unit_runs_the_collector_as_the_user_without_a_status_directory() {
        let unit = esxi_systemd_unit(
            1000,
            "/usr/local/bin/nodestats",
            "/home/a/My \"state\" 50%/x",
        );
        assert_eq!(
            unit,
            "[Unit]\nDescription=NodeStats ESXi collector\nAfter=network-online.target\nWants=network-online.target\n\n[Service]\nUser=1000\nExecStart=:/usr/local/bin/nodestats esxi run --state-dir \"/home/a/My \\\"state\\\" 50%%/x\"\nRestart=always\nRestartSec=30s\nNoNewPrivileges=yes\n\n[Install]\nWantedBy=multi-user.target\n"
        );
    }

    #[test]
    fn the_systemd_runtime_directory_is_the_documented_system_location() {
        let unit = systemd_unit(1000, "/usr/bin/nodestats", "/state").unwrap();
        let name = unit
            .lines()
            .find_map(|line| line.strip_prefix("RuntimeDirectory="))
            .unwrap();
        assert_eq!(
            Path::new("/run").join(name),
            system_directory(Platform::Linux, None)
        );
        assert_eq!(
            system_directory(Platform::Linux, None),
            Path::new("/run/nodestats")
        );
    }

    #[test]
    fn the_openrc_script_checks_the_status_directory_before_every_start() {
        let script =
            openrc_script("/sbin/openrc-run", "alice", "/usr/bin/nodestats", "/state").unwrap();
        assert!(script.starts_with("#!/sbin/openrc-run\n"));
        assert!(script.contains("command_user='alice'\n"));
        assert!(script.contains("command_args='run --managed'\n"));
        assert!(script.contains(
            "start_pre() {\n\tcheckpath --directory --owner 'alice' --mode 0755 '/run/nodestats'\n}\n"
        ));
    }

    #[test]
    fn a_hostile_user_name_cannot_break_out_of_the_openrc_script() {
        let script = openrc_script(
            "/sbin/openrc-run",
            "a'; rm -rf /; '",
            "/usr/bin/nodestats",
            "/state",
        )
        .unwrap();
        let quoted = "'a'\\''; rm -rf /; '\\'''";
        assert!(script.contains(&format!("command_user={quoted}\n")));
        assert!(script.contains(&format!("--owner {quoted} --mode")));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn the_launchd_agent_runs_unprivileged_and_the_prepare_job_hands_it_the_directory() {
        let agent = String::from_utf8(
            launchd_agent_plist("/usr/local/bin/nodestats", "/state", "alice").unwrap(),
        )
        .unwrap();
        assert!(agent.contains("<key>UserName</key>\n\t<string>alice</string>"));
        assert!(agent.contains("<string>--managed</string>"));
        let prepare = String::from_utf8(
            launchd_prepare_plist("alice", &system_directory(Platform::Macos, None)).unwrap(),
        )
        .unwrap();
        assert!(prepare.contains("<string>com.nodestats.agent.prepare</string>"));
        for argument in [
            "/usr/bin/install",
            "-d",
            "0755",
            "alice",
            "/var/run/nodestats",
        ] {
            assert!(
                prepare.contains(&format!("<string>{argument}</string>")),
                "{argument}"
            );
        }
        assert!(prepare.contains("<key>RunAtLoad</key>\n\t<true/>"));
        assert!(!prepare.contains("UserName"));
    }
}
