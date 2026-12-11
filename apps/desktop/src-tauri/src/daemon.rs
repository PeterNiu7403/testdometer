use std::{
    collections::HashSet,
    ffi::{OsStr, OsString},
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::Mutex,
    time::{Duration, Instant},
};

use reqwest::Client;

use crate::types::{HealthResponse, ROUTE_HEALTH};

const HEALTH_POLL_ATTEMPTS: usize = 25;
const HEALTH_POLL_INTERVAL_MS: u64 = 200;
const GRACEFUL_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);
const GRACEFUL_SHUTDOWN_POLL_INTERVAL: Duration = Duration::from_millis(50);
pub const MIN_NODE_MAJOR: u64 = 20;

#[derive(Debug, Clone)]
pub struct DaemonStatusSnapshot {
    pub status: String,
    pub last_error: Option<String>,
    pub log_path: Option<String>,
}

impl Default for DaemonStatusSnapshot {
    fn default() -> Self {
        Self {
            status: "idle".to_string(),
            last_error: None,
            log_path: None,
        }
    }
}

pub struct DaemonManager {
    daemon_url: String,
    resource_dir: Mutex<Option<PathBuf>>,
    spawned_child: Mutex<Option<Child>>,
    spawn_state: Mutex<DaemonStatusSnapshot>,
    ensure_lock: tokio::sync::Mutex<()>,
}

impl DaemonManager {
    pub fn new(daemon_url: String) -> Self {
        Self {
            daemon_url,
            resource_dir: Mutex::new(None),
            spawned_child: Mutex::new(None),
            spawn_state: Mutex::new(DaemonStatusSnapshot::default()),
            ensure_lock: tokio::sync::Mutex::new(()),
        }
    }

    pub fn set_resource_dir(&self, dir: PathBuf) {
        if let Ok(mut guard) = self.resource_dir.lock() {
            *guard = Some(dir);
        }
    }

    pub fn daemon_url(&self) -> &str {
        &self.daemon_url
    }

