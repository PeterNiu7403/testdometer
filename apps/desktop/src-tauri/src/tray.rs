use tauri::{
    image::Image,
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager,
};

use crate::{
    daemon::DaemonManager,
    popover,
    tray_icon::{render_tray_icon, TrayTone},
    types::{
        DaemonOverview, RunPhase, RunSnapshot, SuiteStatus, ROUTE_ACTION_STOP_IDLE,
        ROUTE_DEMO_START, ROUTE_DISCOVER,
    },
    AppState,
};

pub const TRAY_ID: &str = "main-tray";

pub const MENU_OPEN_MAIN: &str = "open_main";
pub const MENU_TOGGLE_POPOVER: &str = "toggle_popover";
pub const MENU_START_DEMO: &str = "start_demo";
pub const MENU_DISCOVER: &str = "discover_projects";
pub const MENU_STOP_IDLE: &str = "stop_idle";
pub const MENU_QUIT: &str = "quit";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayPresentation {
    pub tone: TrayTone,
    pub progress_pct: u8,
    /// Human-readable compact summary stored in `AppState` / `DesktopStatus` (never shown as menu bar title).
    pub title: String,
    /// Detailed status shown when hovering the macOS Menu Bar icon.
    pub tooltip: String,
}

pub fn format_duration_compact(elapsed_ms: u64) -> String {
    let total_sec = elapsed_ms / 1000;
    if total_sec < 60 {
        format!("{total_sec}s")
    } else if total_sec < 3600 {
        let mins = total_sec / 60;
        let secs = total_sec % 60;
        format!("{mins}m{secs:02}s")
    } else {
        let hours = total_sec / 3600;
        let mins = (total_sec % 3600) / 60;
        format!("{hours}h{mins:02}m")
    }
}

pub fn format_idle_remaining(remaining_sec: u64) -> String {
    if remaining_sec >= 60 {
        let mins = remaining_sec.div_ceil(60);
        format!("{mins}m")
    } else {
        format!("{remaining_sec}s")
    }
}

fn has_confirmed_stall(run: &RunSnapshot) -> bool {
    run.counts.stalled > 0
        || run
            .active_suites
            .iter()
            .any(|s| s.status == SuiteStatus::Stalled)
}

fn has_stall_warning(run: &RunSnapshot) -> bool {
    run.active_suites
        .iter()
        .any(|s| s.status == SuiteStatus::StallWarning)
}

fn has_failure(run: &RunSnapshot) -> bool {
    run.counts.failed > 0 || !run.recent_failures.is_empty() || run.phase == RunPhase::Failed
}

fn select_primary_active_run(runs: &[RunSnapshot]) -> Option<&RunSnapshot> {
    // Priority: confirmed stall / failure -> stall warning -> active running/preparing -> idle_grace -> first.
    runs.iter()
        .find(|r| has_confirmed_stall(r) || has_failure(r))
        .or_else(|| runs.iter().find(|r| has_stall_warning(r)))
        .or_else(|| runs.iter().find(|r| r.phase != RunPhase::IdleGrace))
        .or_else(|| runs.first())
}

fn compute_run_progress_pct(run: &RunSnapshot) -> u8 {
    if run.counts.total > 0 {
        let completed = run.counts.completed.min(run.counts.total) as u64;
        let total = run.counts.total as u64;
        return ((completed * 100 + total / 2) / total).min(100) as u8;
    }
    if run.phase == RunPhase::IdleGrace {
        if let Some(idle) = run.idle_grace.as_ref().filter(|g| g.active && g.total_sec > 0) {
            let rem = idle.remaining_sec.min(idle.total_sec);
            return ((rem * 100 + idle.total_sec / 2) / idle.total_sec).min(100) as u8;
        }
    }
    let suite_progresses: Vec<f64> = run
        .active_suites
        .iter()
        .filter_map(|s| s.progress)
        .filter(|p| p.is_finite())
        .collect();
    if !suite_progresses.is_empty() {
        let avg = suite_progresses.iter().sum::<f64>() / suite_progresses.len() as f64;
        let pct = if avg <= 1.0 { avg * 100.0 } else { avg };
        return pct.round().clamp(0.0, 100.0) as u8;
    }
    0
}

