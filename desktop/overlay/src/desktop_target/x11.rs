use std::collections::{BTreeMap, VecDeque};
use std::fs;
use std::path::Path;
use std::thread;

use winit::event_loop::EventLoopProxy;
use x11rb::connection::Connection;
use x11rb::protocol::xproto::{
    Atom, AtomEnum, ChangeWindowAttributesAux, ConnectionExt, EventMask, Window,
};
use x11rb::protocol::Event;
use x11rb::rust_connection::RustConnection;

use super::{Foreground, FrameTarget};
use crate::UserEvent;

struct Desktop {
    connection: RustConnection,
    roots: Vec<Window>,
    active_window: Atom,
    client_list: Atom,
    pid: Atom,
}

impl Desktop {
    fn connect() -> Option<Self> {
        let (connection, _) = x11rb::connect(None).ok()?;
        let roots = connection
            .setup()
            .roots
            .iter()
            .map(|screen| screen.root)
            .collect();
        let atom = |name| Some(connection.intern_atom(false, name).ok()?.reply().ok()?.atom);
        let active_window = atom(b"_NET_ACTIVE_WINDOW")?;
        let client_list = atom(b"_NET_CLIENT_LIST")?;
        let pid = atom(b"_NET_WM_PID")?;
        Some(Self {
            connection,
            roots,
            active_window,
            client_list,
            pid,
        })
    }

    fn app(&self, window: Window) -> Option<(String, String, u32)> {
        let pid = self
            .connection
            .get_property(false, window, self.pid, AtomEnum::CARDINAL, 0, 1)
            .ok()?
            .reply()
            .ok()?
            .value32()?
            .next()
            .filter(|pid| *pid > 0)?;
        let class = self
            .connection
            .get_property(false, window, AtomEnum::WM_CLASS, AtomEnum::STRING, 0, 128)
            .ok()?
            .reply()
            .ok()?;
        let class = class
            .value
            .split(|byte| *byte == 0)
            .filter(|part| !part.is_empty())
            .next_back()
            .map(String::from_utf8_lossy)
            .map(|name| name.into_owned());
        let path = fs::read_link(format!("/proc/{pid}/exe")).ok();
        let label = class.as_deref().or_else(|| {
            path.as_deref()
                .and_then(Path::file_name)
                .and_then(|name| name.to_str())
        })?;
        // Wine and browser windows can use the same executable for different app classes.
        let key = path.as_deref().map_or_else(
            || format!("class:{label}"),
            |path| match &class {
                Some(class) => format!("{}#{class}", path.to_string_lossy()),
                None => path.to_string_lossy().into_owned(),
            },
        );
        Some((key, label.to_owned(), pid))
    }

    fn foreground(&self) -> Option<Foreground> {
        let mut focused = self.connection.get_input_focus().ok()?.reply().ok()?.focus;
        if focused <= 1 || self.roots.contains(&focused) {
            return None;
        }
        // EWMH reports the managed toplevel. Verify that X actually has input focus
        // inside it, since XWayland can retain the last active X window.
        let active = self.roots.iter().find_map(|root| {
            self.connection
                .get_property(false, *root, self.active_window, AtomEnum::WINDOW, 0, 1)
                .ok()?
                .reply()
                .ok()?
                .value32()?
                .next()
                .filter(|window| *window != 0)
        });
        let mut top = None;
        for _ in 0..16 {
            if let Some((id, _, pid)) = self.app(focused) {
                top = Some((focused, id, pid));
            }
            if active == Some(focused) {
                break;
            }
            let parent = self
                .connection
                .query_tree(focused)
                .ok()?
                .reply()
                .ok()?
                .parent;
            if parent == 0 || parent == focused || self.roots.contains(&parent) {
                break;
            }
            focused = parent;
        }
        let (window, id, pid) = top?;
        let center = self.center(window);
        Some(Foreground {
            id,
            target: FrameTarget {
                pid,
                window: window.into(),
            },
            center,
        })
    }

