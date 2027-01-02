mod plasma;
mod sway;

use std::collections::{BTreeMap, HashMap};
use std::time::Instant;

use calloop::{channel, EventLoop};
use calloop_wayland_source::WaylandSource;
use smithay_client_toolkit::{
    compositor::{CompositorHandler, CompositorState, Region},
    delegate_compositor, delegate_layer, delegate_output, delegate_registry, delegate_shm,
    output::{OutputHandler, OutputInfo, OutputState},
    registry::{ProvidesRegistryState, RegistryState},
    registry_handlers,
    shell::{
        wlr_layer::{
            Anchor, KeyboardInteractivity, Layer, LayerShell, LayerShellHandler, LayerSurface,
            LayerSurfaceConfigure,
        },
        WaylandSurface,
    },
    shm::{
        slot::{Buffer, SlotPool},
        Shm, ShmHandler,
    },
};
use wayland_client::{
    backend::ObjectId,
    globals::registry_queue_init,
    protocol::{
        wl_output::{Transform, WlOutput},
        wl_shm,
        wl_surface::WlSurface,
    },
    Connection, EventQueue, QueueHandle,
};
use wayland_protocols_plasma::plasma_window_management::client::org_kde_plasma_window_management::OrgKdePlasmaWindowManagement;

use crate::{
    app_metrics::{self, AppMetricsSampler},
    desktop_target::{ForegroundTracker, FrameTarget},
    frame_capture::{FrameMonitor, FrameRate, FrameReading},
    frametime::{self, FrameStats},
    render::{MetricHistory, MetricLine, MetricStatus, COLOR_OUTSIDE},
    resolve_display_lines, should_apply_app_scope, wants_capture, Config, HudRenderer, HudVisual,
    IncomingMessage, Position,
};

type Error = Box<dyn std::error::Error>;

pub(crate) fn session_available() -> bool {
    std::env::var_os("WAYLAND_DISPLAY").is_some()
        || std::env::var_os("WAYLAND_SOCKET").is_some()
        || std::env::var_os("XDG_SESSION_TYPE").is_some_and(|kind| kind == "wayland")
}

pub(crate) struct Session {
    connection: Connection,
    queue: EventQueue<Hud>,
    hud: Hud,
    sway: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Target {
    id: String,
    label: String,
    pid: u32,
    output: Option<String>,
    center: Option<(i32, i32)>,
    x_window: Option<u64>,
}

impl Target {
    fn new(
        app: &str,
        pid: u32,
        output: Option<String>,
        center: Option<(i32, i32)>,
        x_window: Option<u64>,
    ) -> Option<Self> {
        if app.is_empty()
            || app.len() > 4088
            || app.contains('\0')
            || pid == 0
            || pid == std::process::id()
        {
            return None;
        }
        let label = app.rsplit('.').next().unwrap_or(app);
        Some(Self {
            id: format!("wayland:{app}"),
            label: label.to_owned(),
            pid,
            output,
            center,
            x_window,
        })
    }
}

enum Update {
    Message(IncomingMessage),
    SwayTarget(Option<Target>, Option<String>),
    Frames(FrameTarget, FrameReading),
    Exit,
}

struct Hud {
    qh: QueueHandle<Self>,
    registry: RegistryState,
    outputs: OutputState,
    compositor: CompositorState,
    layer_shell: LayerShell,
    shm: Shm,
    plasma: Option<OrgKdePlasmaWindowManagement>,
    plasma_windows: HashMap<ObjectId, plasma::Window>,
    sway_target: Option<Target>,
    sway_output: Option<String>,
    x11: Option<ForegroundTracker>,
    layer: Option<Placement>,
    pool: SlotPool,
    buffers: Vec<Buffer>,
    pixels: Vec<u32>,
    renderer: HudRenderer,
    history: MetricHistory,
    history_dirty: bool,
    visual: Option<HudVisual>,
    dimensions: (u32, u32),
    buffer_dimensions: (u32, u32),
    painted_opacity: Option<u8>,
    config: Config,
    application: std::ffi::CString,
    lines: Vec<MetricLine>,
    app_metrics: AppMetricsSampler,
    memory_deadline: Option<Instant>,
    capture: Option<FrameMonitor>,
    fps_target: Option<FrameTarget>,
    fps: Option<FrameRate>,
    frame_stats: Option<FrameStats>,
    demo: bool,
    exit: bool,
}

struct Placement {
    layer: LayerSurface,
    output: Option<WlOutput>,
    configured: bool,
    position: Position,
}

impl Session {
    pub(crate) fn connect() -> Result<Self, Error> {
        let connection = Connection::connect_to_env()?;
        let (globals, mut queue) = registry_queue_init(&connection)?;
        let qh = queue.handle();
        let compositor = CompositorState::bind(&globals, &qh)?;
        let layer_shell = LayerShell::bind(&globals, &qh)?;
        let shm = Shm::bind(&globals, &qh)?;
        let pool = SlotPool::new(4096, &shm)?;
        let plasma = globals.bind(&qh, 17..=17, ()).ok();
        let mut hud = Hud {
            registry: RegistryState::new(&globals),
            outputs: OutputState::new(&globals, &qh),
            compositor,
            layer_shell,
            shm,
            plasma,
            plasma_windows: HashMap::new(),
            sway_target: None,
            sway_output: None,
            x11: None,
            layer: None,
            pool,
            buffers: Vec::new(),
            pixels: Vec::new(),
            renderer: HudRenderer::new(),
            history: MetricHistory::default(),
            history_dirty: false,
            visual: None,
            dimensions: (0, 0),
            buffer_dimensions: (0, 0),
            painted_opacity: None,
            config: Config::default(),
            qh,
            application: Default::default(),
            lines: Vec::new(),
            app_metrics: AppMetricsSampler::default(),
            memory_deadline: None,
            capture: None,
            fps_target: None,
            frame_stats: None,
            fps: None,
            demo: false,
            exit: false,
        };
        // One roundtrip for outputs and window handles, another for their initial state.
        queue.roundtrip(&mut hud)?;
        queue.roundtrip(&mut hud)?;
        let sway = hud.plasma.is_none() && sway::snapshot().is_ok();
        Ok(Self {
            connection,
            queue,
            hud,
            sway,
        })
    }

