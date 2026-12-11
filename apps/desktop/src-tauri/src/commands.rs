use std::path::{Path, PathBuf};

use serde_json::Value;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::{DialogExt, FilePath};

use crate::{
    daemon::DaemonManager,
    popover,
    types::{DesktopStatus, ROUTE_ACTION_STOP_IDLE, ROUTE_DEMO_START, ROUTE_DISCOVER},
    AppState,
};

#[tauri::command]
pub fn get_daemon_url(state: State<'_, AppState>) -> String {
    state.daemon_url.clone()
}

#[tauri::command]
pub fn get_desktop_status(
    state: State<'_, AppState>,
    daemon: State<'_, DaemonManager>,
) -> DesktopStatus {
    let runtime = state.snapshot_runtime();
    let daemon_status = daemon.status_snapshot();
    DesktopStatus {
        daemon_url: state.daemon_url.clone(),
        daemon_online: runtime.daemon_online,
        daemon_spawned_by_desktop: daemon.is_spawned_by_desktop(),
        daemon_status: daemon_status.status,
        daemon_last_error: daemon_status.last_error,
        daemon_log_path: daemon_status.log_path,
        tray_title: runtime.tray_title,
        active_runs: runtime.active_runs,
    }
}

#[tauri::command]
pub fn open_main_window(app: AppHandle) -> Result<(), String> {
    popover::show_main_window(&app)
}

#[tauri::command]
pub fn hide_popover(app: AppHandle) -> Result<(), String> {
    popover::hide_popover(&app)
}

#[tauri::command]
pub async fn pick_project_folder(app: AppHandle) -> Result<Option<String>, String> {
    let mut dialog = app.dialog().file().set_title("Select Project Folder");

    let home = std::env::var_os("HOME").map(PathBuf::from);
    if let Some(start_dir) = resolve_default_picker_dir(home.as_deref()) {
        dialog = dialog.set_directory(start_dir);
    }

    if let Some(main_window) = app.get_webview_window("main") {
        if main_window.is_visible().unwrap_or(false) {
            dialog = dialog.set_parent(&main_window);
        }
    }

    let (tx, rx) = tokio::sync::oneshot::channel();
    dialog.pick_folder(move |folder_path| {
        let _ = tx.send(folder_path);
    });

    let selected = rx
        .await
        .map_err(|_| "folder picker closed unexpectedly".to_string())?;

    selected.map(file_path_to_string).transpose()
}

pub(crate) fn resolve_default_picker_dir(home: Option<&Path>) -> Option<PathBuf> {
    let home_dir = home?;
    let projects_dir = home_dir.join("Projects");
    if projects_dir.is_dir() {
        return Some(projects_dir);
    }
    if home_dir.is_dir() {
        return Some(home_dir.to_path_buf());
    }
    None
}

pub(crate) fn file_path_to_string(file_path: FilePath) -> Result<String, String> {
    file_path
        .into_path()
        .map(|p| p.to_string_lossy().into_owned())
        .map_err(|e| format!("selected folder is not a local filesystem path: {e}"))
}

#[tauri::command]
pub async fn trigger_demo(
    state: State<'_, AppState>,
    scenario: Option<String>,
) -> Result<Value, String> {
    let url = format!("{}{ROUTE_DEMO_START}", state.daemon_url);
    let body = match scenario {
        Some(s) if !s.trim().is_empty() => serde_json::json!({ "scenario": s }),
        _ => serde_json::json!({}),
    };
    post_json(&state, &url, body).await
}

#[tauri::command]
pub async fn trigger_discover(
    state: State<'_, AppState>,
    roots: Option<Vec<String>>,
) -> Result<Value, String> {
    let url = format!("{}{ROUTE_DISCOVER}", state.daemon_url);
    let body = match roots {
        Some(r) => serde_json::json!({ "roots": r }),
        None => serde_json::json!({}),
    };
    post_json(&state, &url, body).await
}

#[tauri::command]
pub async fn stop_idle_stack(
    state: State<'_, AppState>,
    run_id: Option<String>,
    project: Option<String>,
) -> Result<Value, String> {
    let url = format!("{}{ROUTE_ACTION_STOP_IDLE}", state.daemon_url);
    let mut map = serde_json::Map::new();
    if let Some(id) = run_id {
        map.insert("runId".to_string(), Value::String(id));
    }
    if let Some(proj) = project {
        map.insert("project".to_string(), Value::String(proj));
    }
    post_json(&state, &url, Value::Object(map)).await
}

async fn post_json(state: &AppState, url: &str, body: Value) -> Result<Value, String> {
    let resp = state
        .http
        .post(url)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("request failed: {e}"))?;

    let status = resp.status();
    let json = resp
        .json::<Value>()
        .await
        .unwrap_or_else(|_| serde_json::json!({ "ok": status.is_success() }));

    if !status.is_success() {
        return Err(format!("daemon returned {status}: {json}"));
    }
    Ok(json)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        fs,
        time::{SystemTime, UNIX_EPOCH},
    };

    fn make_temp_dir(label: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "testdometer-commands-test-{label}-{}-{unique}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    #[test]
    fn resolve_default_picker_dir_prefers_projects_then_home() {
        let root = make_temp_dir("picker-dir");
        let home_without_projects = root.join("home-plain");
        fs::create_dir_all(&home_without_projects).unwrap();
        assert_eq!(
            resolve_default_picker_dir(Some(&home_without_projects)),
            Some(home_without_projects.clone())
        );

        let projects = home_without_projects.join("Projects");
        fs::create_dir_all(&projects).unwrap();
        assert_eq!(
            resolve_default_picker_dir(Some(&home_without_projects)),
            Some(projects)
        );

        let missing = root.join("nonexistent-home");
        assert_eq!(resolve_default_picker_dir(Some(&missing)), None);
        assert_eq!(resolve_default_picker_dir(None), None);

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn file_path_to_string_converts_local_path() {
        let path = PathBuf::from("/Users/example/Projects/demo-app");
        let converted = file_path_to_string(FilePath::from(path)).expect("local path");
        assert_eq!(converted, "/Users/example/Projects/demo-app");
    }
}
