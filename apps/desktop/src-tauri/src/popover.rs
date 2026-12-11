use tauri::{AppHandle, LogicalPosition, Manager, PhysicalPosition, PhysicalSize};

pub const POPOVER_WIDTH: f64 = 380.0;
pub const POPOVER_HEIGHT: f64 = 520.0;
pub const TRAY_VERTICAL_GAP: f64 = 6.0;
pub const MONITOR_EDGE_MARGIN: f64 = 8.0;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RectF64 {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PointF64 {
    pub x: f64,
    pub y: f64,
}

/// Computes the top-left logical coordinates for the compact menu bar popover:
/// horizontally centered beneath the tray icon rect and clamped inside monitor bounds.
pub fn compute_popover_position(
    tray_rect: RectF64,
    monitor_bounds: RectF64,
    popover_width: f64,
    popover_height: f64,
) -> PointF64 {
    let min_x = monitor_bounds.x + MONITOR_EDGE_MARGIN;
    let max_x = (monitor_bounds.x + monitor_bounds.width - popover_width - MONITOR_EDGE_MARGIN)
        .max(min_x);
    let desired_x = tray_rect.x + (tray_rect.width / 2.0) - (popover_width / 2.0);
    let x = desired_x.clamp(min_x, max_x);

    let below_y = tray_rect.y + tray_rect.height + TRAY_VERTICAL_GAP;
    let min_y = monitor_bounds.y + MONITOR_EDGE_MARGIN;
    let max_y = (monitor_bounds.y + monitor_bounds.height - popover_height - MONITOR_EDGE_MARGIN)
        .max(min_y);

    // Prefer directly below the menu bar tray icon; if near bottom edge, flip above.
    let y = if below_y + popover_height <= monitor_bounds.y + monitor_bounds.height - MONITOR_EDGE_MARGIN
    {
        below_y.max(min_y)
    } else {
        let above_y = tray_rect.y - popover_height - TRAY_VERTICAL_GAP;
        above_y.clamp(min_y, max_y)
    };

    PointF64 {
        x: x.round(),
        y: y.round(),
    }
}

pub fn show_main_window(app: &AppHandle) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "main window not found".to_string())?;

    #[cfg(target_os = "macos")]
    let _ = app.show();

    if window.is_minimized().unwrap_or(false) {
        let _ = window.unminimize();
    }
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())?;

    if let Some(popover) = app.get_webview_window("popover") {
        let _ = popover.hide();
    }
    // Re-assert focus after hiding the popover so macOS keeps `main` as the key window.
    let _ = window.set_focus();
    Ok(())
}