    pub fn status_snapshot(&self) -> DaemonStatusSnapshot {
        self.spawn_state
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    fn update_status(&self, status: &str, last_error: Option<String>, log_path: Option<PathBuf>) {
        if let Ok(mut guard) = self.spawn_state.lock() {
            guard.status = status.to_string();
            guard.last_error = last_error;
            if let Some(path) = log_path {
                guard.log_path = Some(path.display().to_string());
            }
        }
    }

    fn current_resource_dir(&self) -> Option<PathBuf> {
        self.resource_dir.lock().ok().and_then(|g| g.clone())
    }

    pub fn is_spawned_by_desktop(&self) -> bool {
        let mut guard = match self.spawned_child.lock() {
            Ok(g) => g,
            Err(_) => return false,
        };
        if let Some(child) = guard.as_mut() {
            match child.try_wait() {
                Ok(None) => return true,
                _ => {
                    *guard = None;
                    return false;
                }
            }
        }
        false
    }

    fn poll_spawned_child_exit(&self) -> Option<String> {
        let mut guard = self.spawned_child.lock().ok()?;
        let child = guard.as_mut()?;
        match child.try_wait() {
            Ok(None) => None,
            Ok(Some(exit_status)) => {
                *guard = None;
                Some(format!("exited with {exit_status}"))
            }
            Err(err) => {
                *guard = None;
                Some(format!("wait failed: {err}"))
            }
        }
    }

    pub async fn is_healthy(client: &Client, daemon_url: &str) -> bool {
        let url = format!("{daemon_url}{ROUTE_HEALTH}");
        let resp = match client.get(url).timeout(Duration::from_millis(1200)).send().await {
            Ok(r) if r.status().is_success() => r,
            _ => return false,
        };
        match resp.json::<HealthResponse>().await {
            Ok(h) => h.ok,
            Err(_) => true,
        }
    }

    /// Attaches to an already-running local daemon or spawns a local daemon process if available.
    /// Returns `true` when the daemon is reachable.
    pub async fn ensure_running(&self, client: &Client) -> bool {
        let _guard = self.ensure_lock.lock().await;

        if Self::is_healthy(client, &self.daemon_url).await {
            let status = if self.is_spawned_by_desktop() {
                "running"
            } else {
                "attached"
            };
            self.update_status(status, None, None);
            return true;
        }

        // If a previously spawned child is still starting up, wait briefly before spawning another.
        if self.is_spawned_by_desktop() {
            for _ in 0..10 {
                tokio::time::sleep(Duration::from_millis(HEALTH_POLL_INTERVAL_MS)).await;
                if Self::is_healthy(client, &self.daemon_url).await {
                    self.update_status("running", None, None);
                    return true;
                }
                if let Some(exit_reason) = self.poll_spawned_child_exit() {
                    self.update_status(
                        "failed",
                        Some(format!("Previous daemon child {exit_reason}")),
                        None,
                    );
                    break;
                }
            }
            if self.is_spawned_by_desktop() {
                return false;
            }
        }

        let resource_dir = self.current_resource_dir();
        let mut built = match build_daemon_command(&self.daemon_url, resource_dir.as_deref()) {
            Ok(built) => built,
            Err(reason) => {
                let home = std::env::var_os("HOME").map(PathBuf::from);
                let log_path = append_daemon_log_note(
                    home.as_deref(),
                    &format!("[testdometer-desktop] daemon lookup failed: {reason}"),
                );
                self.update_status("failed", Some(reason), log_path);
                return false;
            }
        };

        let home = std::env::var_os("HOME").map(PathBuf::from);
        let banner = format!(
            "\n--- [testdometer-desktop] spawning daemon: {} ---\n",
            built.display
        );
        let (log_path, stdout_stdio, stderr_stdio) =
            match open_daemon_log_stdio(home.as_deref(), &banner) {
                Ok((path, out, err)) => (Some(path), out, err),
                Err(log_err) => {
                    eprintln!("[testdometer-desktop] failed to open daemon log: {log_err}");
                    (None, Stdio::inherit(), Stdio::inherit())
                }
            };

        let log_hint = log_path
            .as_ref()
            .map(|p| format!(" (see {})", p.display()))
            .unwrap_or_default();

        self.update_status("starting", None, log_path.clone());

        let child = match built
            .cmd
            .stdin(Stdio::null())
            .stdout(stdout_stdio)
            .stderr(stderr_stdio)
            .spawn()
        {
            Ok(child) => child,
            Err(err) => {
                let msg = format!("Failed to spawn `{}`: {err}{log_hint}", built.display);
                let _ = append_daemon_log_note(
                    home.as_deref(),
                    &format!("[testdometer-desktop] {msg}"),
                );
                self.update_status("failed", Some(msg), log_path);
                return false;
            }
        };

        if let Ok(mut guard) = self.spawned_child.lock() {
            *guard = Some(child);
        }

        // Wait for the spawned daemon to bind and respond to /api/v1/health.
        for _ in 0..HEALTH_POLL_ATTEMPTS {
            tokio::time::sleep(Duration::from_millis(HEALTH_POLL_INTERVAL_MS)).await;
            if Self::is_healthy(client, &self.daemon_url).await {
                self.update_status("running", None, log_path);
                return true;
            }
            if let Some(exit_reason) = self.poll_spawned_child_exit() {
                // Another daemon instance may have won the port race just as ours exited.
                if Self::is_healthy(client, &self.daemon_url).await {
                    self.update_status("attached", None, log_path);
                    return true;
                }
                let msg = format!("Daemon {exit_reason} before becoming healthy{log_hint}");
                self.update_status("failed", Some(msg), log_path);
                return false;
            }
        }

        let msg = format!(
            "Daemon did not respond at {}{ROUTE_HEALTH} within {}ms{log_hint}",
            self.daemon_url,
            HEALTH_POLL_ATTEMPTS as u64 * HEALTH_POLL_INTERVAL_MS
        );
        self.update_status("failed", Some(msg), log_path);
        false
    }

    /// Gracefully terminates ONLY the child process spawned by this desktop app instance:
    /// sends `SIGTERM` first and polls up to 2s before falling back to `SIGKILL`.
    pub fn shutdown(&self) {
        let mut guard = match self.spawned_child.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        if let Some(mut child) = guard.take() {
            terminate_child_gracefully(&mut child, GRACEFUL_SHUTDOWN_TIMEOUT);
        }
    }
}

fn terminate_child_gracefully(child: &mut Child, timeout: Duration) {
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }

    #[cfg(unix)]
    {
        let pid = child.id().to_string();
        let _ = Command::new("/bin/kill")
            .args(["-TERM", &pid])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();

        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if matches!(child.try_wait(), Ok(Some(_))) {
                return;
            }
            std::thread::sleep(GRACEFUL_SHUTDOWN_POLL_INTERVAL);
        }
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
    }

    #[cfg(not(unix))]
    let _ = timeout;

    let _ = child.kill();
    let _ = child.wait();
}

