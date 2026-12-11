# Testdometer Architecture

Testdometer is a local-first, real-time **Test Mission Control** built around a strict protocol-first monorepo. Every telemetry producer, local daemon endpoint, dashboard view, macOS menu bar indicator, and AI agent MCP tool shares one zero-dependency canonical protocol (`@testdometer/protocol`).

## System Data Flow

```mermaid
flowchart LR
  subgraph Producers["Test & Agent Producers"]
    EXT["External Terminals / IDEs / Agents\n(Vitest, Playwright, Jest, Pytest, Go, Cargo)"]
    HOOK["Optional Shell Hook\n(~/.zshrc / ~/.bashrc / td-run)"]
    R["Framework Reporters\n(Vitest / Playwright / Jest)"]
    W["CLI Wrapper\n(testdometer-wrap)"]
    F["File & Report Telemetry\n(live-status.json / events.jsonl / JUnit XML)"]
    I["Report Ingest\n(testdometer-ingest: JUnit / TAP)"]
    M["AI Agents\n(testdometer-mcp)"]
    D["Built-in Demo Engine"]
  end

  subgraph AppBundle["Standalone Testdometer.app (Tauri v2)"]
    DM["DaemonManager\n(Node >=20 Resolver + SIGTERM Shutdown)"]
    RT["Bundled Runtime Resources\n(Contents/Resources/resources/runtime/)"]
    TRAY["Retina @2x Tray Renderer\n(tray_icon.rs: Status LED + Mini Bar)"]
    POP["Menu Bar Popover (380x520)\n& Native Notifications"]
  end

  subgraph Daemon["@testdometer/daemon (127.0.0.1:47890)"]
    API["HTTP + SSE Server\n(22 Routes + Host/Origin/CSRF Guard)"]
    PW["ProcessTelemetryWatcher\n(ps + lsof UTF-8 / CJK Decoding)"]
    FW["FileTelemetryWatcher\n(lstat + Byte-Capped Watchers)"]
    ONB["OnboardingService &\nProjectDiscoveryEngine"]
    SH["ShellHook Manager\n(Reversible Marker Blocks)"]
    HM["HostMetrics\n(macOS vm_stat / Linux meminfo)"]
    STORE["Multi-Run Store\n(reduceRunSnapshot + Bounded Maps)"]
    PERSIST["Local State (~/.testdometer/)\n(config.json, projects.json, history.jsonl)"]
  end

  subgraph Consumers["Live Mission Control Consumers"]
    UI["Dual-Mode Web Dashboard\n(Cockpit + Pro Mode / EN & ZH)"]
    AGENT["AI Coding Agents\n(6-Tool Stdio MCP)"]
  end

  DM -->|Spawns / Attaches| RT
  RT -->|Runs| API
  EXT -->|Passive OS Poll| PW
  HOOK -->|Wraps via testdometer-wrap| W
  R -->|POST /api/v1/events| API
  W -->|POST /api/v1/events| API
  I -->|POST /api/v1/events| API
  M -->|HTTP API| API
  F --> FW --> STORE
  PW --> STORE
  HM --> STORE
  ONB -->|Managed Child Process Group| W
  ONB --> PW
  ONB --> FW
  SH --> HOOK
  D --> STORE
  API --> STORE
  API --> ONB
  API --> SH
  STORE --> PERSIST
  STORE -->|SSE /api/v1/stream| UI
  STORE -->|SSE /api/v1/stream| TRAY
  STORE -->|SSE /api/v1/stream| POP
  API -->|GET /api/v1/overview & runs| AGENT
```

## Package Boundaries

The workspace enforces a strict unidirectional dependency DAG:

