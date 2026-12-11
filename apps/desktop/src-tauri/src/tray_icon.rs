//! Zero-dependency Retina `@2x` RGBA tray icon renderer for macOS Menu Bar.
//!
//! Renders a minimal `108×44` px (`54×22` pt @2x) status instrument:
//! - Left: glowing status LED circle (`~9.5pt` diameter with subtle outer halo)
//! - Right: sleek rounded horizontal pill progress bar (`~34pt × 5.5pt`)
//!   with dual-contrast track/border legible on both Dark and Light menu bars.

pub const TRAY_ICON_WIDTH: u32 = 108;
pub const TRAY_ICON_HEIGHT: u32 = 44;

const CENTER_Y: f32 = 22.0;

// Left status LED geometry (2x Retina pixels)
const LED_CX: f32 = 16.0;
const LED_CY: f32 = CENTER_Y;
const LED_RADIUS: f32 = 9.5; // 19px = 9.5pt diameter
const LED_HALO_RADIUS: f32 = 14.5;

// Right mini pill progress bar geometry (2x Retina pixels)
const BAR_X0: f32 = 33.0;
const BAR_X1: f32 = 101.0; // 68px = 34pt wide
const BAR_RADIUS: f32 = 5.5; // 11px = 5.5pt tall
const FILL_INSET: f32 = 1.5;
const FILL_X0: f32 = BAR_X0 + FILL_INSET;
const FILL_X1_MAX: f32 = BAR_X1 - FILL_INSET;
const FILL_W_MAX: f32 = FILL_X1_MAX - FILL_X0;
const FILL_RADIUS: f32 = BAR_RADIUS - FILL_INSET;

const SUPERSAMPLE: usize = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TrayTone {
    /// Actively running cleanly (`starting`, `preparing`, `running`, `cleaning` with 0 failures/stalls).
    Blue,
    /// Stall warning, `idle_grace` countdown, or `aborted`.
    Yellow,
    /// Any failure (`failed > 0`, `phase == failed`) or confirmed `stalled`.
    Red,
    /// Recent completed run all passed (`100%`).
    Green,
    /// Standby / Idle / Offline.
    Slate,
}

impl TrayTone {
    /// Returns the canonical sRGB `(r, g, b)` accent color for this tone.
    pub const fn rgb(self) -> [u8; 3] {
        match self {
            Self::Blue => [0x38, 0xBD, 0xF8],   // #38BDF8
            Self::Yellow => [0xF5, 0x9E, 0x0B], // #F59E0B
            Self::Red => [0xF4, 0x3F, 0x5E],    // #F43F5E
            Self::Green => [0x10, 0xB9, 0x81],  // #10B981
            Self::Slate => [0x94, 0xA3, 0xB8],  // #94A3B8
        }
    }