impl Drop for DaemonManager {
    fn drop(&mut self) {
        self.shutdown();
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct BundledRuntimePaths {
    pub resources_dir: Option<PathBuf>,
    pub ui_dist_dir: Option<PathBuf>,
}

struct BuiltDaemonCommand {
    cmd: Command,
    display: String,
}

fn build_daemon_command(
    daemon_url: &str,
    resource_dir: Option<&Path>,
) -> Result<BuiltDaemonCommand, String> {
    let port = parse_port_from_url(daemon_url);
    let home = std::env::var_os("HOME").map(PathBuf::from);
    let extra_dirs = standard_extra_bin_dirs(home.as_deref());
    let resource_dirs = collect_resource_dirs(resource_dir);

    // 1. Explicit binary override
    if let Ok(bin) = std::env::var("TESTDOMETER_DAEMON_BIN") {
        let trimmed = bin.trim();
        if !trimmed.is_empty() {
            let resolved = resolve_executable(trimmed, &extra_dirs)
                .unwrap_or_else(|| PathBuf::from(trimmed));
            let runtime_paths = resolve_bundled_runtime_paths(None, &resource_dirs);
            let mut cmd = Command::new(&resolved);
            cmd.arg("up");
            apply_daemon_env(
                &mut cmd,
                port,
                &extra_dirs,
                resolved.parent(),
                &runtime_paths,
            );
            let display = format!("{} up", resolved.display());
            return Ok(BuiltDaemonCommand { cmd, display });
        }
    }

    // 2. Daemon CLI JS (`TESTDOMETER_DAEMON_CLI`, bundled `Contents/Resources/resources/runtime/daemon/cli.mjs`,
    //    monorepo root, or `~/.testdometer/daemon-cli-path`)
    if let Some(cli_js) = find_monorepo_daemon_cli(resource_dir) {
        let node_bin = match resolve_node_executable(&extra_dirs) {
            Ok(path) => path,
            Err(rejected) => {
                if rejected.is_empty() {
                    return Err(format!(
                        "Found daemon CLI at {} but could not locate `node` (>= v{MIN_NODE_MAJOR}) in PATH or standard macOS/version-manager directories (~/.local/bin, ~/.volta/bin, fnm, mise, asdf, nodenv, /opt/homebrew/bin, /usr/local/bin, ~/.nvm/versions/node/*/bin)",
                        cli_js.display()
                    ));
                }
                let details: Vec<String> = rejected
                    .iter()
                    .map(|(p, ver)| match ver {
                        Some(v) => format!("{} (v{v})", p.display()),
                        None => format!("{} (unknown version)", p.display()),
                    })
                    .collect();
                return Err(format!(
                    "Found daemon CLI at {} but no Node.js >= v{MIN_NODE_MAJOR} was available (skipped: {})",
                    cli_js.display(),
                    details.join(", ")
                ));
            }
        };
        let runtime_paths = resolve_bundled_runtime_paths(Some(&cli_js), &resource_dirs);
        let mut cmd = Command::new(&node_bin);
        cmd.arg(&cli_js).arg("up");
        apply_daemon_env(
            &mut cmd,
            port,
            &extra_dirs,
            node_bin.parent(),
            &runtime_paths,
        );
        if let Some(work_dir) = infer_daemon_working_dir(&cli_js, home.as_deref()) {
            cmd.current_dir(work_dir);
        }
        let display = format!("{} {} up", node_bin.display(), cli_js.display());
        return Ok(BuiltDaemonCommand { cmd, display });
    }

    // 3. Globally installed `testdometer` binary in PATH or standard macOS bin directories
    if let Some(bin) = resolve_executable("testdometer", &extra_dirs) {
        let runtime_paths = resolve_bundled_runtime_paths(None, &resource_dirs);
        let mut cmd = Command::new(&bin);
        cmd.arg("up");
        apply_daemon_env(&mut cmd, port, &extra_dirs, bin.parent(), &runtime_paths);
        if let Some(ref home_dir) = home {
            if home_dir.is_dir() {
                cmd.current_dir(home_dir);
            }
        }
        let display = format!("{} up", bin.display());
        return Ok(BuiltDaemonCommand { cmd, display });
    }

    Err(
        "Could not locate Testdometer daemon: checked TESTDOMETER_DAEMON_BIN, TESTDOMETER_DAEMON_CLI, app Contents/Resources/resources/runtime/daemon/cli.mjs, monorepo packages/daemon/dist/cli.js, ~/.testdometer/daemon-cli-path, and `testdometer` in PATH/standard macOS bin dirs"
            .to_string(),
    )
}

fn infer_daemon_working_dir(cli_js: &Path, home: Option<&Path>) -> Option<PathBuf> {
    // `<repo>/packages/daemon/dist/cli.js` -> `<repo>`
    if let Some(dist) = cli_js.parent() {
        if dist.file_name() == Some(OsStr::new("dist")) {
            if let Some(daemon_pkg) = dist.parent() {
                if daemon_pkg.file_name() == Some(OsStr::new("daemon")) {
                    if let Some(packages_dir) = daemon_pkg.parent() {
                        if packages_dir.file_name() == Some(OsStr::new("packages")) {
                            if let Some(repo_root) = packages_dir.parent() {
                                if repo_root.is_dir() {
                                    return Some(repo_root.to_path_buf());
                                }
                            }
                        }
                    }
                }
            }
        }
    }
    home.filter(|h| h.is_dir()).map(Path::to_path_buf)
}

fn apply_daemon_env(
    cmd: &mut Command,
    port: Option<u16>,
    extra_dirs: &[PathBuf],
    prioritized_dir: Option<&Path>,
    runtime_paths: &BundledRuntimePaths,
) {
    if let Some(p) = port {
        cmd.arg("--port").arg(p.to_string());
        cmd.env("TESTDOMETER_PORT", p.to_string());
    }
    cmd.env("TESTDOMETER_HOST", "127.0.0.1");
    // Ensure UTF-8 locale under LaunchServices so child tools (`lsof`, etc.) preserve CJK paths.
    cmd.env("LC_CTYPE", "UTF-8");

    if let Some(ref resources_dir) = runtime_paths.resources_dir {
        cmd.env("TESTDOMETER_RESOURCES_DIR", resources_dir);
    }
    if let Some(ref ui_dist_dir) = runtime_paths.ui_dist_dir {
        cmd.env("TESTDOMETER_UI_DIST_DIR", ui_dist_dir);
    }

    let enriched = build_enriched_path(
        std::env::var_os("PATH").as_deref(),
        extra_dirs,
        prioritized_dir,
    );
    if !enriched.is_empty() {
        cmd.env("PATH", enriched);
    }
}

fn collect_resource_dirs(resource_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut resource_dirs = Vec::new();
    if let Some(dir) = resource_dir {
        resource_dirs.push(dir.to_path_buf());
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            // macOS `.app/Contents/MacOS/<bin>` -> sibling `.app/Contents/Resources`
            if let Some(contents_dir) = exe_dir.parent() {
                let sibling_resources = contents_dir.join("Resources");
                if sibling_resources.is_dir() && !resource_dirs.contains(&sibling_resources) {
                    resource_dirs.push(sibling_resources);
                }
            }
        }
    }
    resource_dirs
}

/// Derives `TESTDOMETER_RESOURCES_DIR` and `TESTDOMETER_UI_DIST_DIR` from the resolved bundled
/// daemon entrypoint or the app bundle's `Contents/Resources/` directories.
pub fn resolve_bundled_runtime_paths(
    cli_js: Option<&Path>,
    resource_dirs: &[PathBuf],
) -> BundledRuntimePaths {
    let mut candidate_roots: Vec<PathBuf> = Vec::new();

    // If `cli_js` lives under `<runtime>/daemon/cli.mjs` (or `cli.js`), prefer `<runtime>`.
    if let Some(cli) = cli_js {
        if let Some(daemon_dir) = cli.parent() {
            if daemon_dir.file_name() == Some(OsStr::new("daemon")) {
                if let Some(parent_root) = daemon_dir.parent() {
                    if parent_root.join("ui/dist").is_dir() || parent_root.join("adapters").is_dir() {
                        candidate_roots.push(parent_root.to_path_buf());
                    }
                }
            }
        }
    }

    for dir in resource_dirs {
        for rel in ["resources/runtime", "runtime", ""] {
            let root = if rel.is_empty() {
                dir.clone()
            } else {
                dir.join(rel)
            };
            if (root.join("ui/dist").is_dir() || root.join("adapters").is_dir())
                && !candidate_roots.contains(&root)
            {
                candidate_roots.push(root);
            }
        }
    }

    if let Some(root) = candidate_roots.into_iter().next() {
        let ui_dist = root.join("ui/dist");
        return BundledRuntimePaths {
            resources_dir: Some(root),
            ui_dist_dir: ui_dist.is_dir().then_some(ui_dist),
        };
    }

    BundledRuntimePaths::default()
}

fn parse_port_from_url(url: &str) -> Option<u16> {
    let without_scheme = url
        .strip_prefix("http://")
        .or_else(|| url.strip_prefix("https://"))
        .unwrap_or(url);
    let authority = without_scheme.split('/').next()?;
    let (_, port_str) = authority.rsplit_once(':')?;
    port_str.parse::<u16>().ok()
}

/// Resolves the daemon CLI JS entrypoint across:
/// 1. `TESTDOMETER_DAEMON_CLI` environment variable
/// 2. App bundle `Contents/Resources/` directory
/// 3. Monorepo `packages/daemon/dist/cli.js` walking all the way up to filesystem root
/// 4. `~/.testdometer/daemon-cli-path` pointer file (if written)
fn find_monorepo_daemon_cli(resource_dir: Option<&Path>) -> Option<PathBuf> {
    let mut seeds = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        seeds.push(cwd);
    }