pub fn hide_popover(app: &AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("popover") {
        window.hide().map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn toggle_popover(app: &AppHandle, tray_rect: Option<tauri::Rect>) -> Result<(), String> {
    let window = app
        .get_webview_window("popover")
        .ok_or_else(|| "popover window not found".to_string())?;

    if window.is_visible().unwrap_or(false) {
        window.hide().map_err(|e| e.to_string())?;
        return Ok(());
    }

    if let Some(rect) = tray_rect {
        let scale_factor = window
            .current_monitor()
            .ok()
            .flatten()
            .map(|m| m.scale_factor())
            .unwrap_or(2.0);

        let tray_pos = rect.position.to_logical::<f64>(scale_factor);
        let tray_size = rect.size.to_logical::<f64>(scale_factor);
        let logical_tray = RectF64 {
            x: tray_pos.x,
            y: tray_pos.y,
            width: tray_size.width,
            height: tray_size.height,
        };

        let monitor_bounds = find_monitor_bounds(&window, logical_tray, scale_factor);
        let pos = compute_popover_position(
            logical_tray,
            monitor_bounds,
            POPOVER_WIDTH,
            POPOVER_HEIGHT,
        );
        let _ = window.set_position(LogicalPosition::new(pos.x, pos.y));
    }

    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())?;
    Ok(())
}

fn find_monitor_bounds(
    window: &tauri::WebviewWindow,
    tray_rect: RectF64,
    fallback_scale: f64,
) -> RectF64 {
    let center_x = tray_rect.x + tray_rect.width / 2.0;
    let center_y = tray_rect.y + tray_rect.height / 2.0;

    if let Ok(monitors) = window.available_monitors() {
        for monitor in monitors {
            let scale = monitor.scale_factor();
            let bounds = physical_to_logical_rect(*monitor.position(), *monitor.size(), scale);
            if center_x >= bounds.x
                && center_x <= bounds.x + bounds.width
                && center_y >= bounds.y
                && center_y <= bounds.y + bounds.height
            {
                return bounds;
            }
        }
    }

    if let Ok(Some(monitor)) = window.primary_monitor() {
        let scale = monitor.scale_factor();
        return physical_to_logical_rect(*monitor.position(), *monitor.size(), scale);
    }

    RectF64 {
        x: 0.0,
        y: 0.0,
        width: 1440.0_f64.max(tray_rect.x + POPOVER_WIDTH),
        height: 900.0_f64.max(tray_rect.y + POPOVER_HEIGHT + 40.0 * fallback_scale / 2.0),
    }
}

fn physical_to_logical_rect(
    pos: PhysicalPosition<i32>,
    size: PhysicalSize<u32>,
    scale: f64,
) -> RectF64 {
    let safe_scale = if scale > 0.0 { scale } else { 1.0 };
    RectF64 {
        x: f64::from(pos.x) / safe_scale,
        y: f64::from(pos.y) / safe_scale,
        width: f64::from(size.width) / safe_scale,
        height: f64::from(size.height) / safe_scale,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn centers_popover_directly_below_tray_icon() {
        let monitor = RectF64 {
            x: 0.0,
            y: 0.0,
            width: 1728.0,
            height: 1117.0,
        };
        let tray = RectF64 {
            x: 1100.0,
            y: 0.0,
            width: 120.0,
            height: 24.0,
        };

        let pos = compute_popover_position(tray, monitor, POPOVER_WIDTH, POPOVER_HEIGHT);
        assert_eq!(pos.x, 970.0); // 1100 + 60 - 190
        assert_eq!(pos.y, 30.0); // 0 + 24 + 6
    }

    #[test]
    fn clamps_popover_to_right_monitor_edge() {
        let monitor = RectF64 {
            x: 0.0,
            y: 0.0,
            width: 1440.0,
            height: 900.0,
        };
        let tray = RectF64 {
            x: 1380.0,
            y: 0.0,
            width: 48.0,
            height: 24.0,
        };

        let pos = compute_popover_position(tray, monitor, POPOVER_WIDTH, POPOVER_HEIGHT);
        assert_eq!(pos.x, 1440.0 - POPOVER_WIDTH - MONITOR_EDGE_MARGIN);
        assert_eq!(pos.y, 30.0);
    }

    #[test]
    fn clamps_popover_to_left_edge_on_secondary_negative_x_monitor() {
        let monitor = RectF64 {
            x: -1920.0,
            y: 0.0,
            width: 1920.0,
            height: 1080.0,
        };
        let tray = RectF64 {
            x: -1910.0,
            y: 0.0,
            width: 30.0,
            height: 24.0,
        };

        let pos = compute_popover_position(tray, monitor, POPOVER_WIDTH, POPOVER_HEIGHT);
        assert_eq!(pos.x, -1920.0 + MONITOR_EDGE_MARGIN);
        assert_eq!(pos.y, 30.0);
    }

    #[test]
    fn flips_above_tray_when_near_bottom_edge() {
        let monitor = RectF64 {
            x: 0.0,
            y: 0.0,
            width: 1440.0,
            height: 900.0,
        };
        let tray = RectF64 {
            x: 700.0,
            y: 860.0,
            width: 40.0,
            height: 24.0,
        };

        let pos = compute_popover_position(tray, monitor, POPOVER_WIDTH, POPOVER_HEIGHT);
        assert_eq!(pos.y, 860.0 - POPOVER_HEIGHT - TRAY_VERTICAL_GAP);
    }
}
