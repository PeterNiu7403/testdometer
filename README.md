<div align="center">

# Testdometer

**Local-First Test Mission Control for macOS**

*Real-time cockpit gauges, passive external test capture, parallel lane swimlanes, stall circuit breakers, minimal macOS menu bar indicator, and native AI agent MCP triage.*

English | [简体中文](./README.zh-CN.md)

[![CI](https://github.com/PeterNiu7403/testdometer/actions/workflows/ci.yml/badge.svg)](https://github.com/PeterNiu7403/testdometer/actions/workflows/ci.yml)
[![Platform](https://img.shields.io/badge/macOS-Apple%20Silicon%20%26%20Intel-111827?logo=apple&logoColor=white)](https://github.com/PeterNiu7403/testdometer/releases)
[![Node](https://img.shields.io/badge/Node.js-%E2%89%A5%2020-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Tauri v2](https://img.shields.io/badge/Desktop-Rust%20%2F%20Tauri%20v2-24C8DB?logo=tauri&logoColor=white)](https://v2.tauri.app/)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-0EA5E9.svg)](./LICENSE)

</div>

---

## Visual Overview

<table>
  <tr>
    <td align="center" width="50%">
      <img src="./docs/images/cockpit-dark.png" alt="Testdometer Cockpit — Obsidian Dark" width="100%" />
      <br />
      <sub><strong>Obsidian Dark</strong> — Cockpit Mode (260° Speedometer, CPU/RAM Telemetry, Dual-Channel VU Rack)</sub>
    </td>
    <td align="center" width="50%">
      <img src="./docs/images/cockpit-light.png" alt="Testdometer Cockpit — Ceramic Light" width="100%" />
      <br />
      <sub><strong>Ceramic Light</strong> — Parallel Lane Telemetry, Pass Integrity &amp; Live Host Pressure</sub>
    </td>
  </tr>
</table>

---

## Why Testdometer?

Local development runs tests across multiple frameworks, terminals, IDEs, and AI coding agents. Existing tools leave an observability gap while tests are actively running:

| Capability | Single-Framework UIs<br>*(Vitest UI / Playwright UI)* | Post-Hoc CI Reports<br>*(Allure / ReportPortal)* | Raw Terminal Output | **Testdometer** |
| --- | --- | --- | --- | --- |
| Live multi-framework view (JS/TS, Python, Go, Rust) | Single tool only | After run finishes | Interleaved logs | **Unified real-time mission control** |
| Always-visible macOS menu bar indicator | No | No | No | **Retina LED + mini progress bar + popover** |
| Passive capture of terminal / IDE / Agent runs | Requires runner UI | Requires artifact upload | Manual tailing | **Automatic OS process & file watchers** |
| Silent-output stall detection & host CPU/RAM pressure | No | No | Manual `top` / guesswork | **Dual-threshold stall gauge + `vm_stat` telemetry** |
| AI coding agent integration (MCP + failure context) | No | No | Copy-paste raw trace | **Native 6-tool MCP server + 1-click fix context** |
| Local-first, zero cloud / zero external daemon deps | Local | Server / DB stack | Local | **100% local (`127.0.0.1:47890`), zero cloud** |

---

## Feature Showcase

### 1. Cockpit & Pro Dual Mode (`M`)

Switch instantaneously between a precision automotive/aviation instrument cluster (**Cockpit Mode**) and a deep parallel engineering workbench (**Pro Mode**):

- **260° Master Speedometer**: High-precision SVG arc gauge showing live completion percentage, run phase (`Lock & Budget` → `Prepare` → `Parallel Run` → `Cleanup` → `Idle Grace`), elapsed time, and ETA.
- **240° CPU Load & Activity-Monitor Memory Breakdown**: Real-time host CPU gauge with a smooth Bezier CPU oscilloscope, macOS `vm_stat` memory breakdown (`App`, `Wired`, `Compressed`, `Cached`, `Available` across both 16 KiB Apple Silicon and 4 KiB Intel pages; `/proc/meminfo` `MemAvailable` on Linux), and a **CPU-core-scaled Concurrency Throttle (`1/N`–`N/N`)**.
- **Symmetric Pass Integrity Pod**: Live passed / failed / active suite counters, pass-rate ring, and warm-stack idle-grace countdown with one-click `Release Idle Stack`.
- **Dual-Channel Pro-Audio VU Rack**: Segmented LED meters tracking **Test Pressure** (host load + concurrency saturation) and **Stall Risk / Output Silence** (worst active lane silence vs. timeout threshold).
- **Pro Mode (`M`, `1` Swimlanes, `2` List, `L` Live Logs, `T` Triage Drawer)**: Side-by-side parallel lane swimlanes, first-failure-first triage drawer with cleaned log tails, exact rerun commands, and one-click **Copy Agent Fix Context** formatted for Claude Code, Cursor, Codex, and Antigravity.

### 2. Minimal macOS Menu Bar Indicator

- **Retina `@2x` Status LED + Mini Capsule Progress Bar**: A clean, text-free status indicator (`54×22 pt` rendered at `108×44 px`) designed for both macOS Dark and Light menu bars:
  - **Blue**: Active run progressing cleanly
  - **Amber / Yellow**: Stall warning, idle-grace countdown, or aborted run
  - **Red**: Failure detected or confirmed suite stall
  - **Green**: Latest run completed with 100% pass rate
  - **Slate**: Standby / idle
- **Tray-Anchored Mini Cockpit (`380×520`)**: Click the menu bar indicator to inspect active lanes, stall risk, failure spotlight, and quick actions without leaving your editor.
- **High-Signal Native Notifications**: Fires only on actionable state transitions — first failure, stall warning/timeout, terminal completion, and idle-grace expiry.

### 3. Zero-Friction Onboarding & Passive External Capture

- **One-Click Folder Onboarding (`D`)**: Pick any repository folder via native macOS Finder. Testdometer auto-detects installed frameworks, package scripts, and report paths.
- **Automatic Passive Process Capture (`ProcessTelemetryWatcher`)**: Monitors local test processes (`ps` + `lsof` with full UTF-8 / CJK path decoding) so test runs launched from any terminal, IDE, or AI agent appear automatically — zero config changes required.
- **File & Report Watchers**: Automatically tails `live-status.json`, `events.jsonl`, and JUnit XML artifacts inside onboarded projects or `TESTDOMETER_WATCH_DIRS`.
- **Optional 1-Click Reversible Terminal Deep Capture Hook**: Installs a clean marker-delimited block in `~/.zshrc` or `~/.bashrc` to wrap `vitest`, `playwright`, `jest`, `pytest`, `node --test`, and `td-run` with full suite-level progress, and uninstalls cleanly in one click.
- **1-Click Run & Real Abort**: Launch detected test presets straight from Testdometer and terminate runaway process groups with `SIGTERM` via `Abort Run`.

### 4. Universal Framework & AI Agent Adapters

- **Supported Frameworks & Formats**: Vitest, Playwright, Jest, `node --test`, Pytest, Go (`go test -json`), Cargo, JUnit XML, TAP, custom `@@TESTDOMETER_EVENT` / `@@STUDIO_EVENT` streams, and the universal `testdometer-wrap` CLI wrapper.
- **Native 6-Tool Stdio MCP Server (`testdometer-mcp`)**: Gives Claude Code, Cursor, Codex, and Antigravity direct read/write access to live test status, failure triage contexts, project discovery, and run controls.

### 5. Bilingual UI & Dual Themes

- Instant **English / 简体中文** language toggle and **Obsidian Dark / Ceramic Light** theme switch, synchronized live between the main desktop window and the menu bar popover.

---

## Download & Install (macOS)

Pre-built standalone `.dmg` installers and `.app.tar.gz` archives are published on [**GitHub Releases**](https://github.com/PeterNiu7403/testdometer/releases) for both macOS architectures:

| Architecture | Mac Hardware | Release Asset |
| --- | --- | --- |
| **Apple Silicon (`aarch64`)** | M1 / M2 / M3 / M4 Macs | `Testdometer_<version>_macos-arm64.dmg` |
| **Intel (`x86_64`)** | Intel-based Macs | `Testdometer_<version>_macos-x86_64.dmg` |

### Installation Steps

1. Download the `.dmg` matching your Mac's architecture from [GitHub Releases](https://github.com/PeterNiu7403/testdometer/releases) (optional: verify integrity against `SHA256SUMS.txt` using `shasum -a 256 -c SHA256SUMS.txt`).
2. Open the `.dmg` and drag **Testdometer.app** into `/Applications`.
3. Ensure **Node.js >= 20** is installed on your Mac (Testdometer automatically resolves `node >= 20` across Homebrew, `/usr/local`, `nvm`, `volta`, `fnm`, `mise`, `asdf`, and `nodenv`).
4. **Gatekeeper note for unsigned community builds**: If macOS displays *"Testdometer is damaged and can't be opened"* or blocks an unnotarized developer app, remove the quarantine attribute once after copying to `/Applications`:

```bash
xattr -cr /Applications/Testdometer.app
```

5. Launch **Testdometer** from Applications or Spotlight. The standalone bundle ships its own self-contained daemon, web UI, and adapter CLIs inside `Testdometer.app/Contents/Resources/resources/runtime/`.

### Using the Bundled CLI Wrapper & MCP Server

No npm publish or repository clone is required once `Testdometer.app` is installed:

```bash
# Wrap any test command with real-time lane telemetry & stall watchdog
node /Applications/Testdometer.app/Contents/Resources/resources/runtime/adapters/testdometer-wrap.mjs \
  --project my-app -- pytest -v

# Ingest an existing JUnit XML or TAP report
node /Applications/Testdometer.app/Contents/Resources/resources/runtime/adapters/testdometer-ingest.mjs \
  --format junit --project my-service --file ./reports/junit.xml
```

See [docs/integration-guide.md](./docs/integration-guide.md) for MCP configuration snippets for Claude Code, Cursor, Codex, and Antigravity.

---

## Build from Source

Requires **Node.js >= 20**. Building the native macOS desktop app additionally requires **Rust (stable)** and **Xcode Command Line Tools**.

```bash
git clone https://github.com/PeterNiu7403/testdometer.git
cd testdometer
npm ci
npm run build
npm run typecheck
npm test
```

### Run Locally (Daemon + Web UI)

```bash
# Run daemon + Vite dev UI together
npm run dev

# Or run the daemon alone (serves the built dashboard at http://127.0.0.1:47890)
npm run dev:daemon

# Launch a multi-lane simulated test run to explore all gauges immediately
npm run demo
```

### Build the Standalone macOS Desktop App (Tauri v2)

```bash
# 1. Build JS workspaces and stage self-contained runtime resources into the app bundle
npm run build
node apps/desktop/scripts/stage-resources.mjs

# 2. Run Rust unit tests & lints
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml
cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets -- -D warnings

# 3. Build host-architecture .app and .dmg
npm run desktop:build

# Optional: cross-check or build for Intel x86_64 on Apple Silicon
rustup target add x86_64-apple-darwin
cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml --target x86_64-apple-darwin
```

---

## Keyboard Shortcuts

| Key | Action |
| --- | --- |
| `M` | Toggle **Cockpit Mode** ↔ **Pro Mode** |
| `1` | Switch to Pro Mode **Lane Swimlanes** view |
| `2` | Switch to Pro Mode **Suite List** view |
| `D` | Open / close **Discover & Connect** onboarding modal |
| `L` | Open Pro Mode **Live Logs** drawer |
| `T` | Open / toggle **Failure Triage** drawer |
| `Esc` | Clear active suite inspector / close open popovers |

---

## Local Daemon HTTP & SSE API (`http://127.0.0.1:47890`)

Testdometer exposes **22 local-only HTTP/SSE routes** under `/api/v1`:

| Category | Method & Route | Purpose |
| --- | --- | --- |
| **Telemetry & Health** | `GET /api/v1/health` | Daemon liveness, version, uptime, and active run count. |
| | `GET /api/v1/overview` | Complete snapshot: active/recent runs, onboarded projects, sources, shell hook status, and host health. |
| | `GET /api/v1/runs` | List active and recent runs. |
| | `GET /api/v1/runs/:runId` | Detailed `RunSnapshot` plus recorded `TestEvent` stream. |
| | `GET /api/v1/stream` | Server-Sent Events (`overview`, `run_updated`, `event`, `host_health`, `targets_updated`, `ping`). |
| **Ingestion** | `POST /api/v1/events` | Ingest a single `TestEvent`, `{ events: [...] }`, or `application/x-ndjson` stream. |
| | `POST /api/v1/snapshots` | Ingest a complete `RunSnapshot`. |
| **Discovery & Projects** | `GET / POST /api/v1/discover` | Scan local directories for repositories and test frameworks. |
| | `POST /api/v1/discover/connect` | Persist and attach a discovered target. |
| | `GET /api/v1/projects` | List onboarded projects. |
| | `POST /api/v1/projects/inspect` | Inspect a local folder for frameworks, presets, and evidence roots. |
| | `POST /api/v1/projects/onboard` | Onboard a folder for passive process monitoring, file watching, and preset runs. |
| | `DELETE /api/v1/projects/:projectId` | Remove an onboarded project. |
| | `POST /api/v1/projects/:projectId/run` | Execute a detected test preset via `testdometer-wrap`. |
| **Shell Hook** | `GET /api/v1/hooks/shell` | Inspect reversible `~/.zshrc` / `~/.bashrc` deep-capture hook status. |
| | `POST /api/v1/hooks/shell/install` | Install or update the marker-delimited shell hook. |
| | `POST /api/v1/hooks/shell/uninstall` | Cleanly remove the marker-delimited shell hook. |
| **Demo & Actions** | `POST /api/v1/demo/start` | Start the built-in multi-lane demo simulator (`mixed`, `passing`, `stall_recovery`, `fast`). |
| | `POST /api/v1/demo/stop` | Stop running demo simulation(s). |
| | `POST /api/v1/actions/stop-idle` | Release an active warm-stack `idle_grace` timer. |
| | `POST /api/v1/actions/abort-run` | Send `SIGTERM` to a managed run's process group and mark the run aborted. |
| | `POST /api/v1/actions/clear-runs` | Clear completed runs from in-memory history. |

### Localhost Security Model

- **Loopback-Only Binding**: Binds strictly to `127.0.0.1:47890` by default — zero external telemetry, zero cloud sync.
- **DNS Rebinding & CSRF Protection**: Rejects non-loopback `Host` headers (`403`), cross-site `Origin` or `Sec-Fetch-Site: cross-site` requests (`403`), and preflight-free non-JSON `POST`/`DELETE` bodies (`415`, requiring `application/json` or `application/x-ndjson` on `/api/v1/events`).
- **Filesystem & WebView Containment**: Enforces `realpath()` containment on static UI assets, `lstat()` + byte caps on watched telemetry files, and a strict localhost-only CSP in the Tauri WebView.

---

## Monorepo Layout & Documentation

| Path | Description |
| --- | --- |
| [`packages/protocol`](./packages/protocol) | `@testdometer/protocol` — Zero-dependency canonical types, immutable reducer, boundary validators, stall math, and API contracts. |
| [`packages/daemon`](./packages/daemon) | `@testdometer/daemon` — Local HTTP/SSE server, `ProcessTelemetryWatcher`, `FileTelemetryWatcher`, `OnboardingService`, shell hook manager, `vm_stat` host metrics, and `testdometer` CLI. |
| [`packages/adapters`](./packages/adapters) | `@testdometer/adapters` — Non-blocking client, Vitest/Playwright/Jest reporters, JUnit/TAP/Go/Pytest parsers, `testdometer-wrap`, `testdometer-ingest`, and `testdometer-mcp`. |
| [`packages/ui`](./packages/ui) | `@testdometer/ui` — React 19 + Vite + Tailwind CSS Cockpit/Pro dashboard (`/`) and macOS menu bar popover (`#/popover`). |
| [`apps/desktop`](./apps/desktop) | Tauri v2 macOS shell: Retina tray LED + progress renderer, managed daemon lifecycle, native dialogs, notifications, and standalone `.app` resource staging. |

- **[Architecture Guide](./docs/architecture.md)** — Full system Mermaid diagram, standalone bundle layout, design invariants, and extension points.
- **[Integration Guide](./docs/integration-guide.md)** — Step-by-step setup for passive capture, shell hook, CLI wrapper, Vitest/Playwright/Jest reporters, JUnit/TAP ingest, file watchers, and AI agent MCP.

## License

Licensed under the [GNU Affero General Public License v3.0 (AGPL-3.0-or-later)](./LICENSE). Derivative works and networked deployments must also be released under the AGPL-3.0 license.