    let resource_dirs = collect_resource_dirs(resource_dir);

    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            seeds.push(exe_dir.to_path_buf());
        }
    }

    let env_cli = std::env::var("TESTDOMETER_DAEMON_CLI").ok();
    let home = std::env::var_os("HOME").map(PathBuf::from);
    find_daemon_cli_with(
        env_cli.as_deref(),
        &resource_dirs,
        &seeds,
        home.as_deref(),
    )
}

pub fn find_daemon_cli_with(
    env_cli: Option<&str>,
    resource_dirs: &[PathBuf],
    seeds: &[PathBuf],
    home: Option<&Path>,
) -> Option<PathBuf> {
    // 1. Explicit `TESTDOMETER_DAEMON_CLI` env override
    if let Some(raw) = env_cli {
        if let Some(path) = parse_cli_file_path(raw, home) {
            return Some(path);
        }
    }

    // 2. App resource directory (`Contents/Resources/...`) — bundled standalone runtime FIRST
    for dir in resource_dirs {
        for rel in [
            "resources/runtime/daemon/cli.mjs",
            "runtime/daemon/cli.mjs",
            "daemon/cli.mjs",
            "daemon/cli.js",
            "daemon/dist/cli.js",
            "packages/daemon/dist/cli.js",
            "cli.js",
        ] {
            let candidate = dir.join(rel);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    // 3. Monorepo local build (`packages/daemon/dist/cli.js`) walking all the way to filesystem root
    if let Some(found) = find_monorepo_daemon_cli_from_seeds(seeds) {
        return Some(found);
    }

    // 4. `~/.testdometer/daemon-cli-path` pointer file (if written)
    if let Some(home_dir) = home {
        let pointer = home_dir.join(".testdometer/daemon-cli-path");
        if let Ok(contents) = fs::read_to_string(pointer) {
            if let Some(path) = parse_cli_file_path(&contents, Some(home_dir)) {
                return Some(path);
            }
        }
    }

    None
}

pub fn find_monorepo_daemon_cli_from_seeds(seeds: &[PathBuf]) -> Option<PathBuf> {
    for seed in seeds {
        let mut cur: Option<&Path> = Some(seed.as_path());
        while let Some(dir) = cur {
            let candidate = dir.join("packages/daemon/dist/cli.js");
            if candidate.is_file() {
                return Some(candidate);
            }
            cur = dir.parent();
        }
    }
    None
}

fn parse_cli_file_path(raw: &str, home: Option<&Path>) -> Option<PathBuf> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let path = if let Some(rest) = trimmed.strip_prefix("~/") {
        home.map(|h| h.join(rest))?
    } else {
        PathBuf::from(trimmed)
    };
    if path.is_file() {
        Some(path)
    } else {
        None
    }
}

/// Returns standard extra binary directories searched when LaunchServices provides a bare `PATH`:
/// `~/.local/bin`, Volta, fnm (XDG & macOS Application Support), mise, asdf, nodenv,
/// `/opt/homebrew/bin`, `/usr/local/bin`, and `~/.nvm/versions/node/*/bin` (newest first).
pub fn standard_extra_bin_dirs(home: Option<&Path>) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(home_dir) = home {
        dirs.push(home_dir.join(".local/bin"));
        dirs.push(home_dir.join(".volta/bin"));
        dirs.push(home_dir.join(".local/share/fnm/aliases/default/bin"));
        dirs.push(home_dir.join("Library/Application Support/fnm/aliases/default/bin"));
        dirs.push(home_dir.join(".local/share/mise/shims"));
        dirs.push(home_dir.join(".asdf/shims"));
        dirs.push(home_dir.join(".nodenv/shims"));
    }
    dirs.push(PathBuf::from("/opt/homebrew/bin"));
    dirs.push(PathBuf::from("/usr/local/bin"));
    if let Some(home_dir) = home {
        dirs.extend(nvm_node_bin_dirs_descending(home_dir));
    }
    dirs
}