| Layer | Package | Runtime Dependencies | Responsibility |
| --- | --- | --- | --- |
| Core Contract | `packages/protocol` (`@testdometer/protocol`) | **Zero** | Canonical domain types, immutable state reducer (`reduceRunSnapshot`), boundary validators (`parseTestEvent`, `parseRunSnapshot`), studio file-format normalizers, stall ratio math, agent failure context builder, and all 22 HTTP/SSE route constants. |
| Local Engine | `packages/daemon` (`@testdometer/daemon`) | `@testdometer/protocol` + Node built-ins | Local HTTP/SSE server (`127.0.0.1:47890`), multi-run store, `ProcessTelemetryWatcher`, `FileTelemetryWatcher`, `OnboardingService`, `ProjectDiscoveryEngine`, reversible `shell-hook` manager, macOS `vm_stat` / Linux `/proc/meminfo` host metrics, JSONL history persistence, demo simulator, static UI hosting, and `testdometer` CLI. |
| Integrations | `packages/adapters` (`@testdometer/adapters`) | `@testdometer/protocol` + Node built-ins | Non-blocking HTTP client, duck-typed Vitest/Playwright/Jest reporters, JUnit/TAP/Go/Pytest parsers, process-group-managed `testdometer-wrap` CLI wrapper with double-threshold stall watchdog, `testdometer-ingest`, and 6-tool `testdometer-mcp` stdio JSON-RPC server. |
| Web Cockpit | `packages/ui` (`@testdometer/ui`) | React 19, Vite, Tailwind CSS, Lucide, `@testdometer/protocol` | Dual-mode SPA: **Cockpit Mode** (260° Master Speedometer, 240° CPU/RAM telemetry + Bezier oscilloscope + CPU-core Concurrency Throttle, Pass Integrity pod, Dual-Channel VU Pressure/Stall Rack) & **Pro Mode** (parallel swimlanes, list view, live logs, first-failure triage drawer), plus `380×520` popover (`#/popover`), EN/ZH i18n, and Obsidian Dark / Ceramic Light themes. |
| Native Shell | `apps/desktop` (`src-tauri`) | Tauri v2, Rust std/tokio | Resident macOS menu bar indicator rendered via `tray_icon.rs` (`108×44 px` Retina `@2x` RGBA Status LED + mini capsule progress bar), tray-anchored floating popover, overlay-titlebar main window, `DaemonManager`, high-signal native notifications, and standalone resource staging (`scripts/stage-resources.mjs`). |

## Standalone `.app` Runtime Bundle

When packaged for GitHub Releases, `apps/desktop/scripts/stage-resources.mjs` bundles all Node entrypoints with `esbuild` (zero external `node_modules` required at runtime) and stages the static frontend inside the macOS application bundle:

```text
Testdometer.app/
└── Contents/
    ├── MacOS/
    │   └── testdometer-desktop          # Native Tauri v2 binary (arm64 or x86_64)
    └── Resources/
        └── resources/
            └── runtime/
                ├── daemon/
                │   └── cli.mjs          # Self-contained @testdometer/daemon + @testdometer/protocol
                ├── adapters/
                │   ├── testdometer-wrap.mjs
                │   ├── testdometer-mcp.mjs
                │   └── testdometer-ingest.mjs
                └── ui/
                    └── dist/            # Built @testdometer/ui static assets
```

At startup, `DaemonManager` (`apps/desktop/src-tauri/src/daemon.rs`):

1. Resolves `resources/runtime/daemon/cli.mjs` inside `Contents/Resources/` (unless overridden by `TESTDOMETER_DAEMON_CLI`).
2. Locates a `node >= 20` executable across standard paths and version managers (`PATH`, Homebrew, `/usr/local`, `nvm`, `volta`, `fnm`, `mise`, `asdf`, `nodenv`), verifying major version `>= 20`.
3. Spawns the daemon with `TESTDOMETER_UI_DIST_DIR`, `TESTDOMETER_RESOURCES_DIR`, and `LC_CTYPE=UTF-8` so `lsof`, `OnboardingService`, `shell-hook`, and static UI serving work identically outside a source checkout.
4. On app exit, sends graceful `SIGTERM` to the managed daemon and waits up to 2s before falling back to `SIGKILL`.

## Key Design Invariants

