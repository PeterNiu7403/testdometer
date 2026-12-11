use std::time::Duration;

use futures_util::StreamExt;
use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_notification::NotificationExt;

use crate::{
    daemon::DaemonManager,
    notifications::NotificationTracker,
    tray::{apply_tray_presentation, format_tray_presentation},
    types::{DaemonOverview, HostHealth, RunSnapshot, ROUTE_OVERVIEW, ROUTE_STREAM},
    AppState,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SseFrame {
    pub event: Option<String>,
    pub data: String,
}

/// Incremental SSE chunk parser handling LF/CRLF, comments, named events, multi-line data,
/// and raw byte buffering so multi-byte UTF-8 characters split across network chunks never corrupt.
#[derive(Debug, Default)]
pub struct SseParser {
    buffer: Vec<u8>,
    current_event: Option<String>,
    data_lines: Vec<String>,
}

impl SseParser {
    pub fn push_chunk(&mut self, chunk: &str) -> Vec<SseFrame> {
        self.push_bytes(chunk.as_bytes())
    }

    pub fn push_bytes(&mut self, chunk: &[u8]) -> Vec<SseFrame> {
        self.buffer.extend_from_slice(chunk);
        let mut frames = Vec::new();

        while let Some(newline_idx) = self.buffer.iter().position(|&b| b == b'\n') {
            let line_end = if newline_idx > 0 && self.buffer[newline_idx - 1] == b'\r' {
                newline_idx - 1
            } else {
                newline_idx
            };
            let line = String::from_utf8_lossy(&self.buffer[..line_end]).into_owned();
            self.buffer.drain(..=newline_idx);

            if line.is_empty() {
                if !self.data_lines.is_empty() {
                    frames.push(SseFrame {
                        event: self.current_event.take(),
                        data: self.data_lines.join("\n"),
                    });
                    self.data_lines.clear();
                } else {
                    self.current_event = None;
                }
                continue;
            }

            if line.starts_with(':') {
                continue;
            }

            if let Some(rest) = line.strip_prefix("event:") {
                self.current_event = Some(rest.trim().to_string());
            } else if let Some(rest) = line.strip_prefix("data:") {
                let value = rest.strip_prefix(' ').unwrap_or(rest);
                self.data_lines.push(value.to_string());
            }
        }

        frames
    }
}

#[derive(Debug)]
pub enum StreamUpdate {
    Overview(Box<DaemonOverview>),
    RunUpdated(Box<RunSnapshot>),
    HostHealth(HostHealth),
    Ping,
}

#[derive(Debug, Deserialize)]
struct EnvelopeProbe {
    #[serde(rename = "type")]
    kind: String,
    data: serde_json::Value,
}

/// Decodes either a wrapped `StreamEnvelope` JSON (`{ "type": "...", "data": ... }`)
/// or a raw payload keyed by the SSE `event:` header.
pub fn decode_stream_frame(frame: &SseFrame) -> Option<StreamUpdate> {
    let trimmed = frame.data.trim();
    if trimmed.is_empty() {
        return None;
    }

    if let Ok(env) = serde_json::from_str::<EnvelopeProbe>(trimmed) {
        return decode_typed_payload(&env.kind, env.data);
    }

    if let Some(event_name) = frame.event.as_deref() {
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) {
            return decode_typed_payload(event_name, value);
        }
    }

    None
}

fn decode_typed_payload(kind: &str, data: serde_json::Value) -> Option<StreamUpdate> {
    match kind {
        "overview" => serde_json::from_value::<DaemonOverview>(data)
            .ok()
            .map(|o| StreamUpdate::Overview(Box::new(o))),
        "run_updated" => serde_json::from_value::<RunSnapshot>(data)
            .ok()
            .map(|r| StreamUpdate::RunUpdated(Box::new(r))),
        "host_health" => serde_json::from_value::<HostHealth>(data)
            .ok()
            .map(StreamUpdate::HostHealth),
        "ping" | "heartbeat" => Some(StreamUpdate::Ping),
        _ => None,
    }
}

/// Applies an incremental stream update into the local `DaemonOverview` mirror.
/// Returns `true` when tray/notifications should be re-evaluated.
pub fn apply_stream_update(overview: &mut DaemonOverview, update: StreamUpdate) -> bool {
    match update {
        StreamUpdate::Overview(next) => {
            *overview = *next;
            true
        }
        StreamUpdate::RunUpdated(run) => {
            let run = *run;
            overview.active_runs.retain(|r| r.run_id != run.run_id);
            overview.recent_runs.retain(|r| r.run_id != run.run_id);
            if run.phase.is_terminal() {
                overview.recent_runs.insert(0, run);
                overview.recent_runs.truncate(25);
            } else {
                overview.active_runs.insert(0, run);
            }
            true
        }
        StreamUpdate::HostHealth(health) => {
            overview.host_health = Some(health);
            false
        }
        StreamUpdate::Ping => false,
    }
}