fn nvm_node_bin_dirs_descending(home: &Path) -> Vec<PathBuf> {
    let versions_dir = home.join(".nvm/versions/node");
    let Ok(entries) = fs::read_dir(&versions_dir) else {
        return Vec::new();
    };

    let mut parsed: Vec<((u64, u64, u64, String), PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let bin_dir = entry.path().join("bin");
        if bin_dir.is_dir() {
            let name = entry.file_name().to_string_lossy().into_owned();
            parsed.push((parse_semver_key(&name), bin_dir));
        }
    }

    parsed.sort_by(|a, b| b.0.cmp(&a.0));
    parsed.into_iter().map(|(_, path)| path).collect()
}

fn parse_semver_key(name: &str) -> (u64, u64, u64, String) {
    let trimmed = name.trim_start_matches('v');
    let core = trimmed.split('-').next().unwrap_or(trimmed);
    let mut parts = core.split('.');
    let major = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let minor = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let patch = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    (major, minor, patch, name.to_string())
}

/// Resolves an executable by searching the current `PATH` followed by `extra_dirs`.
pub fn resolve_executable(name: &str, extra_dirs: &[PathBuf]) -> Option<PathBuf> {
    resolve_executable_with_path(name, std::env::var_os("PATH").as_deref(), extra_dirs)
}

/// Pure executable resolver accepting an explicit `PATH` value and extra search directories.
pub fn resolve_executable_with_path(
    name: &str,
    path_env: Option<&OsStr>,
    extra_dirs: &[PathBuf],
) -> Option<PathBuf> {
    collect_executable_candidates(name, path_env, extra_dirs)
        .into_iter()
        .next()
}

/// Collects all matching executable candidates in search order (`PATH`, then `extra_dirs`), deduplicated.
pub fn collect_executable_candidates(
    name: &str,
    path_env: Option<&OsStr>,
    extra_dirs: &[PathBuf],
) -> Vec<PathBuf> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }

    let as_path = Path::new(trimmed);
    if as_path.components().count() > 1 {
        return if is_executable_file(as_path) {
            vec![as_path.to_path_buf()]
        } else {
            Vec::new()
        };
    }

    let mut seen = HashSet::new();
    let mut out = Vec::new();

    if let Some(path_val) = path_env {
        for dir in std::env::split_paths(path_val) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            let candidate = dir.join(trimmed);
            if is_executable_file(&candidate) && seen.insert(candidate.clone()) {
                out.push(candidate);
            }
        }
    }

    for dir in extra_dirs {
        let candidate = dir.join(trimmed);
        if is_executable_file(&candidate) && seen.insert(candidate.clone()) {
            out.push(candidate);
        }
    }

    out
}