    pub(crate) fn application_targeting(&self) -> bool {
        self.hud.plasma.is_some() || self.sway
    }

    pub(crate) fn list_apps(&self) -> BTreeMap<String, String> {
        let native = if self.hud.plasma.is_some() {
            self.hud
                .plasma_windows
                .values()
                .filter_map(plasma::Window::target)
                .collect()
        } else if self.sway {
            sway::snapshot().map(|state| state.apps).unwrap_or_default()
        } else {
            Vec::new()
        };
        let mut apps = BTreeMap::new();
        // Keep XWayland app IDs compatible with saved X11 selections.
        let tracker = std::env::var_os("DISPLAY")
            .is_some()
            .then(ForegroundTracker::new);
        for target in native {
            if let Some((id, label)) = target
                .x_window
                .and_then(|window| tracker.as_ref()?.application_for_window(window))
                .filter(|(_, _, pid)| *pid == target.pid)
                .map(|(id, label, _)| (id, label))
            {
                apps.entry(id).or_insert(label);
            } else {
                apps.entry(target.id).or_insert(target.label);
            }
        }
        apps
    }

    pub(crate) fn run(self, config: Config, demo: bool) -> Result<(), Error> {
        let Self {
            connection,
            queue,
            mut hud,
            sway,
        } = self;
        let mut event_loop = EventLoop::<Hud>::try_new()?;
        let handle = event_loop.handle();
        let (sender, source) = channel::channel::<Update>();
        handle
            .insert_source(source, |event, _, hud| {
                if let channel::Event::Msg(update) = event {
                    hud.update(update);
                }
            })
            .map_err(|error| error.error)?;
        WaylandSource::new(connection, queue).insert(handle)?;
        hud.config = config;
        hud.demo = demo;

        if demo {
            crate::spawn_demo_feeder(move |message| sender.send(Update::Message(message)).is_ok());
        } else {
            if sway {
                sway::watch(sender.clone())?;
            }
            if std::env::var_os("DISPLAY").is_some() {
                hud.x11 = Some(ForegroundTracker::new());
                let capture_sender = sender.clone();
                hud.capture = Some(FrameMonitor::new(move |target, reading| {
                    target.is_none_or(|target| {
                        capture_sender.send(Update::Frames(target, reading)).is_ok()
                    })
                }));
            }
            crate::spawn_stdin_reader(move |message| {
                sender
                    .send(message.map_or(Update::Exit, Update::Message))
                    .is_ok()
            });
        }

        // Every draw originates in stdin, a compositor event, or an active app's RAM deadline.
        while !hud.exit {
            hud.refresh()?;
            event_loop.dispatch(
                hud.memory_deadline
                    .map(|at| at.saturating_duration_since(Instant::now())),
                &mut hud,
            )?;
        }
        Ok(())
    }
}

impl Hud {
    fn update(&mut self, update: Update) {
        match update {
            Update::Message(IncomingMessage::Application(application)) => {
                if self.application != application {
                    self.application = application;
                    self.app_metrics.reset();
                    self.history.clear();
                    self.history_dirty = false;
                }
            }
            Update::Message(IncomingMessage::Config(config)) => {
                if self.config.scope != config.scope {
                    self.app_metrics.reset();
                    self.history.clear();
                    self.history_dirty = false;
                }
                self.config = config;
            }
            Update::Message(IncomingMessage::Frame { lines }) => {
                self.lines = lines;
                if self.config.graphs {
                    self.history_dirty = true;
                }
            }
            Update::SwayTarget(target, output) => {
                self.sway_target = target;
                self.sway_output = output;
            }
            Update::Frames(target, reading) if self.fps_target == Some(target) => {
                self.fps = reading.rate;
                self.frame_stats = reading.stats;
                if self.config.graphs {
                    self.history_dirty = true;
                }
            }
            Update::Frames(..) => {}
            Update::Exit => self.exit = true,
        }
    }

