use std::io::{self, Read, Write};
use std::os::unix::net::UnixStream;
use std::thread;
use std::time::Duration;

use serde_json::Value;

use super::{Target, Update};

const GET_TREE: u32 = 4;
const SUBSCRIBE: u32 = 2;
const MAGIC: &[u8; 6] = b"i3-ipc";
const MAX_MESSAGE: u32 = 16 * 1024 * 1024;

fn connection() -> io::Result<UnixStream> {
    let path = std::env::var_os("SWAYSOCK")
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "SWAYSOCK is unset"))?;
    let socket = UnixStream::connect(path)?;
    socket.set_read_timeout(Some(Duration::from_secs(1)))?;
    socket.set_write_timeout(Some(Duration::from_secs(1)))?;
    Ok(socket)
}

fn send(socket: &mut UnixStream, message_type: u32, payload: &[u8]) -> io::Result<()> {
    socket.write_all(MAGIC)?;
    socket.write_all(&(payload.len() as u32).to_le_bytes())?;
    socket.write_all(&message_type.to_le_bytes())?;
    socket.write_all(payload)
}

fn receive(socket: &mut UnixStream) -> io::Result<(u32, Value)> {
    let mut magic = [0; 6];
    let mut number = [0; 4];
    socket.read_exact(&mut magic)?;
    socket.read_exact(&mut number)?;
    let len = u32::from_le_bytes(number);
    if &magic != MAGIC || len > MAX_MESSAGE {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "invalid Sway IPC header",
        ));
    }
    socket.read_exact(&mut number)?;
    let kind = u32::from_le_bytes(number);
    let mut body = vec![0; len as usize];
    socket.read_exact(&mut body)?;
    Ok((kind, serde_json::from_slice(&body)?))
}

fn request(socket: &mut UnixStream, kind: u32, payload: &[u8]) -> io::Result<Value> {
    send(socket, kind, payload)?;
    let (reply_kind, value) = receive(socket)?;
    if reply_kind != kind {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "unexpected Sway IPC reply",
        ));
    }
    Ok(value)
}

#[derive(Default)]
pub(super) struct Snapshot {
    pub(super) apps: Vec<Target>,
    pub(super) active: Option<Target>,
    pub(super) output: Option<String>,
}

fn read_node(node: &Value, output: Option<&str>, depth: usize, snapshot: &mut Snapshot) {
    if depth > 64 {
        return;
    }
    let output = if node["type"] == "output" {
        node["name"].as_str()
    } else {
        output
    };
    let active = node["focused"] == true;
    if active {
        snapshot.output = output.map(str::to_owned);
    }
    let app_id = node["app_id"]
        .as_str()
        .or_else(|| node["window_properties"]["class"].as_str());
    let pid = node["pid"].as_u64().and_then(|pid| u32::try_from(pid).ok());
    if let Some(target) = app_id.zip(pid).and_then(|(app, pid)| {
        Target::new(
            app,
            pid,
            output.map(str::to_owned),
            None,
            node["window"].as_u64(),
        )
    }) {
        if active {
            snapshot.active = Some(target.clone());
        }
        snapshot.apps.push(target);
    }
    for key in ["nodes", "floating_nodes"] {
        if let Some(children) = node[key].as_array() {
            for child in children {
                read_node(child, output, depth + 1, snapshot);
            }
        }
    }
}

pub(super) fn snapshot() -> io::Result<Snapshot> {
    let mut socket = connection()?;
    let tree = request(&mut socket, GET_TREE, b"")?;
    let mut snapshot = Snapshot::default();
    read_node(&tree, None, 0, &mut snapshot);
    Ok(snapshot)
}

pub(super) fn watch(sender: calloop::channel::Sender<Update>) -> io::Result<()> {
    let mut events = connection()?;
    let response = request(
        &mut events,
        SUBSCRIBE,
        br#"["window","workspace","output"]"#,
    )?;
    if response["success"] != true {
        return Err(io::Error::other("could not subscribe to Sway focus"));
    }
    events.set_read_timeout(None)?;
    thread::spawn(move || loop {
        let update = snapshot()
            .map(|state| (state.active, state.output))
            .unwrap_or_default();
        if sender.send(Update::SwayTarget(update.0, update.1)).is_err() {
            return;
        }
        loop {
            let Ok((kind, event)) = receive(&mut events) else {
                let _ = sender.send(Update::SwayTarget(None, None));
                return;
            };
            if kind != 0x8000_0003
                || matches!(
                    event["change"].as_str(),
                    Some("focus" | "new" | "close" | "move" | "fullscreen_mode" | "floating")
                )
            {
                break;
            }
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn native_and_xwayland_windows_keep_distinct_targets() {
        let tree = json!({
            "type": "output", "name": "DP-1", "nodes": [{
                "type": "workspace", "focused": false, "nodes": [{
                    "app_id": "org.example.Native", "pid": 42, "focused": true,
                }], "floating_nodes": [{
                    "window_properties": { "class": "ExampleX11" }, "pid": 43, "window": 101,
                }]
            }]
        });
        let mut state = Snapshot::default();
        read_node(&tree, None, 0, &mut state);
        let active = state.active.unwrap();
        assert_eq!(active.id, "wayland:org.example.Native");
        assert_eq!(active.pid, 42);
        assert!(active.x_window.is_none());
        assert_eq!(state.output.as_deref(), Some("DP-1"));
        assert_eq!(state.apps[1].x_window, Some(101));
    }
}