const MAX_STARTUP_SPAWN_ATTEMPTS: u32 = 3;
const STARTUP_RETRY_BACKOFFS_MS: [u64; 3] = [600, 1500, 3000];
const MAX_OUTAGE_RECOVERY_ATTEMPTS: u32 = 3;

/// Tracks bounded daemon spawn retry attempts across an outage and resets once healthy.
#[derive(Debug, Clone)]
pub struct SpawnRetryBudget {
    attempts: u32,
    max_attempts: u32,
}

impl SpawnRetryBudget {
    pub fn new(max_attempts: u32) -> Self {
        Self {
            attempts: 0,
            max_attempts,
        }
    }

    pub fn can_attempt(&self) -> bool {
        self.attempts < self.max_attempts
    }

    pub fn record_attempt(&mut self) -> u32 {
        self.attempts = self.attempts.saturating_add(1);
        self.attempts
    }

    pub fn reset(&mut self) {
        self.attempts = 0;
    }

    pub fn attempts(&self) -> u32 {
        self.attempts
    }
}

pub fn spawn_monitor(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut tracker = NotificationTracker::new();
        let mut current = DaemonOverview::default();
        let mut backoff_ms: u64 = 1000;

        let daemon_url = {
            let state = app.state::<AppState>();
            state.daemon_url.clone()
        };
        let client = {
            let state = app.state::<AppState>();
            state.http.clone()
        };

        // Initial boot health probe with bounded startup retries if daemon is not yet reachable.
        if !DaemonManager::is_healthy(&client, &daemon_url).await {
            if let Some(daemon) = app.try_state::<DaemonManager>() {
                let mut startup_budget = SpawnRetryBudget::new(MAX_STARTUP_SPAWN_ATTEMPTS);
                while startup_budget.can_attempt() {
                    let attempt_idx = startup_budget.attempts() as usize;
                    startup_budget.record_attempt();
                    if daemon.ensure_running(&client).await {
                        break;
                    }
                    publish_state(&app, &current, false, &mut tracker);
                    if !startup_budget.can_attempt() {
                        break;
                    }
                    let delay_ms = STARTUP_RETRY_BACKOFFS_MS
                        .get(attempt_idx)
                        .copied()
                        .unwrap_or(3000);
                    tokio::time::sleep(Duration::from_millis(delay_ms)).await;
                    if DaemonManager::is_healthy(&client, &daemon_url).await {
                        break;
                    }
                }
            }
        }

        let mut recovery_budget = SpawnRetryBudget::new(MAX_OUTAGE_RECOVERY_ATTEMPTS);

        loop {
            // 1. Hydrate via /api/v1/overview
            match fetch_overview(&client, &daemon_url).await {
                Ok(overview) => {
                    backoff_ms = 1000;
                    recovery_budget.reset();
                    current = overview;
                    publish_state(&app, &current, true, &mut tracker);
                }
                Err(_) => {
                    publish_state(&app, &current, false, &mut tracker);

                    if recovery_budget.can_attempt() {
                        if let Some(daemon) = app.try_state::<DaemonManager>() {
                            if !DaemonManager::is_healthy(&client, &daemon_url).await {
                                recovery_budget.record_attempt();
                                if daemon.ensure_running(&client).await {
                                    backoff_ms = 1000;
                                    continue;
                                }
                            }
                        }
                    }

                    tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                    backoff_ms = (backoff_ms * 2).min(4000);
                    continue;
                }
            }

            // 2. Stream live events via /api/v1/stream
            let stream_url = format!("{daemon_url}{ROUTE_STREAM}");
            let response = match client
                .get(&stream_url)
                .header("Accept", "text/event-stream")
                .send()
                .await
            {
                Ok(resp) if resp.status().is_success() => resp,
                _ => {
                    tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                    backoff_ms = (backoff_ms * 2).min(4000);
                    continue;
                }
            };

            let mut parser = SseParser::default();
            let mut bytes_stream = response.bytes_stream();

            while let Some(chunk_res) = bytes_stream.next().await {
                match chunk_res {
                    Ok(bytes) => {
                        for frame in parser.push_bytes(&bytes) {
                            if let Some(update) = decode_stream_frame(&frame) {
                                if apply_stream_update(&mut current, update) {
                                    publish_state(&app, &current, true, &mut tracker);
                                }
                            }
                        }
                    }
                    Err(_) => break,
                }
            }

            tokio::time::sleep(Duration::from_millis(1200)).await;
        }
    });
}

