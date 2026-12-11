use std::{
    collections::{HashSet, VecDeque},
    hash::Hash,
};

use crate::types::{DaemonOverview, RunPhase, RunSnapshot, SuiteStatus};

pub const IDLE_GRACE_WARN_THRESHOLD_SEC: u64 = 120;
pub const MAX_DEDUP_ENTRIES: usize = 500;

/// Fixed-capacity FIFO deduplication set preventing unbounded memory growth over long uptime.
#[derive(Debug)]
struct BoundedSet<T> {
    cap: usize,
    set: HashSet<T>,
    order: VecDeque<T>,
}

impl<T: Eq + Hash + Clone> BoundedSet<T> {
    fn new(cap: usize) -> Self {
        Self {
            cap: cap.max(1),
            set: HashSet::new(),
            order: VecDeque::new(),
        }
    }

    fn insert(&mut self, value: T) -> bool {
        if self.set.contains(&value) {
            return false;
        }
        while self.order.len() >= self.cap {
            if let Some(oldest) = self.order.pop_front() {
                self.set.remove(&oldest);
            }
        }
        self.set.insert(value.clone());
        self.order.push_back(value);
        true
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.set.len()
    }
}

impl<T: Eq + Hash + Clone> Default for BoundedSet<T> {
    fn default() -> Self {
        Self::new(MAX_DEDUP_ENTRIES)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NotificationEvent {
    pub title: String,
    pub body: String,
}

/// High-signal notification state machine.
///
/// Emits notifications ONLY for:
/// 1. First failure in a run (once per `run_id`)
/// 2. Stall warning or confirmed stall timeout (once per `(run_id, suite_id, kind)`)
/// 3. Run completion (`passed` | `failed` | `aborted`, once per `run_id`)
/// 4. Idle-grace countdown <= 2 minutes warning (once per `run_id`)
///
/// The initial hydration snapshot seeds historical runs so app startup does not
/// emit stale notifications for already-completed past runs.
#[derive(Debug, Default)]
pub struct NotificationTracker {
    initialized: bool,
    seen_first_failure: BoundedSet<String>,
    seen_stalls: BoundedSet<(String, String, &'static str)>,
    seen_completed: BoundedSet<String>,
    seen_idle_warn: BoundedSet<String>,
}

impl NotificationTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn evaluate(&mut self, overview: &DaemonOverview) -> Vec<NotificationEvent> {
        if !self.initialized {
            self.seed_baseline(overview);
            self.initialized = true;
            return Vec::new();
        }

        let mut events = Vec::new();
        for run in overview.active_runs.iter().chain(overview.recent_runs.iter()) {
            self.evaluate_run(run, &mut events);
        }
        events
    }

    fn seed_baseline(&mut self, overview: &DaemonOverview) {
        for run in overview.active_runs.iter().chain(overview.recent_runs.iter()) {
            if run.phase.is_terminal() {
                self.seen_completed.insert(run.run_id.clone());
            }
            if run.counts.failed > 0 || !run.recent_failures.is_empty() {
                self.seen_first_failure.insert(run.run_id.clone());
            }
            for suite in &run.active_suites {
                if suite.status == SuiteStatus::StallWarning {
                    self.seen_stalls
                        .insert((run.run_id.clone(), suite.id.clone(), "warning"));
                } else if suite.status == SuiteStatus::Stalled {
                    self.seen_stalls
                        .insert((run.run_id.clone(), suite.id.clone(), "stalled"));
                }
            }
            if let Some(idle) = &run.idle_grace {
                if idle.active && idle.remaining_sec > 0 && idle.remaining_sec <= IDLE_GRACE_WARN_THRESHOLD_SEC {
                    self.seen_idle_warn.insert(run.run_id.clone());
                }
            }
        }
    }

    fn evaluate_run(&mut self, run: &RunSnapshot, out: &mut Vec<NotificationEvent>) {
        // 1. First failure in a run (only while active or before completion notification if new)
        let has_failure = run.counts.failed > 0 || !run.recent_failures.is_empty();
        if has_failure && !run.phase.is_terminal() && self.seen_first_failure.insert(run.run_id.clone())
        {
            let detail = run
                .recent_failures
                .first()
                .map(|f| {
                    if f.message.is_empty() {
                        f.suite_name.clone()
                    } else {
                        format!("{}: {}", f.suite_name, truncate(&f.message, 90))
                    }
                })
                .unwrap_or_else(|| format!("{} failed suite(s)", run.counts.failed.max(1)));

            out.push(NotificationEvent {
                title: format!("First Failure · {}", run.project),
                body: detail,
            });
        }

        // 2. Stall warning / timeout per active suite
        for suite in &run.active_suites {
            match suite.status {
                SuiteStatus::StallWarning => {
                    let key = (run.run_id.clone(), suite.id.clone(), "warning");
                    if self.seen_stalls.insert(key) {
                        out.push(NotificationEvent {
                            title: format!("Stall Warning · {}", run.project),
                            body: format!("{} ({}) has gone silent.", suite.name, suite.lane),
                        });
                    }
                }
                SuiteStatus::Stalled => {
                    let key = (run.run_id.clone(), suite.id.clone(), "stalled");
                    if self.seen_stalls.insert(key) {
                        out.push(NotificationEvent {
                            title: format!("Suite Stalled · {}", run.project),
                            body: format!("{} ({}) exceeded stall timeout.", suite.name, suite.lane),
                        });
                    }
                }
                _ => {}
            }
        }

        // 3. Run completion (passed / failed / aborted)
        if run.phase.is_terminal() && self.seen_completed.insert(run.run_id.clone()) {
            let (title, body) = match run.phase {
                RunPhase::Passed => (
                    format!("Run Passed · {}", run.project),
                    format!(
                        "{}/{} suites passed ({})",
                        run.counts.passed,
                        run.counts.total.max(run.counts.completed),
                        format_elapsed_words(run.elapsed_ms)
                    ),
                ),
                RunPhase::Failed => (
                    format!("Run Failed · {}", run.project),
                    format!(
                        "{} failed, {} passed of {}",
                        run.counts.failed.max(run.recent_failures.len() as u32),
                        run.counts.passed,
                        run.counts.total.max(run.counts.completed)
                    ),
                ),
                RunPhase::Aborted => (
                    format!("Run Aborted · {}", run.project),
                    if run.phase_detail.is_empty() {
                        "Test run was aborted.".to_string()
                    } else {
                        truncate(&run.phase_detail, 100)
                    },
                ),
                _ => unreachable!(),
            };
            out.push(NotificationEvent { title, body });
        }

        // 4. Idle-grace countdown warning (< 2 minutes remaining)
        if let Some(idle) = &run.idle_grace {
            if idle.active
                && idle.remaining_sec > 0
                && idle.remaining_sec <= IDLE_GRACE_WARN_THRESHOLD_SEC
                && self.seen_idle_warn.insert(run.run_id.clone())
            {
                let mins = idle.remaining_sec / 60;
                let secs = idle.remaining_sec % 60;
                let time_str = if mins > 0 {
                    format!("{mins}m{secs:02}s")
                } else {
                    format!("{secs}s")
                };
                out.push(NotificationEvent {
                    title: format!("Idle Grace Ending · {}", run.project),
                    body: format!("Local test stack shuts down in {time_str} unless reused."),
                });
            }
        }
    }
}

fn format_elapsed_words(elapsed_ms: u64) -> String {
    let total_sec = elapsed_ms / 1000;
    if total_sec < 60 {
        format!("{total_sec}s")
    } else {
        format!("{}m{:02}s", total_sec / 60, total_sec % 60)
    }
}

fn truncate(s: &str, max_chars: usize) -> String {
    let mut chars = s.chars();
    let collected: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{collected}…")
    } else {
        collected
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{ActiveSuite, FailureRecord, IdleGraceState, RunCounts};

    fn make_run(id: &str, phase: RunPhase) -> RunSnapshot {
        RunSnapshot {
            run_id: id.to_string(),
            project: "demo-app".to_string(),
            phase,
            counts: RunCounts {
                total: 10,
                completed: 4,
                passed: 4,
                failed: 0,
                skipped: 0,
                stalled: 0,
                running: 2,
                not_verified: None,
            },
            elapsed_ms: 42_000,
            ..Default::default()
        }
    }

    #[test]
    fn suppresses_stale_notifications_on_initial_hydration() {
        let mut tracker = NotificationTracker::new();
        let initial = DaemonOverview {
            recent_runs: vec![make_run("old-1", RunPhase::Failed)],
            ..Default::default()
        };

        assert!(tracker.evaluate(&initial).is_empty());
        // Second identical evaluation stays silent
        assert!(tracker.evaluate(&initial).is_empty());
    }

    #[test]
    fn fires_first_failure_once_per_run() {
        let mut tracker = NotificationTracker::new();
        tracker.evaluate(&DaemonOverview::default());

        let mut run = make_run("run-1", RunPhase::Running);
        run.counts.failed = 1;
        run.recent_failures.push(FailureRecord {
            suite_id: "s1".into(),
            suite_name: "auth.spec.ts".into(),
            message: "Expected 200 got 401".into(),
            ..Default::default()
        });

        let overview = DaemonOverview {
            active_runs: vec![run.clone()],
            ..Default::default()
        };
        let first = tracker.evaluate(&overview);
        assert_eq!(first.len(), 1);
        assert!(first[0].title.contains("First Failure"));
        assert!(first[0].body.contains("auth.spec.ts"));

        // Second failure in same run must not re-fire
        run.counts.failed = 2;
        let second = tracker.evaluate(&DaemonOverview {
            active_runs: vec![run],
            ..Default::default()
        });
        assert!(second.is_empty());
    }

    #[test]
    fn fires_stall_warning_and_stalled_once_each_per_suite() {
        let mut tracker = NotificationTracker::new();
        tracker.evaluate(&DaemonOverview::default());

        let mut run = make_run("run-2", RunPhase::Running);
        run.active_suites.push(ActiveSuite {
            id: "suite-e2e".into(),
            name: "checkout.e2e.ts".into(),
            lane: "lane-2".into(),
            status: SuiteStatus::StallWarning,
            ..Default::default()
        });

        let warn_events = tracker.evaluate(&DaemonOverview {
            active_runs: vec![run.clone()],
            ..Default::default()
        });
        assert_eq!(warn_events.len(), 1);
        assert!(warn_events[0].title.contains("Stall Warning"));

        // Repeated warning stays deduped
        assert!(tracker
            .evaluate(&DaemonOverview {
                active_runs: vec![run.clone()],
                ..Default::default()
            })
            .is_empty());

        // Escalation to Stalled fires once
        run.active_suites[0].status = SuiteStatus::Stalled;
        let stalled_events = tracker.evaluate(&DaemonOverview {
            active_runs: vec![run.clone()],
            ..Default::default()
        });
        assert_eq!(stalled_events.len(), 1);
        assert!(stalled_events[0].title.contains("Suite Stalled"));

        assert!(tracker
            .evaluate(&DaemonOverview {
                active_runs: vec![run],
                ..Default::default()
            })
            .is_empty());
    }

    #[test]
    fn fires_completion_and_idle_grace_threshold_once() {
        let mut tracker = NotificationTracker::new();
        tracker.evaluate(&DaemonOverview::default());

        // Idle grace at 5 minutes should NOT notify yet
        let mut idle_run = make_run("run-3", RunPhase::IdleGrace);
        idle_run.idle_grace = Some(IdleGraceState {
            active: true,
            remaining_sec: 300,
            total_sec: 1200,
            expires_at: None,
        });
        assert!(tracker
            .evaluate(&DaemonOverview {
                active_runs: vec![idle_run.clone()],
                ..Default::default()
            })
            .is_empty());

        // Dropping under 120s notifies once
        idle_run.idle_grace.as_mut().unwrap().remaining_sec = 95;
        let warn = tracker.evaluate(&DaemonOverview {
            active_runs: vec![idle_run.clone()],
            ..Default::default()
        });
        assert_eq!(warn.len(), 1);
        assert!(warn[0].title.contains("Idle Grace Ending"));
        assert!(warn[0].body.contains("1m35s"));

        // Further countdown stays deduped
        idle_run.idle_grace.as_mut().unwrap().remaining_sec = 40;
        assert!(tracker
            .evaluate(&DaemonOverview {
                active_runs: vec![idle_run],
                ..Default::default()
            })
            .is_empty());

        // Completion notifies once
        let done = make_run("run-4", RunPhase::Passed);
        let done_events = tracker.evaluate(&DaemonOverview {
            recent_runs: vec![done.clone()],
            ..Default::default()
        });
        assert_eq!(done_events.len(), 1);
        assert!(done_events[0].title.contains("Run Passed"));

        assert!(tracker
            .evaluate(&DaemonOverview {
                recent_runs: vec![done],
                ..Default::default()
            })
            .is_empty());
    }

    #[test]
    fn caps_dedup_sets_at_max_entries_over_long_uptime() {
        let mut tracker = NotificationTracker::new();
        tracker.evaluate(&DaemonOverview::default());

        for i in 0..(MAX_DEDUP_ENTRIES + 120) {
            let mut active = make_run(&format!("active-{i}"), RunPhase::Running);
            active.counts.failed = 1;
            active.active_suites.push(ActiveSuite {
                id: format!("suite-{i}"),
                name: "slow.spec.ts".into(),
                lane: "lane-1".into(),
                status: SuiteStatus::StallWarning,
                ..Default::default()
            });
            active.idle_grace = Some(IdleGraceState {
                active: true,
                remaining_sec: 30,
                total_sec: 1200,
                expires_at: None,
            });
            let done = make_run(&format!("done-{i}"), RunPhase::Passed);

            let events = tracker.evaluate(&DaemonOverview {
                active_runs: vec![active],
                recent_runs: vec![done],
                ..Default::default()
            });
            assert!(!events.is_empty());
        }

        assert_eq!(tracker.seen_first_failure.len(), MAX_DEDUP_ENTRIES);
        assert_eq!(tracker.seen_stalls.len(), MAX_DEDUP_ENTRIES);
        assert_eq!(tracker.seen_completed.len(), MAX_DEDUP_ENTRIES);
        assert_eq!(tracker.seen_idle_warn.len(), MAX_DEDUP_ENTRIES);

        // Most recent run remains deduplicated and does not re-fire.
        let latest_id = format!("done-{}", MAX_DEDUP_ENTRIES + 119);
        assert!(tracker
            .evaluate(&DaemonOverview {
                recent_runs: vec![make_run(&latest_id, RunPhase::Passed)],
                ..Default::default()
            })
            .is_empty());
    }
}
