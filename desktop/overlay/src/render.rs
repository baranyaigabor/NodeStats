//! Modern HUD card surface, typography (`ab_glyph`), and software alpha blending.

use std::collections::{HashMap, VecDeque};
use std::path::Path;

use ab_glyph::{point, Font, FontVec, Glyph, PxScale, ScaleFont};

pub(crate) const COLOR_CARD_TOP: u32 = 0xFF16_181D;
pub(crate) const COLOR_CARD_BOTTOM: u32 = 0xFF0E_1014;
pub(crate) const COLOR_BORDER_BASE: u32 = 0xFF2F_333D;
pub(crate) const COLOR_BORDER_TOP: u32 = 0xFF43_4856;
pub(crate) const COLOR_DIVIDER_VERT: u32 = 0xFF23_262E;
pub(crate) const COLOR_DIVIDER_HORIZ: u32 = 0xFF2A_2E37;
pub(crate) const COLOR_GRAPH_WELL: u32 = 0xFF1A_1D24;
pub(crate) const COLOR_VALUE: u32 = 0xFFF8_FAFC;
pub(crate) const COLOR_UNIT: u32 = 0xFF8A_8F99;
pub(crate) const COLOR_OUTSIDE: u32 = 0x0000_0000;

pub(crate) const COLOR_METRIC_CPU: u32 = 0xFFFF_8B4A;
pub(crate) const COLOR_METRIC_GPU: u32 = 0xFFC8_9AFF;
pub(crate) const COLOR_METRIC_MEMORY: u32 = 0xFF48_DFFC;
pub(crate) const COLOR_METRIC_TEMP: u32 = 0xFFFF_7082;
pub(crate) const COLOR_METRIC_POWER: u32 = 0xFFFF_CE45;
pub(crate) const COLOR_METRIC_NETWORK: u32 = 0xFF76_A9FF;

pub(crate) const COLOR_STATUS_GOOD: u32 = 0xFF34_D399;
pub(crate) const COLOR_STATUS_TEMPERED: u32 = 0xFFFB_BF24;
pub(crate) const COLOR_STATUS_OVERLOADED: u32 = 0xFFEF_4444;
pub(crate) const COLOR_STATUS_UNKNOWN: u32 = 0xFF6B_7280;

pub(crate) const CORNER_RADIUS_LOGICAL: f32 = 10.0;
pub(crate) const SPARKLINE_SAMPLES: usize = 30;

const DEGREE_GLYPH: [u8; 8] = [0x1C, 0x36, 0x36, 0x1C, 0x00, 0x00, 0x00, 0x00];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum HudSize {
    Compact,
    #[default]
    Standard,
    Large,
}

impl HudSize {
    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "compact" => Some(Self::Compact),
            "standard" => Some(Self::Standard),
            "large" => Some(Self::Large),
            _ => None,
        }
    }

    const fn font_pt(self) -> f32 {
        match self {
            Self::Compact => 12.0,
            Self::Standard => 14.5,
            Self::Large => 18.0,
        }
    }

    const fn spacing_scale(self) -> f32 {
        match self {
            Self::Compact => 0.85,
            Self::Standard => 1.0,
            Self::Large => 1.22,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum HudColor {
    #[default]
    Green,
    White,
    Yellow,
    Cyan,
    Orange,
}

impl HudColor {
    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "green" => Some(Self::Green),
            "white" => Some(Self::White),
            "yellow" => Some(Self::Yellow),
            "cyan" => Some(Self::Cyan),
            "orange" => Some(Self::Orange),
            _ => None,
        }
    }

    pub(crate) const fn rgb(self) -> u32 {
        match self {
            Self::Green => 0xFF34_D399,
            Self::Cyan => 0xFF38_BDF8,
            Self::Orange => 0xFFFF_783D,
            Self::Yellow => 0xFFFB_BF24,
            Self::White => 0xFFE4_E4E7,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub(crate) enum HudLayout {
    #[default]
    Vertical,
    Horizontal,
}

impl HudLayout {
    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "vertical" => Some(Self::Vertical),
            "horizontal" => Some(Self::Horizontal),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MetricStatus {
    Good,
    Tempered,
    Overloaded,
    Unknown,
}

impl MetricStatus {
    pub(crate) fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "good" => Some(Self::Good),
            "tempered" => Some(Self::Tempered),
            "overloaded" => Some(Self::Overloaded),
            "unknown" => Some(Self::Unknown),
            _ => None,
        }
    }

    pub(crate) const fn rgb(self) -> u32 {
        match self {
            Self::Good => COLOR_STATUS_GOOD,
            Self::Tempered => COLOR_STATUS_TEMPERED,
            Self::Overloaded => COLOR_STATUS_OVERLOADED,
            Self::Unknown => COLOR_STATUS_UNKNOWN,
        }
    }

    pub(crate) const fn from_fps(fps: Option<u32>) -> Self {
        match fps {
            None => Self::Unknown,
            Some(v) if v >= 45 => Self::Good,
            Some(v) if v >= 25 => Self::Tempered,
            Some(_) => Self::Overloaded,
        }
    }

    fn threshold(value: f64, tempered_at: f64, overloaded_at: f64) -> Self {
        if value >= overloaded_at {
            Self::Overloaded
        } else if value >= tempered_at {
            Self::Tempered
        } else {
            Self::Good
        }
    }

    pub(crate) fn infer(metric: Option<&str>, label: &str, value: &str, unit: &str) -> Self {
        let trimmed = value.trim();
        if trimmed.is_empty() || trimmed == "--" {
            return Self::Unknown;
        }
        let Ok(num) = trimmed.parse::<f64>() else {
            return Self::Unknown;
        };
        if !num.is_finite() {
            return Self::Unknown;
        }
        match canonical_metric_kind(metric, label) {
            "fps" => {
                if num >= 45.0 {
                    Self::Good
                } else if num >= 25.0 {
                    Self::Tempered
                } else {
                    Self::Overloaded
                }
            }
            "cpu" | "gpu" => Self::threshold(num, 60.0, 85.0),
            "memory" | "temperature" => Self::threshold(num, 70.0, 85.0),
            "power" => Self::threshold(num, 35.0, 70.0),
            "network" => {
                let scale = match unit.trim().to_ascii_uppercase().as_str() {
                    "GB/S" => 1024.0 * 1024.0 * 1024.0,
                    "MB/S" => 1024.0 * 1024.0,
                    "KB/S" => 1024.0,
                    _ => 1.0,
                };
                Self::threshold(num * scale, 25.0 * 1024.0 * 1024.0, 100.0 * 1024.0 * 1024.0)
            }
            _ => Self::Good,
        }
    }
}

fn canonical_metric_kind(metric: Option<&str>, label: &str) -> &'static str {
    if let Some(m) = metric {
        match m.trim().to_ascii_lowercase().as_str() {
            "fps" => return "fps",
            "cpu" => return "cpu",
            "gpu" => return "gpu",
            "memory" => return "memory",
            "memoryused" => return "memoryUsed",
            "temperature" => return "temperature",
            "power" => return "power",
            "network" => return "network",
            _ => {}
        }
    }
    match label.trim().to_ascii_uppercase().as_str() {
        "FPS" => "fps",
        "CPU" => "cpu",
        "GPU" => "gpu",
        "RAM" => "memory",
        "MEM" => "memoryUsed",
        "TEMP" => "temperature",
        "PWR" => "power",
        "DL" | "UL" => "network",
        _ => "other",
    }
}

pub(crate) fn metric_label_color(metric: Option<&str>, label: &str, fallback: HudColor) -> u32 {
    match canonical_metric_kind(metric, label) {
        "fps" | "gpu" => COLOR_METRIC_GPU,
        "cpu" => COLOR_METRIC_CPU,
        "memory" | "memoryUsed" => COLOR_METRIC_MEMORY,
        "temperature" => COLOR_METRIC_TEMP,
        "power" => COLOR_METRIC_POWER,
        "network" => COLOR_METRIC_NETWORK,
        _ => fallback.rgb(),
    }
}

fn reserved_value_sample(metric: Option<&str>, label: &str) -> &'static str {
    match canonical_metric_kind(metric, label) {
        "fps" | "cpu" | "gpu" | "memory" | "temperature" | "power" | "network" => "888",
        "memoryUsed" => "88.8",
        _ => "",
    }
}