    fn target(&self) -> Option<Target> {
        if self.plasma.is_some() {
            self.plasma_windows
                .values()
                .find_map(|window| window.active.then(|| window.target()).flatten())
        } else {
            self.sway_target.clone()
        }
    }

    fn output_for(&self, target: Option<&Target>) -> Option<WlOutput> {
        let name = target
            .and_then(|target| target.output.as_deref())
            .or(self.sway_output.as_deref());
        let center = target.and_then(|target| target.center);
        if name.is_some() || center.is_some() {
            let matching = self.outputs.outputs().find(|output| {
                let Some(info) = self.outputs.info(output) else {
                    return false;
                };
                if let Some(name) = name {
                    return info.name.as_deref() == Some(name);
                }
                center.is_some_and(|(x, y)| output_contains(&info, x, y))
            });
            if matching.is_some() {
                return matching;
            }
        }
        self.layer
            .as_ref()
            .and_then(|current| current.output.clone())
            .filter(|current| self.outputs.outputs().any(|output| output == *current))
            .or_else(|| self.outputs.outputs().next())
    }

    fn refresh(&mut self) -> Result<(), Error> {
        let scoped = !self.application.as_bytes().is_empty();
        let wants_fps = !self.demo && wants_capture(&self.lines);
        let target = self.target();
        // A compositor PID must agree with the X11 focus before using XWayland telemetry.
        let x11 = target
            .as_ref()
            .filter(|target| target.x_window.is_some() || self.plasma.is_some())
            .and_then(|target| {
                if !wants_fps && (!scoped || target.id.as_bytes() == self.application.as_bytes()) {
                    return None;
                }
                let tracker = self.x11.as_ref()?;
                if let Some(window) = target.x_window {
                    let (id, _, pid) = tracker.application_for_window(window)?;
                    return (pid == target.pid).then_some((id, FrameTarget { pid, window }));
                }
                let focus = tracker.foreground()?;
                (focus.target.pid == target.pid).then_some((focus.id, focus.target))
            });
        let app_selected = !scoped
            || target.as_ref().is_some_and(|target| {
                target.id.as_bytes() == self.application.as_bytes()
                    || x11
                        .as_ref()
                        .is_some_and(|(id, _)| id.as_bytes() == self.application.as_bytes())
            });
        let visible = !self.lines.is_empty() && app_selected;
        let fps_target = x11
            .as_ref()
            .map(|(_, frame)| *frame)
            .filter(|_| wants_fps && visible);
        if self.fps_target != fps_target {
            self.fps_target = fps_target;
            self.fps = None;
            self.frame_stats = None;
            if let Some(capture) = self.capture.as_ref() {
                capture.set_target(fps_target);
            }
        }
        let scope_app = should_apply_app_scope(self.application.as_bytes(), self.config.scope);
        let pid = target
            .as_ref()
            .filter(|_| visible && scope_app && self.lines.iter().any(app_metrics::is_scoped_line))
            .map_or(0, |target| target.pid);
        self.app_metrics.update(pid);
        self.memory_deadline = self.app_metrics.deadline();
        if !visible {
            self.layer = None;
            return Ok(());
        }

        let output = self.output_for(target.as_ref());
        if self
            .layer
            .as_ref()
            .is_none_or(|current| current.output != output)
        {
            self.layer = Some(self.create_layer(output.clone())?);
            self.painted_opacity = None;
        }
        let info = output.as_ref().and_then(|output| self.outputs.info(output));
        let scale = info
            .as_ref()
            .map_or(1, |info| info.scale_factor.clamp(1, 8));
        let mut lines =
            resolve_display_lines(&self.lines, self.fps.map(|rate| rate.value), self.demo);
        frametime::apply_lines(&mut lines, self.frame_stats.as_ref());
        for line in &mut lines {
            match line.metric.as_deref() {
                Some("fps") if self.fps.is_some_and(|rate| rate.estimated) => {
                    line.label = "FPS~".to_owned()
                }
                Some("displayHz") => {
                    if let Some(mode) = info.as_ref().and_then(|output| {
                        output
                            .modes
                            .iter()
                            .find(|mode| mode.current && mode.refresh_rate > 0)
                    }) {
                        line.value = (f64::from(mode.refresh_rate) / 1000.0).round().to_string();
                        line.status = Some(MetricStatus::Good);
                    }
                }
                _ => {}
            }
        }
        if scope_app {
            self.app_metrics.apply(pid, &mut lines);
        }
        if self.config.graphs {
            if self.history_dirty {
                self.history.record(&lines);
                self.history_dirty = false;
            }
        } else {
            self.history_dirty = false;
        }
        let visual = HudVisual {
            lines,
            size: self.config.size,
            color: self.config.color,
            layout: self.config.layout,
            graphs: self.config.graphs,
            scope_app,
            history_revision: if self.config.graphs {
                self.history.revision()
            } else {
                0
            },
            scale_factor: f64::from(scale),
        };
        if self.visual.as_ref() != Some(&visual) {
            let size = self.renderer.render_with_options(
                &visual.lines,
                visual.size,
                visual.color,
                visual.layout,
                visual.scale_factor,
                visual.graphs.then_some(&self.history),
                visual.scope_app,
                &mut self.pixels,
            );
            if self.dimensions != size {
                self.buffers.clear();
                self.dimensions = size;
            }
            self.visual = Some(visual);
            self.painted_opacity = None;
        }
        self.present(scale)
    }