/// Parses the major version from `node -v` output (e.g. `"v22.14.0\n"` -> `Some(22)`).
pub fn parse_node_major_version(raw: &str) -> Option<u64> {
    let trimmed = raw.trim().trim_start_matches(['v', 'V']);
    let major_str = trimmed.split('.').next()?;
    if major_str.is_empty() {
        return None;
    }
    major_str.parse::<u64>().ok()
}

fn probe_node_major_version(node_path: &Path) -> Option<u64> {
    let output = Command::new(node_path)
        .arg("-v")
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_node_major_version(&stdout)
}

/// Resolves the first `node` executable across `PATH` and `extra_dirs` whose major version is `>= MIN_NODE_MAJOR`.
pub fn resolve_node_executable(extra_dirs: &[PathBuf]) -> Result<PathBuf, Vec<(PathBuf, Option<u64>)>> {
    resolve_node_executable_with(
        std::env::var_os("PATH").as_deref(),
        extra_dirs,
        probe_node_major_version,
    )
}

/// Pure testable `node >= 20` resolver skipping older Node installations when multiple exist.
pub fn resolve_node_executable_with<F>(
    path_env: Option<&OsStr>,
    extra_dirs: &[PathBuf],
    mut check_major: F,
) -> Result<PathBuf, Vec<(PathBuf, Option<u64>)>>
where
    F: FnMut(&Path) -> Option<u64>,
{
    let candidates = collect_executable_candidates("node", path_env, extra_dirs);
    let mut rejected = Vec::new();
    for candidate in candidates {
        match check_major(&candidate) {
            Some(major) if major >= MIN_NODE_MAJOR => return Ok(candidate),
            other => rejected.push((candidate, other)),
        }
    }
    Err(rejected)
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Builds a deduplicated `PATH` combining `prioritized_dir`, `current_path`, `extra_dirs`,
/// and standard Unix system directories so child daemons have a complete toolchain `PATH`.
pub fn build_enriched_path(
    current_path: Option<&OsStr>,
    extra_dirs: &[PathBuf],
    prioritized_dir: Option<&Path>,
) -> OsString {
    let mut seen: HashSet<PathBuf> = HashSet::new();
    let mut dirs: Vec<PathBuf> = Vec::new();

    let mut push_unique = |dir: PathBuf| {
        if !dir.as_os_str().is_empty() && seen.insert(dir.clone()) {
            dirs.push(dir);
        }
    };

    if let Some(dir) = prioritized_dir {
        push_unique(dir.to_path_buf());
    }
    if let Some(path_val) = current_path {
        for dir in std::env::split_paths(path_val) {
            push_unique(dir);
        }
    }
    for dir in extra_dirs {
        push_unique(dir.clone());
    }
    for sys_dir in ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] {
        push_unique(PathBuf::from(sys_dir));
    }

    std::env::join_paths(dirs).unwrap_or_default()
}

pub fn resolve_daemon_log_path(home: Option<&Path>) -> PathBuf {
    if let Some(home_dir) = home {
        home_dir.join(".testdometer/desktop-daemon.log")
    } else {
        std::env::temp_dir().join("testdometer-desktop-daemon.log")
    }
}

fn open_daemon_log_stdio(
    home: Option<&Path>,
    banner: &str,
) -> Result<(PathBuf, Stdio, Stdio), String> {
    let log_path = resolve_daemon_log_path(home);
    if let Some(parent) = log_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|e| format!("create dir {}: {e}", parent.display()))?;
    }
    let mut file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|e| format!("open {}: {e}", log_path.display()))?;
    let _ = file.write_all(banner.as_bytes());
    let _ = file.flush();
    let stderr_file = file
        .try_clone()
        .map_err(|e| format!("clone log fd {}: {e}", log_path.display()))?;
    Ok((log_path, Stdio::from(file), Stdio::from(stderr_file)))
}