fn reserved_unit_sample(metric: Option<&str>, label: &str) -> &'static str {
    match canonical_metric_kind(metric, label) {
        "network" => "MB/s",
        _ => "",
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct MetricLine {
    pub(crate) metric: Option<String>,
    pub(crate) label: String,
    pub(crate) value: String,
    pub(crate) unit: String,
    pub(crate) status: Option<MetricStatus>,
}

fn history_key(metric: Option<&str>, label: &str) -> String {
    if let Some(m) = metric {
        let lower = m.trim().to_ascii_lowercase();
        if lower == "network" {
            return format!("network:{}", label.trim().to_ascii_uppercase());
        }
        if !lower.is_empty() {
            return lower;
        }
    }
    let upper = label.trim().to_ascii_uppercase();
    if upper.starts_with("FPS") {
        "fps".to_string()
    } else {
        upper
    }
}

fn parse_metric_sample(metric: Option<&str>, label: &str, value: &str, unit: &str) -> Option<f32> {
    let trimmed = value.trim();
    if trimmed.is_empty() || trimmed == "--" {
        return None;
    }
    let num = trimmed.parse::<f32>().ok()?;
    if !num.is_finite() {
        return None;
    }
    if canonical_metric_kind(metric, label) == "network" {
        let scale = match unit.trim().to_ascii_uppercase().as_str() {
            "GB/S" => 1024.0 * 1024.0 * 1024.0,
            "MB/S" => 1024.0 * 1024.0,
            "KB/S" => 1024.0,
            _ => 1.0,
        };
        return Some((num * scale).max(0.0));
    }
    Some(num)
}

fn sparkline_range(
    metric: Option<&str>,
    label: &str,
    unit: &str,
    samples: &VecDeque<Option<f32>>,
) -> (f32, f32) {
    let mut min_v = f32::INFINITY;
    let mut max_v = f32::NEG_INFINITY;
    for v in samples.iter().flatten().copied() {
        min_v = min_v.min(v);
        max_v = max_v.max(v);
    }
    if !min_v.is_finite() || !max_v.is_finite() {
        return (0.0, 100.0);
    }
    let kind = canonical_metric_kind(metric, label);
    match kind {
        "cpu" | "gpu" | "memory" if unit.trim() == "%" || unit.trim().is_empty() => (0.0, 100.0),
        "temperature" => (min_v.min(30.0), max_v.max(100.0)),
        "fps" => (0.0, max_v.max(60.0)),
        "power" => (0.0, max_v.max(20.0)),
        "network" => (0.0, max_v.max(1024.0)),
        _ => {
            if unit.trim() == "%" {
                (0.0, 100.0)
            } else if unit.trim().eq_ignore_ascii_case("ms") {
                (0.0, max_v.max(33.3))
            } else {
                (min_v.min(0.0), max_v.max(1.0))
            }
        }
    }
}

#[derive(Debug, Clone, Default)]
pub(crate) struct MetricHistory {
    series: HashMap<String, VecDeque<Option<f32>>>,
    revision: u64,
}

impl MetricHistory {
    pub(crate) fn record(&mut self, lines: &[MetricLine]) {
        if lines.is_empty() {
            return;
        }
        for line in lines {
            let key = history_key(line.metric.as_deref(), &line.label);
            let sample = parse_metric_sample(
                line.metric.as_deref(),
                &line.label,
                &line.value,
                &line.unit,
            );
            let entry = self
                .series
                .entry(key)
                .or_insert_with(|| VecDeque::with_capacity(SPARKLINE_SAMPLES));
            if entry.len() >= SPARKLINE_SAMPLES {
                entry.pop_front();
            }
            entry.push_back(sample);
        }
        self.revision = self.revision.wrapping_add(1);
    }

    pub(crate) fn clear(&mut self) {
        self.series.clear();
        self.revision = self.revision.wrapping_add(1);
    }

    pub(crate) fn revision(&self) -> u64 {
        self.revision
    }

    pub(crate) fn samples(&self, metric: Option<&str>, label: &str) -> Option<&VecDeque<Option<f32>>> {
        let key = history_key(metric, label);
        self.series.get(&key)
    }
}

#[derive(Debug, Clone, Copy)]
struct MetricItem<'a> {
    metric: Option<&'a str>,
    label: &'a str,
    value: &'a str,
    unit: &'a str,
    status: Option<MetricStatus>,
}

const PLACEHOLDER_ITEM: [MetricItem<'static>; 1] = [MetricItem {
    metric: None,
    label: "NODESTATS",
    value: "--",
    unit: "",
    status: Some(MetricStatus::Unknown),
}];

#[derive(Debug, Clone)]
struct CachedGlyph {
    width: u32,
    height: u32,
    x_off: i32,
    y_off: i32,
    advance: f32,
    coverage: Vec<u8>,
}

fn candidate_font_paths() -> Vec<std::path::PathBuf> {
    let mut paths = Vec::new();
    if cfg!(target_os = "macos") {
        paths.extend(
            [
                "/System/Library/Fonts/SFNSMono.ttf",
                "/System/Library/Fonts/Menlo.ttc",
                "/System/Library/Fonts/SFNS.ttf",
            ]
            .into_iter()
            .map(std::path::PathBuf::from),
        );
    } else if cfg!(windows) {
        let mut roots = vec![std::path::PathBuf::from(r"C:\Windows")];
        if let Some(windir) = std::env::var_os("WINDIR") {
            let p = std::path::PathBuf::from(windir);
            if p != Path::new(r"C:\Windows") {
                roots.push(p);
            }
        }
        for root in roots {
            let fonts = root.join("Fonts");
            paths.push(fonts.join("CascadiaMono.ttf"));
            paths.push(fonts.join("consola.ttf"));
            paths.push(fonts.join("segoeui.ttf"));
        }
    } else {
        paths.extend(
            [
                "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
                "/usr/share/fonts/TTF/DejaVuSansMono.ttf",
                "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
                "/usr/share/fonts/truetype/ubuntu/UbuntuMono-R.ttf",
                "/usr/share/fonts/noto/NotoSansMono-Regular.ttf",
                "/usr/share/fonts/opentype/cantarell/Cantarell-Regular.otf",
            ]
            .into_iter()
            .map(std::path::PathBuf::from),
        );
    }
    paths
}

fn load_system_font() -> Option<FontVec> {
    for path in candidate_font_paths() {
        let Ok(bytes) = std::fs::read(&path) else {
            continue;
        };
        if let Ok(font) = FontVec::try_from_vec_and_index(bytes, 0) {
            return Some(font);
        }
    }
    None
}

fn fallback_bitmap_for(ch: char) -> [u8; 8] {
    let code = ch as u32;
    if (0x20..=0x7E).contains(&code) {
        font8x8::legacy::BASIC_LEGACY[code as usize]
    } else if ch == '\u{00B0}' {
        DEGREE_GLYPH
    } else {
        font8x8::legacy::BASIC_LEGACY[b'?' as usize]
    }
}

fn sample_bitmap_bilinear(bitmap: &[u8; 8], u: f32, v: f32) -> f32 {
    if !(0.0..=8.0).contains(&u) || !(0.0..=8.0).contains(&v) {
        return 0.0;
    }
    let fx = u - 0.5;
    let fy = v - 0.5;
    let x0 = fx.floor() as i32;
    let y0 = fy.floor() as i32;
    let tx = fx - x0 as f32;
    let ty = fy - y0 as f32;

    let tap = |ix: i32, iy: i32| -> f32 {
        if !(0..8).contains(&ix) || !(0..8).contains(&iy) {
            return 0.0;
        }
        if ((bitmap[iy as usize] >> (ix as u32)) & 1) != 0 {
            1.0
        } else {
            0.0
        }
    };

    let c00 = tap(x0, y0);
    let c10 = tap(x0 + 1, y0);
    let c01 = tap(x0, y0 + 1);
    let c11 = tap(x0 + 1, y0 + 1);
    let top = c00 + (c10 - c00) * tx;
    let bot = c01 + (c11 - c01) * tx;
    let val = top + (bot - top) * ty;
    // Slight contrast curve so upscaled fallback strokes look clean, not muddy.
    ((val - 0.18) / 0.64).clamp(0.0, 1.0)
}

fn rasterize_fallback_glyph(ch: char, px: f32) -> CachedGlyph {
    let bitmap = fallback_bitmap_for(ch);
    let cell_w = (px * 0.58).round().max(5.0);
    let cell_h = (px * 0.72).round().max(7.0);
    let advance = (px * 0.64).max(6.0);
    if bitmap == [0u8; 8] {
        return CachedGlyph {
            width: 0,
            height: 0,
            x_off: 0,
            y_off: 0,
            advance,
            coverage: Vec::new(),
        };
    }

    let w = cell_w as u32;
    let h = cell_h as u32;
    let mut coverage = vec![0u8; (w * h) as usize];
    for py in 0..h {
        for px_i in 0..w {
            // 2x2 supersampled bilinear filter over the 8x8 source grid.
            let mut acc = 0.0f32;
            for sy in [0.25f32, 0.75f32] {
                for sx in [0.25f32, 0.75f32] {
                    let u = ((px_i as f32 + sx) / w as f32) * 8.0;
                    let v = ((py as f32 + sy) / h as f32) * 8.0;
                    acc += sample_bitmap_bilinear(&bitmap, u, v);
                }
            }
            let alpha = ((acc * 0.25) * 255.0).round().clamp(0.0, 255.0) as u8;
            coverage[(py * w + px_i) as usize] = alpha;
        }
    }

    CachedGlyph {
        width: w,
        height: h,
        x_off: 0,
        y_off: -(h as i32),
        advance,
        coverage,
    }
}