pub fn format_tray_presentation(
    overview: &DaemonOverview,
    daemon_online: bool,
) -> TrayPresentation {
    if !daemon_online {
        return TrayPresentation {
            tone: TrayTone::Slate,
            progress_pct: 0,
            title: "○ Offline".to_string(),
            tooltip: "Testdometer — Waiting for local daemon".to_string(),
        };
    }

    if let Some(run) = select_primary_active_run(&overview.active_runs) {
        let completed = run.counts.completed;
        let total = run.counts.total;
        let progress_pct = compute_run_progress_pct(run);
        let progress_label = if total > 0 {
            format!("{progress_pct}% ({completed}/{total})")
        } else {
            run.phase.label().to_string()
        };
        let elapsed = format_duration_compact(run.elapsed_ms);
        let extra = if overview.active_runs.len() > 1 {
            format!(" (+{} more)", overview.active_runs.len() - 1)
        } else {
            String::new()
        };

        // 1. Confirmed stall -> Red
        if has_confirmed_stall(run) {
            let title = if total > 0 {
                format!("⚠ Stalled · {completed}/{total}")
            } else {
                format!("⚠ Stalled · {}", run.project)
            };
            let tooltip = format!(
                "Testdometer — {} stalled · {progress_label} · {elapsed}{extra}",
                run.project
            );
            return TrayPresentation {
                tone: TrayTone::Red,
                progress_pct,
                title,
                tooltip,
            };
        }

        // 2. Active failures -> Red
        let fail_count = run.counts.failed.max(run.recent_failures.len() as u32);
        if fail_count > 0 {
            let title = if total > 0 {
                format!("✕ {fail_count} Fail · {completed}/{total}")
            } else {
                format!("✕ {fail_count} Fail · {elapsed}")
            };
            let tooltip = format!(
                "Testdometer — {} {fail_count} failure(s) · {progress_label} · {elapsed}{extra}",
                run.project
            );
            return TrayPresentation {
                tone: TrayTone::Red,
                progress_pct,
                title,
                tooltip,
            };
        }

        // 3. Stall warning -> Yellow / Amber
        if has_stall_warning(run) {
            let title = if total > 0 {
                format!("⚠ Stall · {completed}/{total}")
            } else {
                format!("⚠ Stall · {}", run.project)
            };
            let tooltip = format!(
                "Testdometer — {} stall warning · {progress_label} · {elapsed}{extra}",
                run.project
            );
            return TrayPresentation {
                tone: TrayTone::Yellow,
                progress_pct,
                title,
                tooltip,
            };
        }

        // 4. Idle grace countdown -> Yellow / Amber
        if run.phase == RunPhase::IdleGrace {
            let idle_pct = run
                .idle_grace
                .as_ref()
                .filter(|g| g.active && g.total_sec > 0)
                .map(|g| {
                    let rem = g.remaining_sec.min(g.total_sec);
                    ((rem * 100 + g.total_sec / 2) / g.total_sec).min(100) as u8
                })
                .unwrap_or(progress_pct);
            let remaining = run
                .idle_grace
                .as_ref()
                .filter(|g| g.active)
                .map(|g| format_idle_remaining(g.remaining_sec))
                .unwrap_or_else(|| "active".to_string());
            return TrayPresentation {
                tone: TrayTone::Yellow,
                progress_pct: idle_pct,
                title: format!("⏳ Idle {remaining}"),
                tooltip: format!(
                    "Testdometer — {} warm test stack in idle grace ({remaining} left)",
                    run.project
                ),
            };
        }

        // 5. Cleanly active (starting / preparing / running / cleaning / queued) -> Blue
        let title = if total > 0 {
            format!("● {completed}/{total} · {elapsed}")
        } else {
            format!("● {} · {elapsed}", run.phase.label())
        };
        let tooltip = format!(
            "Testdometer — {} {} {progress_label} · {elapsed}{extra}",
            run.project,
            run.phase.label()
        );
        return TrayPresentation {
            tone: TrayTone::Blue,
            progress_pct,
            title,
            tooltip,
        };
    }

    if let Some(last) = overview.recent_runs.first() {
        let total = last.counts.total.max(last.counts.completed);
        let progress_pct = compute_run_progress_pct(last);
        let elapsed = format_duration_compact(last.elapsed_ms);

        match last.phase {
            RunPhase::Failed => {
                let fail_count = last.counts.failed.max(last.recent_failures.len() as u32);
                let title = if fail_count > 0 {
                    format!("✕ {fail_count} Failed")
                } else {
                    "✕ Failed".to_string()
                };
                let tooltip = if fail_count > 0 {
                    format!(
                        "Testdometer — {} failed ({fail_count} failed, {}/{total}) · {elapsed}",
                        last.project, last.counts.passed
                    )
                } else {
                    format!("Testdometer — Last run {} (Failed) · {elapsed}", last.project)
                };
                return TrayPresentation {
                    tone: TrayTone::Red,
                    progress_pct: if total > 0 { progress_pct } else { 100 },
                    title,
                    tooltip,
                };
            }
            RunPhase::Aborted => {
                return TrayPresentation {
                    tone: TrayTone::Yellow,
                    progress_pct,
                    title: "⚠ Aborted".to_string(),
                    tooltip: format!(
                        "Testdometer — Last run {} aborted ({}/{total}) · {elapsed}",
                        last.project, last.counts.completed
                    ),
                };
            }
            RunPhase::Passed => {
                let summary = if total > 0 {
                    format!("({}/{total}) · {elapsed}", last.counts.passed)
                } else {
                    format!("· {elapsed}")
                };
                return TrayPresentation {
                    tone: TrayTone::Green,
                    progress_pct: 100,
                    title: "✓ Passed".to_string(),
                    tooltip: format!("Testdometer — {} all passed {summary}", last.project),
                };
            }
            _ => {}
        }
    }

    TrayPresentation {
        tone: TrayTone::Slate,
        progress_pct: 0,
        title: "✓ Idle".to_string(),
        tooltip: "Testdometer — Standby (click for quick telemetry)".to_string(),
    }
}