    fn create_layer(&self, output: Option<WlOutput>) -> Result<Placement, Error> {
        let surface = self.compositor.create_surface(&self.qh);
        let region = Region::new(&self.compositor)?;
        surface.set_input_region(Some(region.wl_region()));
        let layer = self.layer_shell.create_layer_surface(
            &self.qh,
            surface,
            Layer::Overlay,
            Some("nodestats-hud"),
            output.as_ref(),
        );
        layer.set_anchor(anchor(self.config.position));
        layer.set_keyboard_interactivity(KeyboardInteractivity::None);
        layer.set_exclusive_zone(-1);
        layer.set_margin(16, 16, 16, 16);
        layer.set_size(1, 1);
        layer.commit();
        Ok(Placement {
            layer,
            output,
            configured: false,
            position: self.config.position,
        })
    }

    fn present(&mut self, scale: i32) -> Result<(), Error> {
        let Some(placement) = self.layer.as_mut().filter(|p| p.configured) else {
            return Ok(());
        };
        let layer = &placement.layer;
        let position_changed = placement.position != self.config.position;
        if position_changed {
            layer.set_anchor(anchor(self.config.position));
            placement.position = self.config.position;
        }
        if self.painted_opacity == Some(self.config.opacity) {
            if position_changed {
                layer.commit();
            }
            return Ok(());
        }

        let (width, height) = self.dimensions;
        let scale_u32 = scale as u32;
        // wl_surface buffers must be exactly divisible by their integer scale.
        let buffer_width = width.div_ceil(scale_u32) * scale_u32;
        let buffer_height = height.div_ceil(scale_u32) * scale_u32;
        if self.buffer_dimensions != (buffer_width, buffer_height) {
            self.buffer_dimensions = (buffer_width, buffer_height);
            self.buffers.clear();
        }
        let reusable = self
            .buffers
            .iter()
            .position(|buffer| self.pool.canvas(buffer).is_some());
        let (buffer, bytes) = if let Some(index) = reusable {
            let buffer = &self.buffers[index];
            let Some(bytes) = self.pool.canvas(buffer) else {
                return Ok(());
            };
            (buffer, bytes)
        } else if self.buffers.len() < 2 {
            let (buffer, bytes) = self.pool.create_buffer(
                buffer_width as i32,
                buffer_height as i32,
                buffer_width as i32 * 4,
                wl_shm::Format::Argb8888,
            )?;
            self.buffers.push(buffer);
            (&self.buffers[self.buffers.len() - 1], bytes)
        } else {
            // The compositor wakes the Wayland source when it releases a buffer.
            if position_changed {
                layer.commit();
            }
            return Ok(());
        };
        let alpha = (u32::from(self.config.opacity) * 255 + 50) / 100;
        let stride = buffer_width as usize * 4;
        for (row, pixels) in bytes
            .chunks_exact_mut(stride)
            .zip(self.pixels.chunks_exact(width as usize))
        {
            let (active, padding) = row.split_at_mut(width as usize * 4);
            for (dest, &rgb) in active.as_chunks_mut::<4>().0.iter_mut().zip(pixels) {
                let pixel = if rgb == COLOR_OUTSIDE {
                    0
                } else {
                    premultiply(rgb, alpha)
                };
                dest.copy_from_slice(&pixel.to_ne_bytes());
            }
            padding.fill(0);
        }
        bytes[height as usize * stride..].fill(0);
        layer.set_size(buffer_width / scale_u32, buffer_height / scale_u32);
        let surface = layer.wl_surface();
        surface.set_buffer_scale(scale);
        buffer.attach_to(surface)?;
        surface.damage_buffer(0, 0, buffer_width as i32, buffer_height as i32);
        layer.commit();
        self.painted_opacity = Some(self.config.opacity);
        Ok(())
    }
}

fn output_contains(info: &OutputInfo, x: i32, y: i32) -> bool {
    let (left, top) = info.logical_position.unwrap_or(info.location);
    let Some((width, height)) = info.logical_size else {
        return false;
    };
    (0..i64::from(width)).contains(&(i64::from(x) - i64::from(left)))
        && (0..i64::from(height)).contains(&(i64::from(y) - i64::from(top)))
}

fn premultiply(rgb: u32, alpha: u32) -> u32 {
    let channel = |shift: u32| (((rgb >> shift) & 255) * alpha + 127) / 255;
    (alpha << 24) | (channel(16) << 16) | (channel(8) << 8) | channel(0)
}

fn anchor(position: Position) -> Anchor {
    match position {
        Position::TopLeft => Anchor::TOP | Anchor::LEFT,
        Position::TopRight => Anchor::TOP | Anchor::RIGHT,
        Position::BottomLeft => Anchor::BOTTOM | Anchor::LEFT,
        Position::BottomRight | Position::AboveTaskbar => Anchor::BOTTOM | Anchor::RIGHT,
    }
}

impl CompositorHandler for Hud {
    fn scale_factor_changed(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &WlSurface,
        _: i32,
    ) {
    }
    fn transform_changed(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &WlSurface,
        _: Transform,
    ) {
    }
    fn frame(&mut self, _: &Connection, _: &QueueHandle<Self>, _: &WlSurface, _: u32) {}
    fn surface_enter(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &WlSurface,
        _: &WlOutput,
    ) {
    }
    fn surface_leave(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        _: &WlSurface,
        _: &WlOutput,
    ) {
    }
}

impl OutputHandler for Hud {
    fn output_state(&mut self) -> &mut OutputState {
        &mut self.outputs
    }
    fn new_output(&mut self, _: &Connection, _: &QueueHandle<Self>, _: WlOutput) {}
    fn update_output(&mut self, _: &Connection, _: &QueueHandle<Self>, _: WlOutput) {}
    fn output_destroyed(&mut self, _: &Connection, _: &QueueHandle<Self>, _: WlOutput) {}
}

impl LayerShellHandler for Hud {
    fn closed(&mut self, _: &Connection, _: &QueueHandle<Self>, layer: &LayerSurface) {
        if self.layer.as_ref().is_some_and(|p| p.layer == *layer) {
            self.layer = None;
        }
    }

    fn configure(
        &mut self,
        _: &Connection,
        _: &QueueHandle<Self>,
        layer: &LayerSurface,
        _: LayerSurfaceConfigure,
        _: u32,
    ) {
        if let Some(placement) = self.layer.as_mut().filter(|p| p.layer == *layer) {
            placement.configured = true;
        }
    }
}

impl ShmHandler for Hud {
    fn shm_state(&mut self) -> &mut Shm {
        &mut self.shm
    }
}

impl ProvidesRegistryState for Hud {
    fn registry(&mut self) -> &mut RegistryState {
        &mut self.registry
    }
    registry_handlers![OutputState];
}

delegate_compositor!(Hud);
delegate_output!(Hud);
delegate_layer!(Hud);
delegate_shm!(Hud);
delegate_registry!(Hud);