fn rasterize_glyph(font: Option<&FontVec>, ch: char, px: f32) -> CachedGlyph {
    if let Some(font) = font {
        let gid = font.glyph_id(ch);
        if gid.0 != 0 || ch == ' ' {
            let scaled = font.as_scaled(PxScale::from(px));
            let advance = scaled.h_advance(gid);
            let glyph = Glyph {
                id: gid,
                scale: PxScale::from(px),
                position: point(0.0, 0.0),
            };
            if let Some(outlined) = font.outline_glyph(glyph) {
                let bounds = outlined.px_bounds();
                let w = bounds.width().max(0.0).ceil() as u32;
                let h = bounds.height().max(0.0).ceil() as u32;
                let mut coverage = vec![0u8; (w * h) as usize];
                if w > 0 && h > 0 {
                    outlined.draw(|gx, gy, c| {
                        if gx < w && gy < h {
                            let idx = (gy * w + gx) as usize;
                            let val = (c * 255.0).round().clamp(0.0, 255.0) as u8;
                            coverage[idx] = coverage[idx].max(val);
                        }
                    });
                }
                return CachedGlyph {
                    width: w,
                    height: h,
                    x_off: bounds.min.x.floor() as i32,
                    y_off: bounds.min.y.floor() as i32,
                    advance,
                    coverage,
                };
            }
            return CachedGlyph {
                width: 0,
                height: 0,
                x_off: 0,
                y_off: 0,
                advance,
                coverage: Vec::new(),
            };
        }
    }
    rasterize_fallback_glyph(ch, px)
}

#[inline]
pub(crate) fn blend_rgb(bg: u32, fg: u32, alpha: f32) -> u32 {
    if alpha <= 0.0 {
        return bg;
    }
    if alpha >= 1.0 {
        return fg;
    }
    let t = (alpha * 255.0 + 0.5) as u32;
    if t == 0 {
        return bg;
    }
    if t >= 255 {
        return fg;
    }
    let inv = 255 - t;
    let br = (bg >> 16) & 0xFF;
    let bg_g = (bg >> 8) & 0xFF;
    let bb = bg & 0xFF;

    let fr = (fg >> 16) & 0xFF;
    let fg_g = (fg >> 8) & 0xFF;
    let fb = fg & 0xFF;

    let r = (br * inv + fr * t + 127) / 255;
    let g = (bg_g * inv + fg_g * t + 127) / 255;
    let b = (bb * inv + fb * t + 127) / 255;
    0xFF00_0000 | (r << 16) | (g << 8) | b
}