1. **Pure Kernel, Thin Shells**: All run state transitions, stall threshold calculations (`computeStallRatio`), and failure context formatting (`buildAgentFailureContext`) live as pure, deterministic functions in `packages/protocol`. The daemon and UI never duplicate state-transition rules.
2. **Zero Overhead & Silent Degradation**: Framework reporters and `TestdometerClient` use short timeouts (1.5s) and swallow transport failures when the daemon is offline. Testdometer never fails, hangs, or slows down a user's test suite.
3. **Double-Threshold Stall Model**: Total suite timeout is separated from silent-output stall thresholds (`stallWarnSec` and `stallTimeoutSec`). `suite_progress` or `log_chunk` output clears `stall_warning` back to `running`, and `suite_stalled` followed by `suite_finished(stalled: true)` is deduplicated in the reducer so counts never double-increment.
4. **Activity-Monitor Memory Parity**: On macOS, `host-metrics.ts` parses `vm_stat` page size dynamically (`16384 B` on Apple Silicon, `4096 B` on Intel `x86_64`) using Activity Monitor's formula (`App = Anonymous - Purgeable`, `Used = App + Wired + Compressed`, `Cached = File-backed + Purgeable`). On Linux, the daemon reads `/proc/meminfo` `MemAvailable`.
5. **Localhost Security Boundary**:
   - The daemon binds to `127.0.0.1:47890` by default.
   - Rejects non-loopback `Host` headers (`403 FORBIDDEN_HOST`) to defeat DNS rebinding.
   - Rejects cross-site `Origin` or `Sec-Fetch-Site: cross-site` requests (`403 FORBIDDEN_ORIGIN`).
   - Enforces `Content-Type: application/json` (or `application/x-ndjson` on `/api/v1/events`) on mutating `POST`/`DELETE` routes (`415 UNSUPPORTED_MEDIA_TYPE`), blocking preflight-free `text/plain` CSRF attacks.
   - Enforces `fsp.realpath()` containment on static UI file serving and restricts `immutable` caching to `/assets/`.
   - Validates shell hook URLs and uses single-quoted variables + direct `argv` preset spawning (no shell string concatenation).
   - Applies a strict localhost-only CSP in the Tauri WebView.
6. **Bounded Long-Uptime Resources**:
   - In-memory run/event maps, source registries (64 max), UI notification dedup sets (500 max), and Rust notification dedup sets (500 max) are strictly bounded.
   - `FileTelemetryWatcher` uses `lstat()` + `isFile()` + hard byte caps (`4 MiB` status/receipt, `1 MiB` chunked event reads) so FIFOs, symlinks, or giant files cannot stall or OOM the daemon.
   - SSE framing in Rust (`monitor.rs`) buffers raw UTF-8 bytes until `\n`, and `testdometer-wrap` uses `StringDecoder('utf8')` with a 64 KiB line cap so split multi-byte CJK/emoji characters never corrupt.
7. **High-Signal Notifications Only**: Desktop notifications fire only on actionable transitions — first failure in a run, stall warning/timeout, terminal run completion (`passed`/`failed`/`aborted`), and idle-grace expiry warning — never on routine per-suite ticks.

## Canonical Lifecycle State Machine

- **Run phases (`RunPhase`)**: `queued` → `starting` → `preparing` → `running` → `cleaning` → `idle_grace` → terminal (`passed` | `failed` | `aborted`).
- **Suite statuses (`SuiteStatus`)**: `queued` → `running` ↔ `stall_warning` → terminal (`passed` | `failed` | `skipped` | `stalled`).
- **Event envelope (`TestEvent`)**: 16 discriminated variants (`run_started`, `phase_changed`, `plan_ready`, `suite_started`, `suite_progress`, `suite_finished`, `suite_failed`, `suite_stall_warning`, `suite_stalled`, `log_chunk`, `alert`, `host_metrics`, `run_finished`, `run_aborted`, `idle_grace_tick`, `heartbeat`).

## Extension Points

- **Custom stdout emitters**: Any script or custom test runner can print single-line JSON prefixed with `@@TESTDOMETER_EVENT ` (canonical `TestEvent`) or `@@STUDIO_EVENT ` (generic studio event format). `testdometer-wrap` and `parsePrefixedEventLine` parse both automatically.
- **Custom HTTP producers**: Post single events, `{ "events": [...] }` batches, or `application/x-ndjson` streams to `POST /api/v1/events` (with `Content-Type: application/json` or `application/x-ndjson`), or full snapshots to `POST /api/v1/snapshots`.
- **Custom file watchers**: Write `live-status.json` (atomic rename) and append `events.jsonl` in any watched directory (`TESTDOMETER_WATCH_DIRS`, onboarded project evidence roots, or `~/.testdometer/config.json`) to stream progress without opening HTTP sockets from sandboxed test runners.