fn append_daemon_log_note(home: Option<&Path>, note: &str) -> Option<PathBuf> {
    let log_path = resolve_daemon_log_path(home);
    if let Some(parent) = log_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(&log_path) {
        let _ = writeln!(file, "{note}");
    }
    Some(log_path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("clock")
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "testdometer-desktop-test-{label}-{}-{unique}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    fn write_dummy_executable(path: &Path) {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).expect("create bin parent");
        }
        fs::write(path, "#!/bin/sh\nexit 0\n").expect("write dummy executable");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = fs::metadata(path).expect("meta").permissions();
            perms.set_mode(0o755);
            fs::set_permissions(path, perms).expect("chmod 755");
        }
    }

    #[test]
    fn parses_port_from_daemon_url() {
        assert_eq!(parse_port_from_url("http://127.0.0.1:47890"), Some(47890));
        assert_eq!(parse_port_from_url("http://localhost:5000/api"), Some(5000));
        assert_eq!(parse_port_from_url("http://localhost"), None);
    }

    #[test]
    fn finds_monorepo_daemon_cli_across_ten_plus_hops_from_macos_app_bundle() {
        let root = make_temp_dir("monorepo-10-hops");
        let cli_js = root.join("packages/daemon/dist/cli.js");
        fs::create_dir_all(cli_js.parent().unwrap()).unwrap();
        fs::write(&cli_js, "// daemon cli\n").unwrap();

        // Mirrors `<repo>/apps/desktop/src-tauri/target/release/bundle/macos/Testdometer.app/Contents/MacOS` (10 hops!)
        let app_macos_dir = root.join(
            "apps/desktop/src-tauri/target/release/bundle/macos/Testdometer.app/Contents/MacOS",
        );
        fs::create_dir_all(&app_macos_dir).unwrap();

        let found = find_monorepo_daemon_cli_from_seeds(&[app_macos_dir]);
        assert_eq!(found, Some(cli_js));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn finds_daemon_cli_from_env_resources_and_pointer_file() {
        let root = make_temp_dir("cli-sources");
        let home = root.join("home");
        let env_cli = root.join("override/cli.js");
        let resource_dir = root.join("Testdometer.app/Contents/Resources");
        let resource_cli = resource_dir.join("daemon/cli.js");
        let pointer_cli = root.join("external-repo/packages/daemon/dist/cli.js");

        for f in [&env_cli, &resource_cli, &pointer_cli] {
            fs::create_dir_all(f.parent().unwrap()).unwrap();
            fs::write(f, "// cli\n").unwrap();
        }

        let pointer_file = home.join(".testdometer/daemon-cli-path");
        fs::create_dir_all(pointer_file.parent().unwrap()).unwrap();
        fs::write(&pointer_file, format!("  {}\n", pointer_cli.display())).unwrap();

        // 1. Env override wins over everything
        assert_eq!(
            find_daemon_cli_with(
                Some(env_cli.to_str().unwrap()),
                std::slice::from_ref(&resource_dir),
                &[],
                Some(&home)
            ),
            Some(env_cli)
        );

        // 2. App Contents/Resources resolves when env override is absent
        assert_eq!(
            find_daemon_cli_with(None, std::slice::from_ref(&resource_dir), &[], Some(&home)),
            Some(resource_cli)
        );

        // 3. `~/.testdometer/daemon-cli-path` resolves when app is moved outside monorepo
        assert_eq!(
            find_daemon_cli_with(None, &[], &[], Some(&home)),
            Some(pointer_cli)
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_executable_finds_binaries_in_extra_dirs_under_bare_launchservices_path() {
        let root = make_temp_dir("resolve-exec");
        let local_bin = root.join("home/.local/bin");
        let homebrew_bin = root.join("opt/homebrew/bin");
        let nvm_old = root.join("home/.nvm/versions/node/v26.8.1/bin");
        let nvm_new = root.join("home/.nvm/versions/node/v26.15.0/bin");

        let local_testdometer = local_bin.join("testdometer");
        let brew_tool = homebrew_bin.join("custom-tool");
        let nvm_old_node = nvm_old.join("node");
        let nvm_new_node = nvm_new.join("node");

        write_dummy_executable(&local_testdometer);
        write_dummy_executable(&brew_tool);
        write_dummy_executable(&nvm_old_node);
        write_dummy_executable(&nvm_new_node);

        // Verify semver descending order picks v26.15.0 ahead of v26.8.1
        let nvm_dirs = nvm_node_bin_dirs_descending(&root.join("home"));
        assert_eq!(nvm_dirs.first(), Some(&nvm_new));

        let bare_path = OsStr::new("/usr/bin:/bin");
        let mut extra_dirs = vec![local_bin.clone(), homebrew_bin.clone()];
        extra_dirs.extend(nvm_dirs);

        assert_eq!(
            resolve_executable_with_path("testdometer", Some(bare_path), &extra_dirs),
            Some(local_testdometer)
        );
        assert_eq!(
            resolve_executable_with_path("custom-tool", Some(bare_path), &extra_dirs),
            Some(brew_tool)
        );
        assert_eq!(
            resolve_executable_with_path("node", Some(bare_path), &extra_dirs),
            Some(nvm_new_node)
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn build_enriched_path_merges_and_deduplicates_directories() {
        let extra = vec![
            PathBuf::from("/Users/test/.local/bin"),
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ];
        let enriched = build_enriched_path(
            Some(OsStr::new("/usr/bin:/bin")),
            &extra,
            Some(Path::new("/opt/homebrew/bin")),
        );
        let parts: Vec<PathBuf> = std::env::split_paths(&enriched).collect();
        assert_eq!(parts[0], PathBuf::from("/opt/homebrew/bin"));
        assert!(parts.contains(&PathBuf::from("/Users/test/.local/bin")));
        assert!(parts.contains(&PathBuf::from("/usr/local/bin")));
        assert!(parts.contains(&PathBuf::from("/usr/bin")));
        // `/opt/homebrew/bin` should appear only once even though it is both prioritized and in extra_dirs.
        assert_eq!(
            parts
                .iter()
                .filter(|p| *p == Path::new("/opt/homebrew/bin"))
                .count(),
            1
        );
    }

    #[test]
    fn open_daemon_log_stdio_creates_log_file_and_writes_banner() {
        let root = make_temp_dir("daemon-log");
        let (log_path, _out, _err) =
            open_daemon_log_stdio(Some(&root), "--- test spawn ---\n").expect("open log");
        assert_eq!(log_path, root.join(".testdometer/desktop-daemon.log"));
        let contents = fs::read_to_string(&log_path).expect("read log");
        assert!(contents.contains("--- test spawn ---"));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn finds_bundled_runtime_cli_mjs_first_and_resolves_runtime_env_dirs() {
        let root = make_temp_dir("bundled-runtime");
        let resource_dir = root.join("Testdometer.app/Contents/Resources");
        let runtime_dir = resource_dir.join("resources/runtime");
        let bundled_cli = runtime_dir.join("daemon/cli.mjs");
        let ui_dist = runtime_dir.join("ui/dist");
        let adapters_dir = runtime_dir.join("adapters");
        let legacy_cli = resource_dir.join("daemon/cli.js");
        let monorepo_cli = root.join("packages/daemon/dist/cli.js");

        fs::create_dir_all(bundled_cli.parent().unwrap()).unwrap();
        fs::create_dir_all(&ui_dist).unwrap();
        fs::create_dir_all(&adapters_dir).unwrap();
        fs::create_dir_all(legacy_cli.parent().unwrap()).unwrap();
        fs::create_dir_all(monorepo_cli.parent().unwrap()).unwrap();
        fs::write(&bundled_cli, "// bundled\n").unwrap();
        fs::write(&legacy_cli, "// legacy\n").unwrap();
        fs::write(&monorepo_cli, "// monorepo\n").unwrap();

        let found = find_daemon_cli_with(
            None,
            std::slice::from_ref(&resource_dir),
            std::slice::from_ref(&root),
            None,
        );
        assert_eq!(found, Some(bundled_cli.clone()));

        let paths = resolve_bundled_runtime_paths(Some(&bundled_cli), std::slice::from_ref(&resource_dir));
        assert_eq!(paths.resources_dir, Some(runtime_dir));
        assert_eq!(paths.ui_dist_dir, Some(ui_dist));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn standard_extra_bin_dirs_includes_modern_node_version_managers() {
        let home = PathBuf::from("/tmp/fake-home");
        let dirs = standard_extra_bin_dirs(Some(&home));
        assert!(dirs.contains(&home.join(".local/bin")));
        assert!(dirs.contains(&home.join(".volta/bin")));
        assert!(dirs.contains(&home.join(".local/share/fnm/aliases/default/bin")));
        assert!(dirs.contains(&home.join("Library/Application Support/fnm/aliases/default/bin")));
        assert!(dirs.contains(&home.join(".local/share/mise/shims")));
        assert!(dirs.contains(&home.join(".asdf/shims")));
        assert!(dirs.contains(&home.join(".nodenv/shims")));
        assert!(dirs.contains(&PathBuf::from("/opt/homebrew/bin")));
        assert!(dirs.contains(&PathBuf::from("/usr/local/bin")));
    }

    #[test]
    fn resolves_node_20_plus_and_skips_older_node_versions() {
        assert_eq!(parse_node_major_version("v22.14.0\n"), Some(22));
        assert_eq!(parse_node_major_version("v18.20.4"), Some(18));
        assert_eq!(parse_node_major_version("20.0.0"), Some(20));
        assert_eq!(parse_node_major_version("not-a-version"), None);

        let root = make_temp_dir("node-version-filter");
        let old_dir = root.join("old/bin");
        let new_dir = root.join("volta/bin");
        let old_node = old_dir.join("node");
        let new_node = new_dir.join("node");
        write_dummy_executable(&old_node);
        write_dummy_executable(&new_node);

        let path_env = std::env::join_paths([&old_dir]).unwrap();
        let extra = vec![new_dir];

        let selected = resolve_node_executable_with(Some(&path_env), &extra, |p| {
            if p == old_node {
                Some(18)
            } else if p == new_node {
                Some(22)
            } else {
                None
            }
        });
        assert_eq!(selected, Ok(new_node.clone()));

        // If every discovered node is < 20, report all rejected candidates
        let all_old = resolve_node_executable_with(Some(&path_env), &extra, |_| Some(16));
        assert!(all_old.is_err());
        assert_eq!(all_old.unwrap_err().len(), 2);

        let _ = fs::remove_dir_all(&root);
    }

    #[cfg(unix)]
    #[test]
    fn graceful_shutdown_sends_sigterm_before_sigkill_fallback() {
        let root = make_temp_dir("sigterm-test");
        let marker = root.join("graceful-exit.txt");

        // Spawn a shell process that traps SIGTERM, writes a marker file, and exits cleanly.
        let mut child = Command::new("/bin/sh")
            .args([
                "-c",
                &format!(
                    "trap 'printf ok > \"{}\"; exit 0' TERM; while true; do sleep 0.05; done",
                    marker.display()
                ),
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn trapping child");

        // Give the shell a moment to register the trap.
        std::thread::sleep(Duration::from_millis(120));
        terminate_child_gracefully(&mut child, Duration::from_secs(2));

        assert_eq!(
            fs::read_to_string(&marker).ok().as_deref(),
            Some("ok"),
            "child should have received SIGTERM and run its cleanup trap"
        );

        let _ = fs::remove_dir_all(&root);
    }
}