    fn rgb_f32(self) -> [f32; 3] {
        let [r, g, b] = self.rgb();
        [r as f32 / 255.0, g as f32 / 255.0, b as f32 / 255.0]
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RenderedTrayIcon {
    pub width: u32,
    pub height: u32,
    pub rgba: Vec<u8>,
}

/// Renders a crisp 4×4 supersampled Retina `@2x` (`108×44`) straight-alpha RGBA image.
pub fn render_tray_icon(tone: TrayTone, progress_pct: u8) -> RenderedTrayIcon {
    let clamped_pct = progress_pct.min(100);
    let accent = tone.rgb_f32();
    let mut rgba = vec![0u8; (TRAY_ICON_WIDTH * TRAY_ICON_HEIGHT * 4) as usize];
    let inv_ss = 1.0 / SUPERSAMPLE as f32;
    let inv_samples = 1.0 / (SUPERSAMPLE * SUPERSAMPLE) as f32;

    for py in 0..TRAY_ICON_HEIGHT {
        for px in 0..TRAY_ICON_WIDTH {
            let mut sum_r = 0.0f32;
            let mut sum_g = 0.0f32;
            let mut sum_b = 0.0f32;
            let mut sum_a = 0.0f32;

            for sy in 0..SUPERSAMPLE {
                let y = py as f32 + (sy as f32 + 0.5) * inv_ss;
                for sx in 0..SUPERSAMPLE {
                    let x = px as f32 + (sx as f32 + 0.5) * inv_ss;
                    let [r, g, b, a] = sample_pixel(x, y, tone, accent, clamped_pct);
                    // Accumulate in premultiplied alpha space to avoid edge fringing.
                    sum_r += r * a;
                    sum_g += g * a;
                    sum_b += b * a;
                    sum_a += a;
                }
            }

            let out_a = (sum_a * inv_samples).clamp(0.0, 1.0);
            let idx = ((py * TRAY_ICON_WIDTH + px) * 4) as usize;
            if out_a > 1e-4 {
                let inv_a = 1.0 / (sum_a * inv_samples);
                rgba[idx] = to_u8((sum_r * inv_samples) * inv_a);
                rgba[idx + 1] = to_u8((sum_g * inv_samples) * inv_a);
                rgba[idx + 2] = to_u8((sum_b * inv_samples) * inv_a);
                rgba[idx + 3] = to_u8(out_a);
            }
        }
    }

    RenderedTrayIcon {
        width: TRAY_ICON_WIDTH,
        height: TRAY_ICON_HEIGHT,
        rgba,
    }
}

#[inline]
fn sample_pixel(x: f32, y: f32, tone: TrayTone, accent: [f32; 3], progress_pct: u8) -> [f32; 4] {
    let mut dst = [0.0f32; 4];

    // 1. Left status LED + soft outer halo
    let dx = x - LED_CX;
    let dy = y - LED_CY;
    let dist = (dx * dx + dy * dy).sqrt();
    if dist < LED_HALO_RADIUS {
        if dist <= LED_RADIUS {
            let mut color = accent;

            // Subtle upper-left glass specular highlight
            let spec_dx = x - (LED_CX - 2.7);
            let spec_dy = y - (LED_CY - 2.9);
            let spec_d = (spec_dx * spec_dx + spec_dy * spec_dy).sqrt();
            if spec_d < 4.6 {
                let t = 1.0 - spec_d / 4.6;
                let strength = if tone == TrayTone::Slate { 0.14 } else { 0.24 };
                color = lerp_rgb(color, [1.0, 1.0, 1.0], t * t * strength);
            }

            // Crisp micro-rim at the outer edge for contrast on light and dark menu bars
            if dist > LED_RADIUS - 1.2 {
                let rim_t = ((dist - (LED_RADIUS - 1.2)) / 1.2).clamp(0.0, 1.0);
                let rim_color = [15.0 / 255.0, 23.0 / 255.0, 42.0 / 255.0];
                color = lerp_rgb(color, rim_color, rim_t * 0.24);
            }

            dst = composite_over([color[0], color[1], color[2], 1.0], dst);
        } else {
            let t = (1.0 - (dist - LED_RADIUS) / (LED_HALO_RADIUS - LED_RADIUS)).clamp(0.0, 1.0);
            let halo_peak = if tone == TrayTone::Slate { 0.15 } else { 0.34 };
            let glow = lerp_rgb(accent, [1.0, 1.0, 1.0], 0.12);
            dst = composite_over([glow[0], glow[1], glow[2], t * t * halo_peak], dst);
        }
    }

    // 2. Right sleek horizontal pill progress bar
    let d_bar = sd_horizontal_capsule(
        x,
        y,
        BAR_X0 + BAR_RADIUS,
        BAR_X1 - BAR_RADIUS,
        CENTER_Y,
        BAR_RADIUS,
    );
    if d_bar <= 0.0 {
        // Dual-contrast recessed track + hairline rim (legible on both Dark & Light menu bars)
        let track_layer = if d_bar > -0.75 {
            // Outer dark hairline (defines pill edge on Light menu bars)
            [15.0 / 255.0, 23.0 / 255.0, 42.0 / 255.0, 0.38]
        } else if d_bar > -1.55 {
            // Inner silver hairline (defines pill edge on Dark menu bars)
            [226.0 / 255.0, 232.0 / 255.0, 240.0 / 255.0, 0.44]
        } else {
            // Translucent neutral recessed groove
            [30.0 / 255.0, 41.0 / 255.0, 59.0 / 255.0, 0.34]
        };
        dst = composite_over(track_layer, dst);

        // Proportional colored fill inside the recessed track
        if progress_pct > 0 {
            let fill_w = FILL_W_MAX * (progress_pct as f32 / 100.0);
            let fill_x1 = FILL_X0 + fill_w;

            let inside_fill = if fill_w >= FILL_RADIUS * 2.0 {
                sd_horizontal_capsule(
                    x,
                    y,
                    FILL_X0 + FILL_RADIUS,
                    fill_x1 - FILL_RADIUS,
                    CENTER_Y,
                    FILL_RADIUS,
                ) <= 0.0
            } else {
                // For very small non-zero percentages (< ~12%), stay inside the inner capsule up to fill_x1.
                sd_horizontal_capsule(
                    x,
                    y,
                    FILL_X0 + FILL_RADIUS,
                    FILL_X1_MAX - FILL_RADIUS,
                    CENTER_Y,
                    FILL_RADIUS,
                ) <= 0.0
                    && x <= fill_x1
            };

            if inside_fill {
                // Subtle vertical sheen across the pill height
                let v_norm = ((y - (CENTER_Y - FILL_RADIUS)) / (FILL_RADIUS * 2.0)).clamp(0.0, 1.0);
                let fill_rgb = if v_norm < 0.5 {
                    lerp_rgb(accent, [1.0, 1.0, 1.0], (0.5 - v_norm) * 0.22)
                } else {
                    lerp_rgb(
                        accent,
                        [15.0 / 255.0, 23.0 / 255.0, 42.0 / 255.0],
                        (v_norm - 0.5) * 0.14,
                    )
                };
                dst = composite_over([fill_rgb[0], fill_rgb[1], fill_rgb[2], 0.98], dst);
            }
        }
    }

    dst
}

#[inline]
fn sd_horizontal_capsule(px: f32, py: f32, ax: f32, bx: f32, cy: f32, radius: f32) -> f32 {
    let clamped_x = px.clamp(ax, bx);
    let dx = px - clamped_x;
    let dy = py - cy;
    (dx * dx + dy * dy).sqrt() - radius
}

#[inline]
fn lerp_rgb(a: [f32; 3], b: [f32; 3], t: f32) -> [f32; 3] {
    let t = t.clamp(0.0, 1.0);
    [
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t,
        a[2] + (b[2] - a[2]) * t,
    ]
}

/// Porter-Duff straight-alpha `src` over `dst`.
#[inline]
fn composite_over(src: [f32; 4], dst: [f32; 4]) -> [f32; 4] {
    let sa = src[3];
    let da = dst[3];
    let out_a = sa + da * (1.0 - sa);
    if out_a <= 1e-6 {
        return [0.0; 4];
    }
    let inv = 1.0 / out_a;
    [
        (src[0] * sa + dst[0] * da * (1.0 - sa)) * inv,
        (src[1] * sa + dst[1] * da * (1.0 - sa)) * inv,
        (src[2] * sa + dst[2] * da * (1.0 - sa)) * inv,
        out_a,
    ]
}

#[inline]
fn to_u8(v: f32) -> u8 {
    (v.clamp(0.0, 1.0) * 255.0).round() as u8
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pixel_at(icon: &RenderedTrayIcon, x: u32, y: u32) -> [u8; 4] {
        let idx = ((y * icon.width + x) * 4) as usize;
        [
            icon.rgba[idx],
            icon.rgba[idx + 1],
            icon.rgba[idx + 2],
            icon.rgba[idx + 3],
        ]
    }

    #[test]
    fn renders_exact_retina_2x_dimensions_and_transparent_margins() {
        let icon = render_tray_icon(TrayTone::Blue, 50);
        assert_eq!(icon.width, 108);
        assert_eq!(icon.height, 44);
        assert_eq!(icon.rgba.len(), 108 * 44 * 4);

        // Top-left and bottom-right corners remain fully transparent
        assert_eq!(pixel_at(&icon, 0, 0)[3], 0);
        assert_eq!(pixel_at(&icon, 107, 43)[3], 0);
        // Gap between LED halo (x <= 30.5) and pill bar (x >= 33.0) stays clear
        assert_eq!(pixel_at(&icon, 31, 22)[3], 0);
    }

    #[test]
    fn renders_distinct_rgba_led_colors_for_all_five_tones() {
        let blue = render_tray_icon(TrayTone::Blue, 40);
        let yellow = render_tray_icon(TrayTone::Yellow, 40);
        let red = render_tray_icon(TrayTone::Red, 40);
        let green = render_tray_icon(TrayTone::Green, 100);
        let slate = render_tray_icon(TrayTone::Slate, 0);

        let p_blue = pixel_at(&blue, 16, 22);
        let p_yellow = pixel_at(&yellow, 16, 22);
        let p_red = pixel_at(&red, 16, 22);
        let p_green = pixel_at(&green, 16, 22);
        let p_slate = pixel_at(&slate, 16, 22);

        // Every LED center pixel is solid opaque
        for px in [p_blue, p_yellow, p_red, p_green, p_slate] {
            assert_eq!(px[3], 255);
        }

        // Blue (#38BDF8): B > G > R
        assert!(p_blue[2] > p_blue[1] && p_blue[1] > p_blue[0], "blue={p_blue:?}");
        assert!(p_blue[2] >= 230, "blue channel should be vivid: {p_blue:?}");

        // Yellow / Amber (#F59E0B): R > G > B and low B
        assert!(
            p_yellow[0] > p_yellow[1] && p_yellow[1] > p_yellow[2] && p_yellow[2] < 60,
            "yellow={p_yellow:?}"
        );

        // Red / Rose (#F43F5E): R >> G and R >> B
        assert!(
            p_red[0] >= 225 && p_red[0] > p_red[2] + 100 && p_red[2] > p_red[1],
            "red={p_red:?}"
        );

        // Green / Emerald (#10B981): G > B > R
        assert!(
            p_green[1] > p_green[2] && p_green[2] > p_green[0] && p_green[1] >= 170,
            "green={p_green:?}"
        );

        // Neutral Slate (#94A3B8): balanced mid-tone neutral (channels within 45 of each other)
        let max_c = p_slate[0].max(p_slate[1]).max(p_slate[2]);
        let min_c = p_slate[0].min(p_slate[1]).min(p_slate[2]);
        assert!(max_c - min_c <= 45, "slate should be neutral: {p_slate:?}");

        // All 5 center pixels are pairwise distinct
        let unique = [p_blue, p_yellow, p_red, p_green, p_slate];
        for i in 0..unique.len() {
            for j in (i + 1)..unique.len() {
                assert_ne!(unique[i], unique[j], "tones {i} and {j} must be distinct");
            }
        }
    }

    #[test]
    fn renders_accurate_proportional_bar_fill_at_0_50_and_100_percent() {
        // Fill spans x = 34.5 .. 99.5, midpoint = 67.0
        // Sample interior pixels along y = 22:
        // - Left quarter: x = 44 (filled at 50% and 100%, empty track at 0%)
        // - Right quarter: x = 84 (filled ONLY at 100%, empty track at 0% and 50%)
        let p0 = render_tray_icon(TrayTone::Blue, 0);
        let p50 = render_tray_icon(TrayTone::Blue, 50);
        let p100 = render_tray_icon(TrayTone::Blue, 100);

        let p0_left = pixel_at(&p0, 44, 22);
        let p0_right = pixel_at(&p0, 84, 22);
        // 0%: both left and right are the translucent empty groove (alpha ~ 0.34 => ~87)
        assert!(p0_left[3] > 60 && p0_left[3] < 130, "0% left track={p0_left:?}");
        assert_eq!(p0_left, p0_right, "0% track must be uniform");

        let p50_left = pixel_at(&p50, 44, 22);
        let p50_right = pixel_at(&p50, 84, 22);
        // 50%: left is bright opaque Blue fill, right is still empty groove
        assert!(p50_left[3] >= 245 && p50_left[2] >= 230, "50% left fill={p50_left:?}");
        assert_eq!(p50_right, p0_right, "50% right should remain unfilled track");

        let p100_left = pixel_at(&p100, 44, 22);
        let p100_right = pixel_at(&p100, 84, 22);
        // 100%: both left and right are solid opaque Blue fill
        assert!(p100_left[3] >= 245 && p100_left[2] >= 230, "100% left fill={p100_left:?}");
        assert!(p100_right[3] >= 245 && p100_right[2] >= 230, "100% right fill={p100_right:?}");
    }

    #[test]
    fn clamps_progress_above_100_safely() {
        let p100 = render_tray_icon(TrayTone::Green, 100);
        let p250 = render_tray_icon(TrayTone::Green, 250);
        assert_eq!(p100.rgba, p250.rgba);
    }
}
