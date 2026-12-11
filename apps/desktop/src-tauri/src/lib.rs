pub mod commands;
pub mod daemon;
pub mod monitor;
pub mod notifications;
pub mod popover;
pub mod tray;
pub mod tray_icon;
pub mod types;

use std::sync::Mutex;

use reqwest::Client;
use tauri::{Manager, RunEvent, WindowEvent};

use crate::{daemon::DaemonManager, tray_icon::TrayTone, types::resolve_daemon_url};

#[derive(Debug, Clone)]
pub struct RuntimeSnapshot {
    pub daemon_online: bool,
    pub tray_title: String,
    pub active_runs: usize,
}

#[derive(Debug, Default)]
struct TrayRenderCache {
    last_icon_key: Option<(TrayTone, u8)>,
    last_tooltip: Option<String>,
}

pub struct AppState {
    pub daemon_url: String,
    pub http: Client,
    runtime: Mutex<RuntimeSnapshot>,
    tray_cache: Mutex<TrayRenderCache>,
}

impl AppState {
    pub fn new(daemon_url: String) -> Self {
        let http = Client::builder()
            .user_agent("testdometer-desktop/0.1.0")
            .build()
            .unwrap_or_else(|_| Client::new());

        Self {
            daemon_url,
            http,
            runtime: Mutex::new(RuntimeSnapshot {
                daemon_online: false,
                tray_title: "○ Offline".to_string(),
                active_runs: 0,
            }),
            tray_cache: Mutex::new(TrayRenderCache::default()),
        }
    }

    pub fn update_runtime(&self, daemon_online: bool, tray_title: String, active_runs: usize) {
        if let Ok(mut guard) = self.runtime.lock() {
            guard.daemon_online = daemon_online;
            guard.tray_title = tray_title;
            guard.active_runs = active_runs;
        }
    }

    pub fn snapshot_runtime(&self) -> RuntimeSnapshot {
        self.runtime
            .lock()
            .map(|g| g.clone())
            .unwrap_or(RuntimeSnapshot {
                daemon_online: false,
                tray_title: "○ Offline".to_string(),
                active_runs: 0,
            })
    }

    /// Returns `true` and records `(tone, progress_pct)` only when the rendered tray icon changed.
    pub fn mark_tray_icon_if_changed(&self, key: (TrayTone, u8)) -> bool {
        let Ok(mut guard) = self.tray_cache.lock() else {
            return true;
        };
        if guard.last_icon_key == Some(key) {
            return false;
        }
        guard.last_icon_key = Some(key);
        true
    }

    /// Returns `true` and records `tooltip` only when the tooltip text changed.
    pub fn mark_tray_tooltip_if_changed(&self, tooltip: &str) -> bool {
        let Ok(mut guard) = self.tray_cache.lock() else {
            return true;
        };
        if guard.last_tooltip.as_deref() == Some(tooltip) {
            return false;
        }
        guard.last_tooltip = Some(tooltip.to_string());
        true
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let daemon_url = resolve_daemon_url();
    let app_state = AppState::new(daemon_url.clone());
    let daemon_manager = DaemonManager::new(daemon_url);

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .manage(app_state)
        .manage(daemon_manager)
        .invoke_handler(tauri::generate_handler![
            commands::get_daemon_url,
            commands::get_desktop_status,
            commands::open_main_window,
            commands::hide_popover,
            commands::pick_project_folder,
            commands::trigger_demo,
            commands::trigger_discover,
            commands::stop_idle_stack,
        ])
        .setup(|app| {
            tray::build_tray(app.handle())?;

            // Keep Mission Control resident in menu bar when the user closes the main window.
            if let Some(main_window) = app.get_webview_window("main") {
                let win = main_window.clone();
                main_window.on_window_event(move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close();
                        let _ = win.hide();
                    }
                });
            }

            // Dismiss compact tray popover whenever focus moves away.
            if let Some(popover_window) = app.get_webview_window("popover") {
                let win = popover_window.clone();
                popover_window.on_window_event(move |event| {
                    if let WindowEvent::Focused(false) = event {
                        let _ = win.hide();
                    }
                });
            }

            if let Ok(resource_dir) = app.path().resource_dir() {
                if let Some(daemon) = app.try_state::<DaemonManager>() {
                    daemon.set_resource_dir(resource_dir);
                }
            }

            monitor::spawn_monitor(app.handle().clone());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Testdometer desktop shell");

    app.run(|app_handle, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen {
            has_visible_windows,
            ..
        } => {
            let main_visible = app_handle
                .get_webview_window("main")
                .and_then(|w| w.is_visible().ok())
                .unwrap_or(false);
            if !has_visible_windows || !main_visible {
                let _ = popover::show_main_window(app_handle);
            }
        }
        RunEvent::Exit => {
            if let Some(daemon) = app_handle.try_state::<DaemonManager>() {
                daemon.shutdown();
            }
        }
        _ => {}
    });
}