async fn fetch_overview(client: &reqwest::Client, daemon_url: &str) -> Result<DaemonOverview, reqwest::Error> {
    let url = format!("{daemon_url}{ROUTE_OVERVIEW}");
    client
        .get(url)
        .timeout(Duration::from_secs(3))
        .send()
        .await?
        .error_for_status()?
        .json::<DaemonOverview>()
        .await
}

fn publish_state(
    app: &AppHandle,
    overview: &DaemonOverview,
    daemon_online: bool,
    tracker: &mut NotificationTracker,
) {
    let presentation = format_tray_presentation(overview, daemon_online);
    apply_tray_presentation(app, &presentation);

    if let Some(state) = app.try_state::<AppState>() {
        state.update_runtime(daemon_online, presentation.title.clone(), overview.active_runs.len());
    }

    if daemon_online {
        let _ = app.emit("testdometer://overview", overview);
        for notif in tracker.evaluate(overview) {
            let _ = app
                .notification()
                .builder()
                .title(&notif.title)
                .body(&notif.body)
                .show();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::RunPhase;

    #[test]
    fn parses_split_sse_chunks_and_named_events() {
        let mut parser = SseParser::default();
        assert!(parser.push_chunk(": keepalive\n").is_empty());
        assert!(parser.push_chunk("event: ping\ndata: {\"at\":").is_empty());
        let frames = parser.push_chunk("\"2026-12-11T00:00:00Z\"}\r\n\r\n");
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].event.as_deref(), Some("ping"));
        assert!(matches!(decode_stream_frame(&frames[0]), Some(StreamUpdate::Ping)));
    }

    #[test]
    fn decodes_stream_envelope_and_updates_overview_state() {
        let frame = SseFrame {
            event: Some("run_updated".to_string()),
            data: serde_json::json!({
                "type": "run_updated",
                "data": {
                    "runId": "r-1",
                    "project": "web",
                    "phase": "running",
                    "counts": { "total": 10, "completed": 3, "passed": 3, "failed": 0, "skipped": 0, "stalled": 0, "running": 2 }
                }
            })
            .to_string(),
        };

        let update = decode_stream_frame(&frame).expect("should decode envelope");
        let mut overview = DaemonOverview::default();
        assert!(apply_stream_update(&mut overview, update));
        assert_eq!(overview.active_runs.len(), 1);
        assert_eq!(overview.active_runs[0].run_id, "r-1");

        // Transition to terminal moves run from active_runs -> recent_runs
        let finished = StreamUpdate::RunUpdated(Box::new(RunSnapshot {
            run_id: "r-1".into(),
            project: "web".into(),
            phase: RunPhase::Passed,
            ..Default::default()
        }));
        assert!(apply_stream_update(&mut overview, finished));
        assert!(overview.active_runs.is_empty());
        assert_eq!(overview.recent_runs.len(), 1);
        assert_eq!(overview.recent_runs[0].phase, RunPhase::Passed);
    }

    #[test]
    fn parses_split_multibyte_utf8_bytes_across_sse_chunks_without_corruption() {
        let mut parser = SseParser::default();
        let payload = "event: run_updated\ndata: {\"project\":\"测试仪表盘🚀\"}\n\n".as_bytes();
        // Split right in the middle of the 3-byte CJK character '测' (0xE6 0xB5 0x8B)
        // and the 4-byte emoji '🚀' (0xF0 0x9F 0x9A 0x80).
        let cjk_start = payload
            .windows(3)
            .position(|w| w == "测".as_bytes())
            .expect("cjk bytes present");
        let emoji_start = payload
            .windows(4)
            .position(|w| w == "🚀".as_bytes())
            .expect("emoji bytes present");

        assert!(parser.push_bytes(&payload[..cjk_start + 1]).is_empty());
        assert!(parser
            .push_bytes(&payload[cjk_start + 1..emoji_start + 2])
            .is_empty());
        let frames = parser.push_bytes(&payload[emoji_start + 2..]);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0].event.as_deref(), Some("run_updated"));
        assert_eq!(frames[0].data, "{\"project\":\"测试仪表盘🚀\"}");
    }

    #[test]
    fn spawn_retry_budget_enforces_bound_and_resets_after_recovery() {
        let mut budget = SpawnRetryBudget::new(3);
        assert!(budget.can_attempt());
        assert_eq!(budget.record_attempt(), 1);
        assert_eq!(budget.record_attempt(), 2);
        assert!(budget.can_attempt());
        assert_eq!(budget.record_attempt(), 3);
        assert!(!budget.can_attempt());

        budget.reset();
        assert_eq!(budget.attempts(), 0);
        assert!(budget.can_attempt());
    }
}