pub fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let open_main = MenuItem::with_id(app, MENU_OPEN_MAIN, "Open Mission Control", true, None::<&str>)?;
    let toggle_popover = MenuItem::with_id(app, MENU_TOGGLE_POPOVER, "Toggle Popover", true, None::<&str>)?;
    let sep_1 = PredefinedMenuItem::separator(app)?;
    let start_demo = MenuItem::with_id(app, MENU_START_DEMO, "Start Demo Run", true, None::<&str>)?;
    let discover = MenuItem::with_id(app, MENU_DISCOVER, "Discover Projects", true, None::<&str>)?;
    let stop_idle = MenuItem::with_id(app, MENU_STOP_IDLE, "Release Idle Stack", true, None::<&str>)?;
    let sep_2 = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, MENU_QUIT, "Quit Testdometer", true, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &open_main,
            &toggle_popover,
            &sep_1,
            &start_demo,
            &discover,
            &stop_idle,
            &sep_2,
            &quit,
        ],
    )?;

    let initial_tone = TrayTone::Slate;
    let initial_pct = 0u8;
    let initial_tooltip = "Testdometer — Connecting to local daemon";
    let rendered = render_tray_icon(initial_tone, initial_pct);
    let icon = Image::new_owned(rendered.rgba, rendered.width, rendered.height);

    if let Some(state) = app.try_state::<AppState>() {
        let _ = state.mark_tray_icon_if_changed((initial_tone, initial_pct));
        let _ = state.mark_tray_tooltip_if_changed(initial_tooltip);
    }

    TrayIconBuilder::with_id(TRAY_ID)
        .icon(icon)
        .tooltip(initial_tooltip)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| handle_menu_event(app, event.id().as_ref()))
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                rect,
                ..
            } = event
            {
                let _ = popover::toggle_popover(tray.app_handle(), Some(rect));
            }
        })
        .build(app)?;

    Ok(())
}

pub fn apply_tray_presentation(app: &AppHandle, presentation: &TrayPresentation) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };

    let state = app.try_state::<AppState>();
    let icon_key = (presentation.tone, presentation.progress_pct);
    let should_render_icon = state
        .as_ref()
        .map(|s| s.mark_tray_icon_if_changed(icon_key))
        .unwrap_or(true);

    if should_render_icon {
        let rendered = render_tray_icon(presentation.tone, presentation.progress_pct);
        let icon = Image::new_owned(rendered.rgba, rendered.width, rendered.height);
        let _ = tray.set_icon(Some(icon));
        // Never display verbose text beside the minimal LED + pill progress bar.
        let _ = tray.set_title(None::<&str>);
    }

    let should_update_tooltip = state
        .as_ref()
        .map(|s| s.mark_tray_tooltip_if_changed(&presentation.tooltip))
        .unwrap_or(true);

    if should_update_tooltip {
        let _ = tray.set_tooltip(Some(&presentation.tooltip));
    }
}