    fn center(&self, window: Window) -> Option<(i32, i32)> {
        let geo = self.connection.get_geometry(window).ok()?.reply().ok()?;
        let origin = self
            .connection
            .translate_coordinates(window, geo.root, 0, 0)
            .ok()?
            .reply()
            .ok()?;
        Some((
            i32::from(origin.dst_x) + i32::from(geo.width) / 2,
            i32::from(origin.dst_y) + i32::from(geo.height) / 2,
        ))
    }

    fn children(&self, window: Window) -> Vec<Window> {
        self.connection
            .query_tree(window)
            .ok()
            .and_then(|request| request.reply().ok())
            .map_or_else(Vec::new, |tree| tree.children)
    }

    fn clients(&self, root: Window) -> (Vec<Window>, bool) {
        let windows = self
            .connection
            .get_property(false, root, self.client_list, AtomEnum::WINDOW, 0, 8192)
            .ok()
            .and_then(|request| request.reply().ok())
            .and_then(|reply| reply.value32().map(|windows| windows.collect::<Vec<_>>()))
            .unwrap_or_default();
        if windows.is_empty() {
            (self.children(root), true)
        } else {
            (windows, false)
        }
    }
}

pub(crate) struct ForegroundTracker(Option<Desktop>);

impl ForegroundTracker {
    pub(crate) fn new() -> Self {
        Self(Desktop::connect())
    }

    pub(crate) fn foreground(&self) -> Option<Foreground> {
        self.0.as_ref()?.foreground()
    }

    pub(crate) fn application_for_window(&self, window: u64) -> Option<(String, String, u32)> {
        self.0.as_ref()?.app(u32::try_from(window).ok()?)
    }
}

pub(super) fn list_apps() -> Option<BTreeMap<String, String>> {
    let desktop = Desktop::connect()?;
    let mut apps = BTreeMap::new();
    for root in &desktop.roots {
        let (windows, walk_children) = desktop.clients(*root);
        let mut pending = windows
            .into_iter()
            .map(|window| (window, 0))
            .collect::<VecDeque<_>>();
        for _ in 0..8192 {
            let Some((window, depth)) = pending.pop_front() else {
                break;
            };
            if let Some((key, name, pid)) = desktop.app(window) {
                if pid != std::process::id()
                    && !key
                        .split('#')
                        .next()
                        .is_some_and(|path| path.ends_with("/nodestats-overlay"))
                {
                    apps.entry(key).or_insert(name);
                }
            } else if walk_children && depth < 4 {
                // Some XWayland window managers reparent clients without publishing
                // _NET_CLIENT_LIST. Their decoration windows have no client PID.
                pending.extend(
                    desktop
                        .children(window)
                        .into_iter()
                        .map(|child| (child, depth + 1)),
                );
            }
        }
    }
    Some(apps)
}

pub(crate) fn watch_focus(proxy: EventLoopProxy<UserEvent>) -> Option<thread::JoinHandle<()>> {
    let desktop = Desktop::connect()?;
    let active_property = desktop.roots.iter().any(|root| {
        desktop
            .connection
            .get_property(false, *root, desktop.active_window, AtomEnum::WINDOW, 0, 1)
            .ok()
            .and_then(|request| request.reply().ok())
            .is_some_and(|reply| reply.format == 32)
    });
    if !active_property {
        return None;
    }
    for root in &desktop.roots {
        desktop
            .connection
            .change_window_attributes(
                *root,
                &ChangeWindowAttributesAux::new()
                    .event_mask(EventMask::PROPERTY_CHANGE | EventMask::FOCUS_CHANGE),
            )
            .ok()?
            .check()
            .ok()?;
    }
    thread::Builder::new()
        .name("hud-x11-focus".into())
        .spawn(move || {
            while let Ok(event) = desktop.connection.wait_for_event() {
                let relevant = match event {
                    Event::PropertyNotify(event) => event.atom == desktop.active_window,
                    Event::FocusIn(_) | Event::FocusOut(_) => true,
                    _ => false,
                };
                if relevant && proxy.send_event(UserEvent::ContextChanged).is_err() {
                    break;
                }
            }
        })
        .ok()
}