#[inline]
fn smoothstep(edge0: f32, edge1: f32, x: f32) -> f32 {
    let t = ((x - edge0) / (edge1 - edge0)).clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

#[inline]
fn sd_rounded_box(px: f32, py: f32, w: f32, h: f32, r: f32) -> f32 {
    let hx = (w * 0.5 - r).max(0.0);
    let hy = (h * 0.5 - r).max(0.0);
    let dx = (px - w * 0.5).abs() - hx;
    let dy = (py - h * 0.5).abs() - hy;
    let ox = dx.max(0.0);
    let oy = dy.max(0.0);
    (ox * ox + oy * oy).sqrt() + dx.max(dy).min(0.0) - r
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct BgCacheKey {
    width: u32,
    height: u32,
    scale_bits: u32,
    layout_key: u8,
}

pub(crate) struct HudRenderer {
    font: Option<FontVec>,
    cache: HashMap<(char, u32), CachedGlyph>,
    ascii_advances: HashMap<u32, [f32; 128]>,
    bg_cache_key: Option<BgCacheKey>,
    bg_cache_buf: Vec<u32>,
    sparkline_points: Vec<Option<(f32, f32)>>,
}

impl Default for HudRenderer {
    fn default() -> Self {
        Self::new()
    }
}

impl HudRenderer {
    pub(crate) fn new() -> Self {
        Self {
            font: load_system_font(),
            cache: HashMap::with_capacity(128),
            ascii_advances: HashMap::with_capacity(4),
            bg_cache_key: None,
            bg_cache_buf: Vec::new(),
            sparkline_points: Vec::with_capacity(SPARKLINE_SAMPLES),
        }
    }

    #[cfg(test)]
    pub(crate) fn with_fallback_only() -> Self {
        Self {
            font: None,
            cache: HashMap::with_capacity(128),
            ascii_advances: HashMap::with_capacity(4),
            bg_cache_key: None,
            bg_cache_buf: Vec::new(),
            sparkline_points: Vec::with_capacity(SPARKLINE_SAMPLES),
        }
    }

    fn key_px(px: f32) -> u32 {
        (px * 10.0).round().max(10.0) as u32
    }

    fn ensure_ascii_table(&mut self, px: f32) -> u32 {
        let key_px = Self::key_px(px);
        if !self.ascii_advances.contains_key(&key_px) {
            if self.ascii_advances.len() > 16 {
                self.ascii_advances.clear();
            }
            let mut table = [0.0f32; 128];
            for (code, slot) in table.iter_mut().enumerate() {
                let ch = code as u8 as char;
                if code >= 0x20 && code <= 0x7E {
                    let g = self.glyph_ref(ch, px);
                    *slot = g.advance;
                }
            }
            self.ascii_advances.insert(key_px, table);
        }
        key_px
    }

    fn glyph_ref(&mut self, ch: char, px: f32) -> &CachedGlyph {
        let key_px = Self::key_px(px);
        let key = (ch, key_px);
        if self.cache.len() > 512 && !self.cache.contains_key(&key) {
            self.cache.clear();
        }
        let font = self.font.as_ref();
        self.cache
            .entry(key)
            .or_insert_with(|| rasterize_glyph(font, ch, px))
    }

    fn digit_advance(&mut self, px: f32) -> f32 {
        let key_px = self.ensure_ascii_table(px);
        self.ascii_advances
            .get(&key_px)
            .map_or(1.0, |t| t[b'0' as usize].max(1.0))
    }

    fn measure_text(&mut self, text: &str, px: f32, tracking: f32, tabular: bool) -> f32 {
        let key_px = self.ensure_ascii_table(px);
        let mut width = 0.0f32;
        let digit_adv = if tabular {
            self.ascii_advances
                .get(&key_px)
                .map_or(1.0, |t| t[b'0' as usize].max(1.0))
        } else {
            0.0
        };
        for (count, ch) in text.chars().enumerate() {
            if count > 0 {
                width += tracking;
            }
            let adv = if tabular && ch.is_ascii_digit() {
                digit_adv
            } else if ch.is_ascii() && (ch as u32) < 128 {
                self.ascii_advances
                    .get(&key_px)
                    .map_or(0.0, |t| t[ch as usize])
            } else {
                self.glyph_ref(ch, px).advance
            };
            width += adv;
        }
        width
    }

    fn draw_text(
        &mut self,
        canvas: &mut Canvas<'_>,
        x0: f32,
        baseline_y: f32,
        text: &str,
        style: TextStyle,
    ) -> f32 {
        let digit_adv = if style.tabular {
            self.digit_advance(style.px)
        } else {
            0.0
        };
        let mut pen_x = x0;
        let base_y_i = baseline_y.round() as i32;

        for (count, ch) in text.chars().enumerate() {
            if count > 0 {
                pen_x += style.tracking;
            }
            let g = self.glyph_ref(ch, style.px);
            let (adv, x_shift) = if style.tabular && ch.is_ascii_digit() {
                (digit_adv, ((digit_adv - g.advance) * 0.5).max(0.0))
            } else {
                (g.advance, 0.0)
            };

            let gx0 = (pen_x + x_shift).round() as i32 + g.x_off;
            let gy0 = base_y_i + g.y_off;

            for row in 0..g.height {
                let py = gy0 + row as i32;
                if py < 0 || py >= canvas.height as i32 {
                    continue;
                }
                let py_u = py as u32;
                for col in 0..g.width {
                    let px_i = gx0 + col as i32;
                    if px_i < 0 || px_i >= canvas.width as i32 {
                        continue;
                    }
                    let cov = g.coverage[(row * g.width + col) as usize];
                    if cov == 0 {
                        continue;
                    }
                    let idx = (py_u * canvas.width + px_i as u32) as usize;
                    canvas.buf[idx] = blend_rgb(canvas.buf[idx], style.color, (cov as f32) / 255.0);
                }
            }

            pen_x += adv;
        }
        pen_x - x0
    }

    #[cfg(test)]
    pub(crate) fn render(
        &mut self,
        lines: &[MetricLine],
        size: HudSize,
        color: HudColor,
        layout: HudLayout,
        scale_factor: f64,
        buf: &mut Vec<u32>,
    ) -> (u32, u32) {
        self.render_with_graphs(lines, size, color, layout, scale_factor, None, buf)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn render_with_graphs(
        &mut self,
        lines: &[MetricLine],
        size: HudSize,
        color: HudColor,
        layout: HudLayout,
        scale_factor: f64,
        history: Option<&MetricHistory>,
        buf: &mut Vec<u32>,
    ) -> (u32, u32) {
        self.render_with_options(lines, size, color, layout, scale_factor, history, false, buf)
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) fn render_with_options(
        &mut self,
        lines: &[MetricLine],
        size: HudSize,
        color: HudColor,
        layout: HudLayout,
        scale_factor: f64,
        history: Option<&MetricHistory>,
        scope_app: bool,
        buf: &mut Vec<u32>,
    ) -> (u32, u32) {
        let dpi = if scale_factor.is_finite() && scale_factor > 0.0 {
            scale_factor as f32
        } else {
            1.0
        };
        let owned_refs: Vec<MetricItem<'_>>;
        let items: &[MetricItem<'_>] = if lines.is_empty() {
            &PLACEHOLDER_ITEM
        } else {
            owned_refs = lines
                .iter()
                .map(|l| MetricItem {
                    metric: l.metric.as_deref(),
                    label: l.label.as_str(),
                    value: l.value.as_str(),
                    unit: l.unit.as_str(),
                    status: l.status,
                })
                .collect();
            &owned_refs
        };

        let px = size.font_pt() * dpi;
        let unit_px = (px * 0.85).max(8.5 * dpi);
        let sf = size.spacing_scale();

        let (cap_top, cap_bottom) = {
            let cap_sample = self.glyph_ref('0', px);
            (
                (-cap_sample.y_off as f32).max(px * 0.68),
                (cap_sample.height as f32 + cap_sample.y_off as f32).max(0.0),
            )
        };
        let cap_h = (cap_top + cap_bottom).max(px * 0.68);

        let pad_x = (13.0 * sf * dpi).round().max(8.0);
        let pad_y = (10.0 * sf * dpi).round().max(6.0);
        let dot_r = (2.5 * sf * dpi).max(2.0);
        let dot_d = dot_r * 2.0;
        let dot_gap = (6.0 * sf * dpi).round().max(4.0);
        let label_tracking = (px * 0.07).max(0.75);
        let col_gap = (8.0 * sf * dpi).round().max(6.0);
        let unit_gap = (3.0 * sf * dpi).round().max(2.0);
        let row_gap = (6.5 * sf * dpi).round().max(4.0);
        let fps_divider_extra = (8.0 * sf * dpi).round().max(6.0);
        let horiz_inner_gap = (4.0 * sf * dpi).round().max(3.0);
        let horiz_sep_pad = (9.0 * sf * dpi).round().max(6.0);
        let divider_thick = dpi.round().max(1.0) as u32;
        let show_graphs = history.is_some();
        let (graph_w, graph_gap, graph_h) = match layout {
            HudLayout::Vertical => (
                (44.0 * sf * dpi).round().max(28.0),
                (10.0 * sf * dpi).round().max(6.0),
                (cap_h * 1.15).round().max(8.0),
            ),
            HudLayout::Horizontal => (
                (32.0 * sf * dpi).round().max(22.0),
                (6.0 * sf * dpi).round().max(4.0),
                (cap_h * 1.1).round().max(8.0),
            ),
        };

        let has_fps_divider = layout == HudLayout::Vertical
            && items.len() >= 2
            && items[0].label.eq_ignore_ascii_case("FPS");
        let badge_px = (px * 0.62).max(7.0 * dpi);
        let badge_tracking = (badge_px * 0.1).max(0.5);
        let badge_pad_x = (4.5 * sf * dpi).round().max(3.0);
        let badge_pad_y = (1.5 * sf * dpi).round().max(1.0);
        let badge_text_w = if scope_app {
            self.measure_text("APP", badge_px, badge_tracking, false)
        } else {
            0.0
        };
        let badge_w = if scope_app {
            badge_text_w + badge_pad_x * 2.0
        } else {
            0.0
        };
        let badge_h = if scope_app {
            badge_px + badge_pad_y * 2.0
        } else {
            0.0
        };
        let badge_gap = if scope_app {
            (5.0 * sf * dpi).round().max(3.0)
        } else {
            0.0
        };

        let (width, height, label_col_w, value_col_w, unit_col_w) = match layout {
            HudLayout::Vertical => {
                let mut max_lw = 0.0f32;
                let mut max_vw = 0.0f32;
                let mut max_uw = 0.0f32;
                for item in items {
                    let lw = if item.label.is_empty() {
                        0.0
                    } else {
                        dot_d + dot_gap + self.measure_text(item.label, px, label_tracking, false)
                    };
                    let reserved_vw = self.measure_text(
                        reserved_value_sample(item.metric, item.label),
                        px,
                        0.0,
                        true,
                    );
                    let vw = self
                        .measure_text(item.value, px, 0.0, true)
                        .max(reserved_vw);
                    let reserved_uw = self.measure_text(
                        reserved_unit_sample(item.metric, item.label),
                        unit_px,
                        0.0,
                        true,
                    );
                    let uw = self
                        .measure_text(item.unit, unit_px, 0.0, true)
                        .max(reserved_uw);
                    max_lw = max_lw.max(lw);
                    max_vw = max_vw.max(vw);
                    max_uw = max_uw.max(uw);
                }
                let mut content_w = max_lw + col_gap + max_vw;
                if max_uw > 0.0 {
                    content_w += unit_gap + max_uw;
                }
                if show_graphs {
                    content_w += graph_gap + graph_w;
                }
                if scope_app {
                    content_w = content_w.max(badge_w);
                }
                let rows = items.len().max(1) as f32;
                let mut content_h = rows * cap_h + (rows - 1.0).max(0.0) * row_gap;
                if has_fps_divider {
                    content_h += fps_divider_extra;
                }
                if scope_app {
                    content_h += badge_h + badge_gap;
                }
                (
                    (content_w + pad_x * 2.0).ceil().max(1.0) as u32,
                    (content_h + pad_y * 2.0).ceil().max(1.0) as u32,
                    max_lw,
                    max_vw,
                    max_uw,
                )
            }
            HudLayout::Horizontal => {
                let mut content_w = 0.0f32;
                for (idx, item) in items.iter().enumerate() {
                    if idx > 0 {
                        content_w += horiz_sep_pad * 2.0 + divider_thick as f32;
                    }
                    let reserved_vw = self.measure_text(
                        reserved_value_sample(item.metric, item.label),
                        px,
                        0.0,
                        true,
                    );
                    let slot_vw = self
                        .measure_text(item.value, px, 0.0, true)
                        .max(reserved_vw);
                    if !item.label.is_empty() {
                        let lw = dot_d
                            + dot_gap
                            + self.measure_text(item.label, px, label_tracking, false);
                        content_w += lw;
                        if slot_vw > 0.0 {
                            content_w += horiz_inner_gap;
                        }
                    }
                    content_w += slot_vw;
                    let unit_sample = reserved_unit_sample(item.metric, item.label);
                    let slot_uw = if !item.unit.is_empty() || !unit_sample.is_empty() {
                        self.measure_text(item.unit, unit_px, 0.0, true)
                            .max(self.measure_text(unit_sample, unit_px, 0.0, true))
                    } else {
                        0.0
                    };
                    if slot_uw > 0.0 {
                        content_w += unit_gap + slot_uw;
                    }
                    if show_graphs {
                        content_w += graph_gap + graph_w;
                    }
                }
                if scope_app {
                    content_w += horiz_sep_pad + badge_w;
                }
                (
                    (content_w + pad_x * 2.0).ceil().max(1.0) as u32,
                    (cap_h + pad_y * 2.0).ceil().max(1.0) as u32,
                    0.0,
                    0.0,
                    0.0,
                )
            }
        };

        let total = (width as usize) * (height as usize);
        buf.clear();
        if total > 0 && buf.capacity() > total.saturating_mul(2) {
            buf.shrink_to(total);
        }
        buf.resize(total, COLOR_OUTSIDE);

        // Card background vertical gradient + SDF rounded rectangle + 1.2px inner hairline border.
        let layout_key = match layout {
            HudLayout::Vertical => 0,
            HudLayout::Horizontal => 1,
        };
        let bg_key = BgCacheKey {
            width,
            height,
            scale_bits: dpi.to_bits(),
            layout_key,
        };
        if self.bg_cache_key != Some(bg_key) || self.bg_cache_buf.len() != total {
            self.bg_cache_buf.clear();
            self.bg_cache_buf.resize(total, COLOR_OUTSIDE);
            let wf = width as f32;
            let hf = height as f32;
            let radius = (CORNER_RADIUS_LOGICAL * dpi).round().min(wf.min(hf) * 0.45);
            let border_w = (1.2 * dpi).max(1.0);
            let denom_y = height.saturating_sub(1).max(1) as f32;

            for y in 0..height {
                let grad_t = (y as f32) / denom_y;
                let bg_row = blend_rgb(COLOR_CARD_TOP, COLOR_CARD_BOTTOM, grad_t);
                let top_rim = (1.0 - (y as f32 / (hf * 0.35))).clamp(0.0, 1.0);
                let border_row = blend_rgb(COLOR_BORDER_BASE, COLOR_BORDER_TOP, top_rim);
                let row_off = (y * width) as usize;
                let py = y as f32 + 0.5;
                for x in 0..width {
                    let d = sd_rounded_box(x as f32 + 0.5, py, wf, hf, radius);
                    if d >= 0.5 {
                        continue;
                    }
                    let border_cov = smoothstep(-border_w - 0.5, -border_w + 0.5, d);
                    let surface = blend_rgb(bg_row, border_row, border_cov);
                    let outer_cov = (0.5 - d).clamp(0.0, 1.0);
                    self.bg_cache_buf[row_off + x as usize] = if outer_cov >= 0.999 {
                        surface
                    } else {
                        blend_rgb(COLOR_OUTSIDE, surface, outer_cov)
                    };
                }
            }
            self.bg_cache_key = Some(bg_key);
        }
        buf.copy_from_slice(&self.bg_cache_buf);

        let mut canvas = Canvas { buf, width, height };

        match layout {
            HudLayout::Vertical => {
                let value_col_x = pad_x + label_col_w + col_gap;
                let unit_col_x = value_col_x + value_col_w + unit_gap;
                let graph_col_x = if unit_col_w > 0.0 {
                    unit_col_x + unit_col_w + graph_gap
                } else {
                    value_col_x + value_col_w + graph_gap
                };
                let mut row_top = pad_y;
                if scope_app {
                    let bx = (width as f32 - pad_x - badge_w).max(pad_x).round() as u32;
                    let by = row_top.round() as u32;
                    let bw = badge_w.round().max(1.0) as u32;
                    let bh = badge_h.round().max(1.0) as u32;
                    canvas.blend_rect(bx, by, bw, bh, COLOR_GRAPH_WELL, 0.9);
                    let text_base_y = row_top + badge_pad_y + badge_px * 0.78;
                    self.draw_text(
                        &mut canvas,
                        bx as f32 + badge_pad_x,
                        text_base_y,
                        "APP",
                        TextStyle {
                            px: badge_px,
                            tracking: badge_tracking,
                            tabular: false,
                            color: COLOR_METRIC_MEMORY,
                        },
                    );
                    row_top += badge_h + badge_gap;
                }

                for (idx, item) in items.iter().enumerate() {
                    if idx == 1 && has_fps_divider {
                        let div_y = (row_top + (fps_divider_extra - row_gap) * 0.5).round() as u32;
                        let div_x0 = pad_x.round() as u32;
                        let div_x1 = width.saturating_sub(pad_x.round() as u32);
                        canvas.fill_rect(
                            div_x0,
                            div_y,
                            div_x1.saturating_sub(div_x0),
                            divider_thick,
                            COLOR_DIVIDER_VERT,
                        );
                        row_top += fps_divider_extra;
                    }

                    let baseline_y = row_top + cap_top;
                    let center_y = row_top + cap_h * 0.5;

                    if !item.label.is_empty() {
                        let status = item.status.unwrap_or_else(|| {
                            MetricStatus::infer(item.metric, item.label, item.value, item.unit)
                        });
                        let dot_col = status.rgb();
                        let label_col = metric_label_color(item.metric, item.label, color);
                        canvas.draw_aa_circle(pad_x + dot_r, center_y, dot_r, dot_col);
                        self.draw_text(
                            &mut canvas,
                            pad_x + dot_d + dot_gap,
                            baseline_y,
                            item.label,
                            TextStyle {
                                px,
                                tracking: label_tracking,
                                tabular: false,
                                color: label_col,
                            },
                        );
                    }

                    let val_w = self.measure_text(item.value, px, 0.0, true);
                    let val_x = value_col_x + (value_col_w - val_w).max(0.0);
                    self.draw_text(
                        &mut canvas,
                        val_x,
                        baseline_y,
                        item.value,
                        TextStyle {
                            px,
                            tracking: 0.0,
                            tabular: true,
                            color: COLOR_VALUE,
                        },
                    );

                    if !item.unit.is_empty() && unit_col_w > 0.0 {
                        self.draw_text(
                            &mut canvas,
                            unit_col_x,
                            baseline_y,
                            item.unit,
                            TextStyle {
                                px: unit_px,
                                tracking: 0.0,
                                tabular: true,
                                color: COLOR_UNIT,
                            },
                        );
                    }

                    if let Some(hist) = history {
                        let accent = metric_label_color(item.metric, item.label, color);
                        canvas.draw_sparkline(
                            graph_col_x,
                            center_y - graph_h * 0.5,
                            graph_w,
                            graph_h,
                            dpi,
                            item.metric,
                            item.label,
                            item.unit,
                            hist.samples(item.metric, item.label),
                            accent,
                            &mut self.sparkline_points,
                        );
                    }

                    row_top += cap_h + row_gap;
                }
            }
            HudLayout::Horizontal => {
                let mut x = pad_x;
                let baseline_y = pad_y + cap_top;
                let center_y = pad_y + cap_h * 0.5;
                let div_h = (cap_h * 0.88).round().max(4.0) as u32;
                let div_y = (center_y - (div_h as f32) * 0.5).round().max(0.0) as u32;

                for (idx, item) in items.iter().enumerate() {
                    if idx > 0 {
                        x += horiz_sep_pad;
                        canvas.fill_rect(
                            x.round() as u32,
                            div_y,
                            divider_thick,
                            div_h,
                            COLOR_DIVIDER_HORIZ,
                        );
                        x += divider_thick as f32 + horiz_sep_pad;
                    }

                    let reserved_vw = self.measure_text(
                        reserved_value_sample(item.metric, item.label),
                        px,
                        0.0,
                        true,
                    );
                    let actual_vw = self.measure_text(item.value, px, 0.0, true);
                    let slot_vw = actual_vw.max(reserved_vw);

                    if !item.label.is_empty() {
                        let status = item.status.unwrap_or_else(|| {
                            MetricStatus::infer(item.metric, item.label, item.value, item.unit)
                        });
                        let dot_col = status.rgb();
                        let label_col = metric_label_color(item.metric, item.label, color);
                        canvas.draw_aa_circle(x + dot_r, center_y, dot_r, dot_col);
                        x += dot_d + dot_gap;
                        let lw = self.draw_text(
                            &mut canvas,
                            x,
                            baseline_y,
                            item.label,
                            TextStyle {
                                px,
                                tracking: label_tracking,
                                tabular: false,
                                color: label_col,
                            },
                        );
                        x += lw;
                        if slot_vw > 0.0 {
                            x += horiz_inner_gap;
                        }
                    }

                    let val_x = x + (slot_vw - actual_vw).max(0.0);
                    self.draw_text(
                        &mut canvas,
                        val_x,
                        baseline_y,
                        item.value,
                        TextStyle {
                            px,
                            tracking: 0.0,
                            tabular: true,
                            color: COLOR_VALUE,
                        },
                    );
                    x += slot_vw;

                    let unit_sample = reserved_unit_sample(item.metric, item.label);
                    let slot_uw = if !item.unit.is_empty() || !unit_sample.is_empty() {
                        self.measure_text(item.unit, unit_px, 0.0, true)
                            .max(self.measure_text(unit_sample, unit_px, 0.0, true))
                    } else {
                        0.0
                    };
                    if slot_uw > 0.0 {
                        x += unit_gap;
                        if !item.unit.is_empty() {
                            self.draw_text(
                                &mut canvas,
                                x,
                                baseline_y,
                                item.unit,
                                TextStyle {
                                    px: unit_px,
                                    tracking: 0.0,
                                    tabular: true,
                                    color: COLOR_UNIT,
                                },
                            );
                        }
                        x += slot_uw;
                    }

                    if let Some(hist) = history {
                        x += graph_gap;
                        let accent = metric_label_color(item.metric, item.label, color);
                        canvas.draw_sparkline(
                            x,
                            center_y - graph_h * 0.5,
                            graph_w,
                            graph_h,
                            dpi,
                            item.metric,
                            item.label,
                            item.unit,
                            hist.samples(item.metric, item.label),
                            accent,
                            &mut self.sparkline_points,
                        );
                        x += graph_w;
                    }
                }

                if scope_app {
                    x += horiz_sep_pad;
                    let bx = x.round() as u32;
                    let by = (center_y - badge_h * 0.5).round().max(0.0) as u32;
                    let bw = badge_w.round().max(1.0) as u32;
                    let bh = badge_h.round().max(1.0) as u32;
                    canvas.blend_rect(bx, by, bw, bh, COLOR_GRAPH_WELL, 0.9);
                    let text_base_y = (center_y - badge_h * 0.5) + badge_pad_y + badge_px * 0.78;
                    self.draw_text(
                        &mut canvas,
                        bx as f32 + badge_pad_x,
                        text_base_y,
                        "APP",
                        TextStyle {
                            px: badge_px,
                            tracking: badge_tracking,
                            tabular: false,
                            color: COLOR_METRIC_MEMORY,
                        },
                    );
                }
            }
        }

        (width, height)
    }
}

#[derive(Clone, Copy)]
struct TextStyle {
    px: f32,
    tracking: f32,
    tabular: bool,
    color: u32,
}

struct Canvas<'a> {
    buf: &'a mut [u32],
    width: u32,
    height: u32,
}

impl Canvas<'_> {
    fn fill_rect(&mut self, x: u32, y: u32, w: u32, h: u32, color: u32) {
        let x_end = x.saturating_add(w).min(self.width);
        let y_end = y.saturating_add(h).min(self.height);
        if x >= x_end || y >= y_end {
            return;
        }
        for py in y..y_end {
            let row_start = (py * self.width + x) as usize;
            let row_end = (py * self.width + x_end) as usize;
            self.buf[row_start..row_end].fill(color);
        }
    }

    fn blend_rect(&mut self, x: u32, y: u32, w: u32, h: u32, color: u32, alpha: f32) {
        let x_end = x.saturating_add(w).min(self.width);
        let y_end = y.saturating_add(h).min(self.height);
        if x >= x_end || y >= y_end || alpha <= 0.0 {
            return;
        }
        for py in y..y_end {
            let row = (py * self.width) as usize;
            for px in x..x_end {
                let idx = row + px as usize;
                self.buf[idx] = blend_rgb(self.buf[idx], color, alpha);
            }
        }
    }

    fn draw_aa_segment(&mut self, x0: f32, y0: f32, x1: f32, y1: f32, radius: f32, color: u32) {
        let x_min = (x0.min(x1) - radius - 1.0).floor().max(0.0) as u32;
        let x_max = (x0.max(x1) + radius + 1.0).ceil().min(self.width as f32) as u32;
        let y_min = (y0.min(y1) - radius - 1.0).floor().max(0.0) as u32;
        let y_max = (y0.max(y1) + radius + 1.0).ceil().min(self.height as f32) as u32;
        let dx = x1 - x0;
        let dy = y1 - y0;
        let len_sq = dx * dx + dy * dy;
        for py in y_min..y_max {
            let fy = py as f32 + 0.5;
            for px in x_min..x_max {
                let fx = px as f32 + 0.5;
                let t = if len_sq > 1e-6 {
                    (((fx - x0) * dx + (fy - y0) * dy) / len_sq).clamp(0.0, 1.0)
                } else {
                    0.0
                };
                let cx = x0 + dx * t;
                let cy = y0 + dy * t;
                let dist = ((fx - cx).powi(2) + (fy - cy).powi(2)).sqrt() - radius;
                let cov = (0.5 - dist).clamp(0.0, 1.0);
                if cov > 0.0 {
                    let idx = (py * self.width + px) as usize;
                    self.buf[idx] = blend_rgb(self.buf[idx], color, cov);
                }
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn draw_sparkline(
        &mut self,
        x: f32,
        y: f32,
        w: f32,
        h: f32,
        dpi: f32,
        metric: Option<&str>,
        label: &str,
        unit: &str,
        samples: Option<&VecDeque<Option<f32>>>,
        accent: u32,
        points: &mut Vec<Option<(f32, f32)>>,
    ) {
        let rx = x.round().max(0.0) as u32;
        let ry = y.round().max(0.0) as u32;
        let rw = w.round().max(1.0) as u32;
        let rh = h.round().max(1.0) as u32;

        // Subtle recessed track and bottom baseline so empty or low series remain legible.
        self.blend_rect(rx, ry, rw, rh, COLOR_GRAPH_WELL, 0.55);
        let base_thick = dpi.round().max(1.0) as u32;
        self.fill_rect(
            rx,
            ry.saturating_add(rh).saturating_sub(base_thick),
            rw,
            base_thick,
            COLOR_DIVIDER_VERT,
        );

        let Some(samples) = samples else {
            return;
        };
        if !samples.iter().any(Option::is_some) {
            return;
        }

        let (lo, hi) = sparkline_range(metric, label, unit, samples);
        let span = (hi - lo).max(1e-3);

        let pad_x = (1.5 * dpi).max(1.0);
        let pad_y = (1.5 * dpi).max(1.0);
        let inner_x = x + pad_x;
        let inner_y = y + pad_y;
        let inner_w = (w - pad_x * 2.0).max(1.0);
        let inner_h = (h - pad_y * 2.0 - base_thick as f32).max(1.0);
        let bottom_y = (y + h - base_thick as f32).floor().min(self.height as f32) as i32;

        let n = samples.len();
        let slots = SPARKLINE_SAMPLES.max(2);
        points.clear();
        points.extend(samples.iter().enumerate().map(|(i, val)| {
            let v = (*val)?;
            let norm = ((v - lo) / span).clamp(0.0, 1.0);
            let slot = (slots - n) + i;
            let px = inner_x + inner_w * (slot as f32 / (slots - 1) as f32);
            let py = inner_y + inner_h * (1.0 - norm);
            Some((px, py))
        }));

        // Soft vertical-gradient area fill beneath each connected segment.
        for pair in points.windows(2) {
            let (Some((x0, y0)), Some((x1, y1))) = (pair[0], pair[1]) else {
                continue;
            };
            let px_start = x0.floor().max(rx as f32) as i32;
            let px_end = x1.ceil().min((rx + rw) as f32) as i32;
            let seg_dx = (x1 - x0).max(1e-4);
            for px in px_start..px_end {
                if px < 0 || px >= self.width as i32 {
                    continue;
                }
                let t = ((px as f32 + 0.5 - x0) / seg_dx).clamp(0.0, 1.0);
                let line_y = y0 + (y1 - y0) * t;
                let py_start = line_y.ceil().max(ry as f32) as i32;
                let fill_h = (bottom_y as f32 - line_y).max(1.0);
                for py in py_start..bottom_y {
                    if py < 0 || py >= self.height as i32 {
                        continue;
                    }
                    let frac = ((py as f32 - line_y) / fill_h).clamp(0.0, 1.0);
                    let alpha = 0.26 * (1.0 - frac) + 0.04;
                    let idx = (py as u32 * self.width + px as u32) as usize;
                    self.buf[idx] = blend_rgb(self.buf[idx], accent, alpha);
                }
            }
        }

        // Crisp anti-aliased sparkline stroke.
        let stroke_r = (0.7 * dpi).max(0.65);
        for pair in points.windows(2) {
            if let (Some((x0, y0)), Some((x1, y1))) = (pair[0], pair[1]) {
                self.draw_aa_segment(x0, y0, x1, y1, stroke_r, accent);
            }
        }

        // Bright dot on the latest valid sample for quick visual anchoring.
        if let Some((lx, ly)) = points.iter().rev().flatten().next().copied() {
            let tip_col = blend_rgb(accent, COLOR_VALUE, 0.35);
            self.draw_aa_circle(lx, ly, (1.35 * dpi).max(1.2), tip_col);
        }
    }

    fn draw_aa_circle(&mut self, cx: f32, cy: f32, r: f32, color: u32) {
        let x_min = (cx - r - 1.0).floor().max(0.0) as u32;
        let x_max = (cx + r + 1.0).ceil().min(self.width as f32) as u32;
        let y_min = (cy - r - 1.0).floor().max(0.0) as u32;
        let y_max = (cy + r + 1.0).ceil().min(self.height as f32) as u32;
        for y in y_min..y_max {
            let dy = y as f32 + 0.5 - cy;
            for x in x_min..x_max {
                let dx = x as f32 + 0.5 - cx;
                let dist = (dx * dx + dy * dy).sqrt() - r;
                let cov = (0.5 - dist).clamp(0.0, 1.0);
                if cov > 0.0 {
                    let idx = (y * self.width + x) as usize;
                    self.buf[idx] = blend_rgb(self.buf[idx], color, cov);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(label: &str, value: &str, unit: &str) -> MetricLine {
        MetricLine {
            metric: None,
            label: label.to_string(),
            value: value.to_string(),
            unit: unit.to_string(),
            status: None,
        }
    }

    #[test]
    fn size_ordering_increases_rendered_card_dimensions() {
        let lines = vec![line("FPS", "120", ""), line("CPU", "34", "%")];
        let mut renderer = HudRenderer::new();
        let mut buf = Vec::new();

        for dpi in [1.0, 1.5, 2.0] {
            let (wc, hc) = renderer.render(
                &lines,
                HudSize::Compact,
                HudColor::Green,
                HudLayout::Vertical,
                dpi,
                &mut buf,
            );
            let (ws, hs) = renderer.render(
                &lines,
                HudSize::Standard,
                HudColor::Green,
                HudLayout::Vertical,
                dpi,
                &mut buf,
            );
            let (wl, hl) = renderer.render(
                &lines,
                HudSize::Large,
                HudColor::Green,
                HudLayout::Vertical,
                dpi,
                &mut buf,
            );
            assert!(
                wc < ws && ws < wl && hc < hs && hs < hl,
                "expected Compact < Standard < Large at dpi={dpi}: ({wc},{hc}) < ({ws},{hs}) < ({wl},{hl})"
            );
        }
    }

    #[test]
    fn tabular_digits_prevent_numeric_width_jitter() {
        let mut renderer = HudRenderer::new();
        let mut b1 = Vec::new();
        let mut b2 = Vec::new();
        let wide_digits = vec![line("FPS", "888", "")];
        let narrow_digits = vec![line("FPS", "111", "")];

        let (w1, h1) = renderer.render(
            &wide_digits,
            HudSize::Standard,
            HudColor::Orange,
            HudLayout::Vertical,
            2.0,
            &mut b1,
        );
        let (w2, h2) = renderer.render(
            &narrow_digits,
            HudSize::Standard,
            HudColor::Orange,
            HudLayout::Vertical,
            2.0,
            &mut b2,
        );
        assert_eq!((w1, h1), (w2, h2));
    }

    #[test]
    fn renders_modern_card_vertical_horizontal_and_fallback() {
        let lines = vec![
            line("FPS", "120", ""),
            line("CPU", "34", "%"),
            line("TEMP", "64", "°C"),
        ];

        for mut renderer in [HudRenderer::new(), HudRenderer::with_fallback_only()] {
            let mut v_buf = Vec::new();
            let (vw, vh) = renderer.render(
                &lines,
                HudSize::Standard,
                HudColor::Cyan,
                HudLayout::Vertical,
                2.0,
                &mut v_buf,
            );
            let mut h_buf = Vec::new();
            let (hw, hh) = renderer.render(
                &lines,
                HudSize::Standard,
                HudColor::Cyan,
                HudLayout::Horizontal,
                2.0,
                &mut h_buf,
            );

            assert!(hw > vw && vh > hh);
            assert_eq!(v_buf[0], COLOR_OUTSIDE, "outer corners must be masked out");
            assert!(v_buf.contains(&COLOR_METRIC_GPU));
            assert!(v_buf.contains(&COLOR_METRIC_CPU));
            assert!(v_buf.contains(&COLOR_METRIC_TEMP));
            assert!(v_buf.contains(&COLOR_STATUS_GOOD));
            assert!(v_buf.contains(&COLOR_DIVIDER_VERT));
            assert!(h_buf.contains(&COLOR_DIVIDER_HORIZ));

            let mut placeholder = Vec::new();
            renderer.render(
                &[],
                HudSize::Standard,
                HudColor::Cyan,
                HudLayout::Vertical,
                2.0,
                &mut placeholder,
            );
            assert!(placeholder.contains(&HudColor::Cyan.rgb()));
            assert!(placeholder.contains(&COLOR_STATUS_UNKNOWN));
        }
    }

    #[test]
    fn draws_metric_matched_label_colors_and_health_dot_states() {
        let lines = vec![
            MetricLine {
                metric: Some("fps".into()),
                label: "FPS".into(),
                value: "60".into(),
                unit: String::new(),
                status: Some(MetricStatus::Good),
            },
            MetricLine {
                metric: Some("cpu".into()),
                label: "CPU".into(),
                value: "72".into(),
                unit: "%".into(),
                status: Some(MetricStatus::Tempered),
            },
            MetricLine {
                metric: Some("memory".into()),
                label: "RAM".into(),
                value: "91".into(),
                unit: "%".into(),
                status: Some(MetricStatus::Overloaded),
            },
            MetricLine {
                metric: Some("memoryUsed".into()),
                label: "MEM".into(),
                value: "--".into(),
                unit: "GB".into(),
                status: Some(MetricStatus::Unknown),
            },
            line("GPU", "45", "%"),
            line("TEMP", "52", "°C"),
            line("PWR", "19", "W"),
            line("DL", "2.4", "MB/s"),
        ];

        let mut renderer = HudRenderer::with_fallback_only();
        let mut buf = Vec::new();
        renderer.render(
            &lines,
            HudSize::Standard,
            HudColor::Green,
            HudLayout::Vertical,
            2.0,
            &mut buf,
        );

        assert!(buf.contains(&COLOR_METRIC_GPU));
        assert!(buf.contains(&COLOR_METRIC_CPU));
        assert!(buf.contains(&COLOR_METRIC_MEMORY));
        assert!(buf.contains(&COLOR_METRIC_TEMP));
        assert!(buf.contains(&COLOR_METRIC_POWER));
        assert!(buf.contains(&COLOR_METRIC_NETWORK));

        assert!(buf.contains(&COLOR_STATUS_GOOD));
        assert!(buf.contains(&COLOR_STATUS_TEMPERED));
        assert!(buf.contains(&COLOR_STATUS_OVERLOADED));
        assert!(buf.contains(&COLOR_STATUS_UNKNOWN));
    }

    #[test]
    fn infers_health_thresholds_when_status_is_omitted() {
        assert_eq!(
            MetricStatus::infer(Some("fps"), "FPS", "50", ""),
            MetricStatus::Good
        );
        assert_eq!(
            MetricStatus::infer(Some("fps"), "FPS", "30", ""),
            MetricStatus::Tempered
        );
        assert_eq!(
            MetricStatus::infer(Some("fps"), "FPS", "15", ""),
            MetricStatus::Overloaded
        );
        assert_eq!(
            MetricStatus::infer(Some("fps"), "FPS", "--", ""),
            MetricStatus::Unknown
        );

        assert_eq!(
            MetricStatus::infer(None, "CPU", "15", "%"),
            MetricStatus::Good
        );
        assert_eq!(
            MetricStatus::infer(None, "CPU", "70", "%"),
            MetricStatus::Tempered
        );
        assert_eq!(
            MetricStatus::infer(None, "CPU", "90", "%"),
            MetricStatus::Overloaded
        );

        assert_eq!(
            MetricStatus::infer(None, "RAM", "69", "%"),
            MetricStatus::Good
        );
        assert_eq!(
            MetricStatus::infer(None, "RAM", "74", "%"),
            MetricStatus::Tempered
        );
        assert_eq!(
            MetricStatus::infer(None, "RAM", "88", "%"),
            MetricStatus::Overloaded
        );

        assert_eq!(
            MetricStatus::infer(None, "TEMP", "52", "°C"),
            MetricStatus::Good
        );
        assert_eq!(
            MetricStatus::infer(None, "TEMP", "75", "°C"),
            MetricStatus::Tempered
        );
        assert_eq!(
            MetricStatus::infer(None, "TEMP", "86", "°C"),
            MetricStatus::Overloaded
        );

        assert_eq!(
            MetricStatus::infer(None, "PWR", "19", "W"),
            MetricStatus::Good
        );
        assert_eq!(
            MetricStatus::infer(None, "PWR", "40", "W"),
            MetricStatus::Tempered
        );
        assert_eq!(
            MetricStatus::infer(None, "PWR", "75", "W"),
            MetricStatus::Overloaded
        );

        assert_eq!(
            MetricStatus::infer(None, "DL", "10", "MB/s"),
            MetricStatus::Good
        );
        assert_eq!(
            MetricStatus::infer(None, "DL", "40", "MB/s"),
            MetricStatus::Tempered
        );
        assert_eq!(
            MetricStatus::infer(None, "DL", "1.2", "GB/s"),
            MetricStatus::Overloaded
        );
    }

    #[test]
    fn panel_width_stays_fixed_across_one_two_and_three_digit_values() {
        let mut renderer = HudRenderer::with_fallback_only();
        let mut buf = Vec::new();

        let low = vec![
            line("FPS", "50", ""),
            line("CPU", "5", "%"),
            line("RAM", "71", "%"),
            line("GPU", "8", "%"),
            line("TEMP", "52", "°C"),
            line("PWR", "19", "W"),
        ];
        let high = vec![
            line("FPS", "120", ""),
            line("CPU", "100", "%"),
            line("RAM", "100", "%"),
            line("GPU", "99", "%"),
            line("TEMP", "100", "°C"),
            line("PWR", "9.0", "W"),
        ];
        let missing = vec![
            line("FPS", "--", ""),
            line("CPU", "--", "%"),
            line("RAM", "--", "%"),
            line("GPU", "--", "%"),
            line("TEMP", "--", "°C"),
            line("PWR", "--", "W"),
        ];

        for size in [HudSize::Compact, HudSize::Standard, HudSize::Large] {
            for layout in [HudLayout::Vertical, HudLayout::Horizontal] {
                let d_low = renderer.render(&low, size, HudColor::Green, layout, 2.0, &mut buf);
                let d_high = renderer.render(&high, size, HudColor::Green, layout, 2.0, &mut buf);
                let d_missing =
                    renderer.render(&missing, size, HudColor::Green, layout, 2.0, &mut buf);
                assert_eq!(d_low, d_high, "size={size:?} layout={layout:?}");
                assert_eq!(d_low, d_missing, "size={size:?} layout={layout:?}");
            }
        }

        let net_small = vec![line("DL", "900", "B/s"), line("UL", "25", "KB/s")];
        let net_large = vec![line("DL", "1.3", "MB/s"), line("UL", "120", "MB/s")];
        for layout in [HudLayout::Vertical, HudLayout::Horizontal] {
            assert_eq!(
                renderer.render(
                    &net_small,
                    HudSize::Standard,
                    HudColor::Green,
                    layout,
                    2.0,
                    &mut buf
                ),
                renderer.render(
                    &net_large,
                    HudSize::Standard,
                    HudColor::Green,
                    layout,
                    2.0,
                    &mut buf
                ),
            );
        }

        let fps_1 = renderer.render(
            &[line("FPS", "5", "")],
            HudSize::Standard,
            HudColor::Green,
            HudLayout::Vertical,
            2.0,
            &mut buf,
        );
        let fps_2 = renderer.render(
            &[line("FPS", "99", "")],
            HudSize::Standard,
            HudColor::Green,
            HudLayout::Vertical,
            2.0,
            &mut buf,
        );
        let fps_3 = renderer.render(
            &[line("FPS", "120", "")],
            HudSize::Standard,
            HudColor::Green,
            HudLayout::Vertical,
            2.0,
            &mut buf,
        );
        assert_eq!(fps_1, fps_2);
        assert_eq!(fps_2, fps_3);
    }

    #[test]
    fn metric_history_caps_samples_and_normalizes_network_units() {
        let mut history = MetricHistory::default();
        for i in 0..(SPARKLINE_SAMPLES + 5) {
            history.record(&[
                MetricLine {
                    metric: Some("cpu".into()),
                    label: "CPU".into(),
                    value: (i % 100).to_string(),
                    unit: "%".into(),
                    status: Some(MetricStatus::Good),
                },
                MetricLine {
                    metric: Some("network".into()),
                    label: "DL".into(),
                    value: "2".into(),
                    unit: "MB/s".into(),
                    status: Some(MetricStatus::Good),
                },
                MetricLine {
                    metric: Some("network".into()),
                    label: "UL".into(),
                    value: "512".into(),
                    unit: "KB/s".into(),
                    status: Some(MetricStatus::Good),
                },
                MetricLine {
                    metric: Some("fps".into()),
                    label: "FPS~".into(),
                    value: "--".into(),
                    unit: String::new(),
                    status: Some(MetricStatus::Unknown),
                },
            ]);
        }
        assert_eq!(history.revision(), (SPARKLINE_SAMPLES + 5) as u64);
        let cpu = history.samples(Some("cpu"), "CPU").expect("cpu series");
        assert_eq!(cpu.len(), SPARKLINE_SAMPLES);
        assert_eq!(cpu.front().copied(), Some(Some(5.0)));

        let dl = history.samples(Some("network"), "DL").expect("dl series");
        let ul = history.samples(Some("network"), "UL").expect("ul series");
        assert_eq!(dl.back().copied(), Some(Some(2.0 * 1024.0 * 1024.0)));
        assert_eq!(ul.back().copied(), Some(Some(512.0 * 1024.0)));

        let fps = history.samples(Some("fps"), "FPS").expect("fps series");
        assert_eq!(fps.back().copied(), Some(None));
    }

    #[test]
    fn sparklines_add_compact_width_without_changing_height_or_jittering() {
        let mut history = MetricHistory::default();
        for v in [15, 28, 42, 65, 76, 54, 81] {
            history.record(&[
                line("FPS", "--", ""),
                line("CPU", &v.to_string(), "%"),
                line("GPU", &(v / 2).to_string(), "%"),
                line("TEMP", &(45 + v / 2).to_string(), "°C"),
            ]);
        }
        let sample_a = vec![
            line("FPS", "--", ""),
            line("CPU", "8", "%"),
            line("GPU", "12", "%"),
            line("TEMP", "52", "°C"),
        ];
        let sample_b = vec![
            line("FPS", "120", ""),
            line("CPU", "100", "%"),
            line("GPU", "99", "%"),
            line("TEMP", "96", "°C"),
        ];

        let mut renderer = HudRenderer::with_fallback_only();
        let mut buf_plain = Vec::new();
        let mut buf_graph = Vec::new();

        for layout in [HudLayout::Vertical, HudLayout::Horizontal] {
            let (pw, ph) =
                renderer.render(&sample_a, HudSize::Standard, HudColor::Green, layout, 2.0, &mut buf_plain);
            let (gw_a, gh_a) = renderer.render_with_graphs(
                &sample_a,
                HudSize::Standard,
                HudColor::Green,
                layout,
                2.0,
                Some(&history),
                &mut buf_graph,
            );
            let (gw_b, gh_b) = renderer.render_with_graphs(
                &sample_b,
                HudSize::Standard,
                HudColor::Green,
                layout,
                2.0,
                Some(&history),
                &mut buf_graph,
            );
            assert!(gw_a > pw, "expected sparklines to widen layout={layout:?}");
            assert_eq!(gh_a, ph, "expected sparklines to keep height unchanged for layout={layout:?}");
            assert_eq!((gw_a, gh_a), (gw_b, gh_b), "no width jitter with sparklines");
            assert!(buf_graph.contains(&COLOR_METRIC_CPU));
            assert!(buf_graph.contains(&COLOR_METRIC_GPU));
            assert!(buf_graph.contains(&COLOR_METRIC_TEMP));
        }
    }

    #[test]
    fn bg_cache_hits_and_invalidates_on_key_change() {
        let lines = vec![line("FPS", "60", ""), line("CPU", "20", "%")];
        let mut renderer = HudRenderer::with_fallback_only();
        let mut buf = Vec::new();

        let (w1, h1) = renderer.render(
            &lines,
            HudSize::Standard,
            HudColor::Green,
            HudLayout::Vertical,
            2.0,
            &mut buf,
        );
        let key1 = renderer.bg_cache_key.expect("bg cache populated");
        assert_eq!(key1.width, w1);
        assert_eq!(key1.height, h1);
        assert_eq!(key1.layout_key, 0);
        let cached_ptr = renderer.bg_cache_buf.as_ptr();
        let cached_len = renderer.bg_cache_buf.len();

        // Identical render reuses cached background buffer without reallocating.
        renderer.render(
            &lines,
            HudSize::Standard,
            HudColor::Green,
            HudLayout::Vertical,
            2.0,
            &mut buf,
        );
        assert_eq!(renderer.bg_cache_key, Some(key1));
        assert_eq!(renderer.bg_cache_buf.as_ptr(), cached_ptr);
        assert_eq!(renderer.bg_cache_buf.len(), cached_len);

        // Changing layout invalidates the cache.
        renderer.render(
            &lines,
            HudSize::Standard,
            HudColor::Green,
            HudLayout::Horizontal,
            2.0,
            &mut buf,
        );
        let key_h = renderer.bg_cache_key.expect("bg cache updated");
        assert_ne!(key_h, key1);
        assert_eq!(key_h.layout_key, 1);

        // Changing scale invalidates the cache.
        renderer.render(
            &lines,
            HudSize::Standard,
            HudColor::Green,
            HudLayout::Horizontal,
            1.5,
            &mut buf,
        );
        let key_s = renderer.bg_cache_key.expect("bg cache updated for scale");
        assert_ne!(key_s.scale_bits, key_h.scale_bits);
    }

    #[test]
    fn integer_blend_rgb_matches_float_reference() {
        let pairs = [
            (COLOR_CARD_TOP, COLOR_VALUE),
            (COLOR_CARD_BOTTOM, COLOR_METRIC_CPU),
            (COLOR_OUTSIDE, COLOR_BORDER_TOP),
            (0xFF00_0000, 0xFFFF_FFFF),
            (0xFF12_3456, 0xFFAB_CDEF),
        ];
        for (bg, fg) in pairs {
            assert_eq!(blend_rgb(bg, fg, 0.0), bg);
            assert_eq!(blend_rgb(bg, fg, -0.5), bg);
            assert_eq!(blend_rgb(bg, fg, 1.0), fg);
            assert_eq!(blend_rgb(bg, fg, 1.5), fg);
            for step in 1..255 {
                let alpha = step as f32 / 255.0;
                let got = blend_rgb(bg, fg, alpha);
                let float_ch = |shift: u32| -> u32 {
                    let a = ((bg >> shift) & 0xFF) as f32;
                    let b = ((fg >> shift) & 0xFF) as f32;
                    (a + (b - a) * alpha).round().clamp(0.0, 255.0) as u32
                };
                for shift in [16, 8, 0] {
                    let actual = (got >> shift) & 0xFF;
                    let expected = float_ch(shift);
                    assert!(
                        actual.abs_diff(expected) <= 1,
                        "blend mismatch bg={bg:#x} fg={fg:#x} alpha={alpha} shift={shift}: got {actual}, expected {expected}"
                    );
                }
            }
        }
    }

    #[test]
    fn pixel_buf_shrinks_when_required_size_drops_below_half_capacity() {
        let lines = vec![line("FPS", "60", "")];
        let mut renderer = HudRenderer::with_fallback_only();
        let mut buf = Vec::with_capacity(200_000);
        let initial_cap = buf.capacity();
        let (w, h) = renderer.render(
            &lines,
            HudSize::Compact,
            HudColor::Green,
            HudLayout::Vertical,
            1.0,
            &mut buf,
        );
        let total = (w as usize) * (h as usize);
        assert!(total * 2 < initial_cap);
        assert!(
            buf.capacity() < initial_cap,
            "expected pixel_buf to shrink from {initial_cap}, still {}",
            buf.capacity()
        );
    }

    #[test]
    fn metric_history_clear_empties_series_and_bumps_revision() {
        let mut history = MetricHistory::default();
        history.record(&[MetricLine {
            metric: Some("cpu".into()),
            label: "CPU".into(),
            value: "50".into(),
            unit: "%".into(),
            status: Some(MetricStatus::Good),
        }]);
        let rev_before = history.revision();
        assert!(history.samples(Some("cpu"), "CPU").is_some());
        history.clear();
        assert!(history.samples(Some("cpu"), "CPU").is_none());
        assert!(history.revision() > rev_before);
    }

    #[test]
    fn app_scope_badge_renders_without_overlap_in_both_layouts() {
        let lines = vec![line("CPU", "18", "%")];
        let mut renderer = HudRenderer::with_fallback_only();
        let mut buf_sys = Vec::new();
        let mut buf_app = Vec::new();

        let (vs_w, vs_h) = renderer.render_with_options(
            &lines,
            HudSize::Standard,
            HudColor::Green,
            HudLayout::Vertical,
            2.0,
            None,
            false,
            &mut buf_sys,
        );
        let (va_w, va_h) = renderer.render_with_options(
            &lines,
            HudSize::Standard,
            HudColor::Green,
            HudLayout::Vertical,
            2.0,
            None,
            true,
            &mut buf_app,
        );
        assert!(va_w >= vs_w && va_h > vs_h);
        assert!(buf_app.contains(&COLOR_METRIC_MEMORY));

        let (hs_w, hs_h) = renderer.render_with_options(
            &lines,
            HudSize::Standard,
            HudColor::Green,
            HudLayout::Horizontal,
            2.0,
            None,
            false,
            &mut buf_sys,
        );
        let (ha_w, ha_h) = renderer.render_with_options(
            &lines,
            HudSize::Standard,
            HudColor::Green,
            HudLayout::Horizontal,
            2.0,
            None,
            true,
            &mut buf_app,
        );
        assert!(ha_w > hs_w && ha_h == hs_h);
        assert!(buf_app.contains(&COLOR_METRIC_MEMORY));
    }
}