fn handle_menu_event(app: &AppHandle, id: &str) {
    match id {
        MENU_OPEN_MAIN => {
            let _ = popover::show_main_window(app);
        }
        MENU_TOGGLE_POPOVER => {
            let _ = popover::toggle_popover(app, None);
        }
        MENU_START_DEMO => {
            let state = app.state::<AppState>();
            let url = format!("{}{ROUTE_DEMO_START}", state.daemon_url);
            let client = state.http.clone();
            tauri::async_runtime::spawn(async move {
                let _ = client.post(url).json(&serde_json::json!({})).send().await;
            });
            let _ = popover::show_main_window(app);
        }
        MENU_DISCOVER => {
            let state = app.state::<AppState>();
            let url = format!("{}{ROUTE_DISCOVER}", state.daemon_url);
            let client = state.http.clone();
            tauri::async_runtime::spawn(async move {
                let _ = client.post(url).json(&serde_json::json!({})).send().await;
            });
            let _ = popover::show_main_window(app);
            let _ = app.emit("testdometer://open-discover", serde_json::json!({}));
        }
        MENU_STOP_IDLE => {
            let state = app.state::<AppState>();
            let url = format!("{}{ROUTE_ACTION_STOP_IDLE}", state.daemon_url);
            let client = state.http.clone();
            tauri::async_runtime::spawn(async move {
                let _ = client.post(url).json(&serde_json::json!({})).send().await;
            });
        }
        MENU_QUIT => {
            if let Some(daemon) = app.try_state::<DaemonManager>() {
                daemon.shutdown();
            }
            app.exit(0);
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{ActiveSuite, IdleGraceState, RunCounts};

    fn base_run(phase: RunPhase) -> RunSnapshot {
        RunSnapshot {
            run_id: "run-1".to_string(),
            project: "checkout".to_string(),
            phase,
            counts: RunCounts {
                total: 28,
                completed: 14,
                passed: 14,
                failed: 0,
                skipped: 0,
                stalled: 0,
                running: 4,
                not_verified: None,
            },
            elapsed_ms: 102_000,
            ..Default::default()
        }
    }

    #[test]
    fn formats_offline_and_standby_as_slate_zero_percent() {
        let empty = DaemonOverview::default();
        let offline = format_tray_presentation(&empty, false);
        assert_eq!(offline.tone, TrayTone::Slate);
        assert_eq!(offline.progress_pct, 0);
        assert_eq!(offline.title, "○ Offline");
        assert!(offline.tooltip.contains("Waiting for local daemon"));

        let idle = format_tray_presentation(&empty, true);
        assert_eq!(idle.tone, TrayTone::Slate);
        assert_eq!(idle.progress_pct, 0);
        assert_eq!(idle.title, "✓ Idle");
        assert!(idle.tooltip.contains("Standby"));
    }

    #[test]
    fn formats_active_running_as_blue_with_proportional_progress_and_rich_tooltip() {
        let overview = DaemonOverview {
            active_runs: vec![base_run(RunPhase::Running)],
            ..Default::default()
        };
        let pres = format_tray_presentation(&overview, true);
        assert_eq!(pres.tone, TrayTone::Blue);
        assert_eq!(pres.progress_pct, 50);
        assert_eq!(pres.title, "● 14/28 · 1m42s");
        assert!(pres.tooltip.contains("50% (14/28)"));
        assert!(pres.tooltip.contains("1m42s"));
    }

    #[test]
    fn formats_preparing_when_total_not_known_yet() {
        let mut run = base_run(RunPhase::Preparing);
        run.counts.total = 0;
        run.counts.completed = 0;
        run.elapsed_ms = 12_000;
        let overview = DaemonOverview {
            active_runs: vec![run],
            ..Default::default()
        };
        let pres = format_tray_presentation(&overview, true);
        assert_eq!(pres.tone, TrayTone::Blue);
        assert_eq!(pres.progress_pct, 0);
        assert_eq!(pres.title, "● Preparing · 12s");
        assert!(pres.tooltip.contains("Preparing"));
    }

    #[test]
    fn maps_stall_warning_to_yellow_and_confirmed_stall_to_red() {
        let mut warn_run = base_run(RunPhase::Running);
        warn_run.active_suites.push(ActiveSuite {
            id: "s1".into(),
            name: "slow.e2e.ts".into(),
            lane: "lane-1".into(),
            status: SuiteStatus::StallWarning,
            ..Default::default()
        });
        let warn_pres = format_tray_presentation(
            &DaemonOverview {
                active_runs: vec![warn_run],
                ..Default::default()
            },
            true,
        );
        assert_eq!(warn_pres.tone, TrayTone::Yellow);
        assert_eq!(warn_pres.progress_pct, 50);
        assert!(warn_pres.tooltip.contains("stall warning"));

        let mut stalled_run = base_run(RunPhase::Running);
        stalled_run.counts.stalled = 1;
        stalled_run.active_suites.push(ActiveSuite {
            id: "s1".into(),
            name: "hung.e2e.ts".into(),
            lane: "lane-1".into(),
            status: SuiteStatus::Stalled,
            ..Default::default()
        });
        let stalled_pres = format_tray_presentation(
            &DaemonOverview {
                active_runs: vec![stalled_run],
                ..Default::default()
            },
            true,
        );
        assert_eq!(stalled_pres.tone, TrayTone::Red);
        assert_eq!(stalled_pres.progress_pct, 50);
        assert!(stalled_pres.tooltip.contains("stalled"));
    }

    #[test]
    fn maps_idle_grace_and_aborted_to_yellow_and_passed_to_green_100_pct() {
        let mut idle_run = base_run(RunPhase::IdleGrace);
        idle_run.idle_grace = Some(IdleGraceState {
            active: true,
            remaining_sec: 1080,
            total_sec: 1200,
            expires_at: None,
        });
        let idle_pres = format_tray_presentation(
            &DaemonOverview {
                active_runs: vec![idle_run],
                ..Default::default()
            },
            true,
        );
        assert_eq!(idle_pres.tone, TrayTone::Yellow);
        assert_eq!(idle_pres.progress_pct, 90);
        assert_eq!(idle_pres.title, "⏳ Idle 18m");

        let mut aborted = base_run(RunPhase::Aborted);
        aborted.counts.completed = 7;
        let aborted_pres = format_tray_presentation(
            &DaemonOverview {
                recent_runs: vec![aborted],
                ..Default::default()
            },
            true,
        );
        assert_eq!(aborted_pres.tone, TrayTone::Yellow);
        assert_eq!(aborted_pres.progress_pct, 25);

        let mut passed = base_run(RunPhase::Passed);
        passed.counts.completed = 28;
        passed.counts.passed = 28;
        let passed_pres = format_tray_presentation(
            &DaemonOverview {
                recent_runs: vec![passed],
                ..Default::default()
            },
            true,
        );
        assert_eq!(passed_pres.tone, TrayTone::Green);
        assert_eq!(passed_pres.progress_pct, 100);
        assert!(passed_pres.tooltip.contains("all passed"));
    }

    #[test]
    fn maps_active_or_recent_failure_to_red() {
        let mut active_fail = base_run(RunPhase::Running);
        active_fail.counts.failed = 1;
        let active_pres = format_tray_presentation(
            &DaemonOverview {
                active_runs: vec![active_fail],
                ..Default::default()
            },
            true,
        );
        assert_eq!(active_pres.tone, TrayTone::Red);
        assert_eq!(active_pres.progress_pct, 50);

        let mut failed = base_run(RunPhase::Failed);
        failed.counts.failed = 2;
        let recent_pres = format_tray_presentation(
            &DaemonOverview {
                recent_runs: vec![failed],
                ..Default::default()
            },
            true,
        );
        assert_eq!(recent_pres.tone, TrayTone::Red);
        assert_eq!(recent_pres.title, "✕ 2 Failed");
    }

    #[test]
    fn app_state_caches_tray_icon_key_and_tooltip() {
        let state = AppState::new("http://127.0.0.1:47890".to_string());
        assert!(state.mark_tray_icon_if_changed((TrayTone::Blue, 40)));
        assert!(!state.mark_tray_icon_if_changed((TrayTone::Blue, 40)));
        assert!(state.mark_tray_icon_if_changed((TrayTone::Blue, 41)));
        assert!(state.mark_tray_icon_if_changed((TrayTone::Red, 41)));

        assert!(state.mark_tray_tooltip_if_changed("Testdometer — Running 40%"));
        assert!(!state.mark_tray_tooltip_if_changed("Testdometer — Running 40%"));
        assert!(state.mark_tray_tooltip_if_changed("Testdometer — Running 41%"));
    }
}
