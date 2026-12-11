use serde::{Deserialize, Serialize};

pub const DEFAULT_DAEMON_HOST: &str = "127.0.0.1";
pub const DEFAULT_DAEMON_PORT: u16 = 47890;
pub const DEFAULT_DAEMON_URL: &str = "http://127.0.0.1:47890";

pub const ROUTE_HEALTH: &str = "/api/v1/health";
pub const ROUTE_OVERVIEW: &str = "/api/v1/overview";
pub const ROUTE_STREAM: &str = "/api/v1/stream";
pub const ROUTE_DISCOVER: &str = "/api/v1/discover";
pub const ROUTE_DEMO_START: &str = "/api/v1/demo/start";
pub const ROUTE_ACTION_STOP_IDLE: &str = "/api/v1/actions/stop-idle";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum RunPhase {
    #[default]
    Queued,
    Starting,
    Preparing,
    Running,
    Cleaning,
    IdleGrace,
    Passed,
    Failed,
    Aborted,
}

impl RunPhase {
    pub fn is_terminal(self) -> bool {
        matches!(self, Self::Passed | Self::Failed | Self::Aborted)
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Queued => "Queued",
            Self::Starting => "Starting",
            Self::Preparing => "Preparing",
            Self::Running => "Running",
            Self::Cleaning => "Cleaning",
            Self::IdleGrace => "Idle Grace",
            Self::Passed => "Passed",
            Self::Failed => "Failed",
            Self::Aborted => "Aborted",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum SuiteStatus {
    #[default]
    Queued,
    Running,
    Passed,
    Failed,
    Skipped,
    StallWarning,
    Stalled,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RunCounts {
    pub total: u32,
    pub completed: u32,
    pub passed: u32,
    pub failed: u32,
    pub skipped: u32,
    pub stalled: u32,
    pub running: u32,
    pub not_verified: Option<u32>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ActiveSuite {
    pub id: String,
    pub name: String,
    pub lane: String,
    pub worker: Option<String>,
    pub framework: Option<String>,
    pub started_at: String,
    pub duration_ms: u64,
    pub expected_duration_ms: Option<u64>,
    pub last_output_at: String,
    pub stall_warn_sec: Option<u64>,
    pub stall_timeout_sec: Option<u64>,
    pub status: SuiteStatus,
    pub progress: Option<f64>,
    pub last_activity: Option<String>,
    pub log_tail: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct FailureRecord {
    pub suite_id: String,
    pub suite_name: String,
    pub test_name: Option<String>,
    pub status: Option<String>,
    pub stalled: Option<bool>,
    pub message: String,
    pub rerun_command: Option<String>,
    pub file_path: Option<String>,
    pub occurred_at: String,
    pub agent_prompt_context: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RunAlert {
    pub id: String,
    pub seq: Option<u64>,
    #[serde(rename = "type")]
    pub kind: String,
    pub severity: String,
    pub suite_id: Option<String>,
    pub message: String,
    pub occurred_at: String,
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct IdleGraceState {
    pub active: bool,
    pub remaining_sec: u64,
    pub total_sec: u64,
    pub expires_at: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HostHealth {
    pub hostname: String,
    pub platform: String,
    pub arch: String,
    pub cpu_cores: u32,
    pub memory_total_mib: u64,
    pub memory_used_mib: Option<u64>,
    pub cpu_usage_pct: Option<f64>,
    pub load_avg_1m: Option<f64>,
    pub docker_running: Option<bool>,
    pub uptime_sec: Option<u64>,
    pub sampled_at: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RunSnapshot {
    pub schema_version: u32,
    pub run_id: String,
    pub project: String,
    pub source: String,
    pub service: Option<String>,
    pub framework: String,
    pub host: String,
    pub branch: Option<String>,
    pub git_sha: Option<String>,
    pub phase: RunPhase,
    pub phase_detail: String,
    pub started_at: String,
    pub updated_at: String,
    pub finished_at: Option<String>,
    pub exit_status: Option<i32>,
    pub pid: Option<u32>,
    pub pid_alive: bool,
    pub counts: RunCounts,
    pub estimated_total_ms: Option<u64>,
    pub elapsed_ms: u64,
    pub eta_ms: Option<u64>,
    pub active_suites: Vec<ActiveSuite>,
    pub recent_failures: Vec<FailureRecord>,
    pub alerts: Vec<RunAlert>,
    pub idle_grace: Option<IdleGraceState>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct DaemonOverview {
    pub version: String,
    pub daemon_url: String,
    pub active_runs: Vec<RunSnapshot>,
    pub recent_runs: Vec<RunSnapshot>,
    pub host_health: Option<HostHealth>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthResponse {
    pub ok: bool,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub active_runs: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopStatus {
    pub daemon_url: String,
    pub daemon_online: bool,
    pub daemon_spawned_by_desktop: bool,
    pub daemon_status: String,
    pub daemon_last_error: Option<String>,
    pub daemon_log_path: Option<String>,
    pub tray_title: String,
    pub active_runs: usize,
}

pub fn resolve_daemon_url() -> String {
    if let Ok(url) = std::env::var("TESTDOMETER_URL") {
        let trimmed = url.trim().trim_end_matches('/');
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    if let Ok(port) = std::env::var("TESTDOMETER_PORT") {
        if let Ok(parsed) = port.trim().parse::<u16>() {
            return format!("http://{DEFAULT_DAEMON_HOST}:{parsed}");
        }
    }
    DEFAULT_DAEMON_URL.to_string()
}
