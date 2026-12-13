use wayland_client::{Connection, Dispatch, Proxy, QueueHandle};
use wayland_protocols_plasma::plasma_window_management::client::{
    org_kde_plasma_window::{self as window, OrgKdePlasmaWindow},
    org_kde_plasma_window_management::{self as manager, OrgKdePlasmaWindowManagement},
};

use super::{Hud, Target};

#[derive(Default)]
pub(super) struct Window {
    app_id: String,
    resource_name: String,
    pid: u32,
    center: Option<(i32, i32)>,
    pub(super) active: bool,
    ready: bool,
}

impl Window {
    pub(super) fn target(&self) -> Option<Target> {
        if !self.ready {
            return None;
        }
        let app_id = if self.app_id.is_empty() {
            &self.resource_name
        } else {
            &self.app_id
        };
        Target::new(app_id, self.pid, None, self.center, None)
    }
}

impl Dispatch<OrgKdePlasmaWindowManagement, ()> for Hud {
    fn event(
        state: &mut Self,
        manager: &OrgKdePlasmaWindowManagement,
        event: manager::Event,
        _: &(),
        _: &Connection,
        qh: &QueueHandle<Self>,
    ) {
        let handle = match event {
            manager::Event::Window { id } if manager.version() < 13 => {
                manager.get_window(id, qh, ())
            }
            manager::Event::WindowWithUuid { uuid, .. } => manager.get_window_by_uuid(uuid, qh, ()),
            _ => return,
        };
        state.plasma_windows.insert(handle.id(), Window::default());
    }
}

impl Dispatch<OrgKdePlasmaWindow, ()> for Hud {
    fn event(
        state: &mut Self,
        handle: &OrgKdePlasmaWindow,
        event: window::Event,
        _: &(),
        _: &Connection,
        _: &QueueHandle<Self>,
    ) {
        let id = handle.id();
        if matches!(event, window::Event::Unmapped) {
            state.plasma_windows.remove(&id);
            handle.destroy();
            return;
        }
        let Some(window) = state.plasma_windows.get_mut(&id) else {
            return;
        };
        match event {
            window::Event::AppIdChanged { app_id } => window.app_id = app_id,
            window::Event::ResourceNameChanged { resource_name } => {
                window.resource_name = resource_name
            }
            window::Event::PidChanged { pid } => window.pid = pid,
            window::Event::Geometry {
                x,
                y,
                width,
                height,
            } => {
                window.center = Some((
                    x.saturating_add(width as i32 / 2),
                    y.saturating_add(height as i32 / 2),
                ));
            }
            window::Event::StateChanged { flags } => window.active = flags & 1 != 0,
            window::Event::InitialState => window.ready = true,
            _ => {}
        }
    }
}
