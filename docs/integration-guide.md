# Testdometer Integration Guide

Connect any local test runner, shell script, report artifact, or AI coding agent to Testdometer in under 60 seconds.

> **Package Distribution Note:** `@testdometer/*` packages are not yet published to the public npm registry. Use either the **bundled runtimes shipped inside `Testdometer.app`** (recommended for macOS users) or a **local source checkout** (`npm run build`).

---

## 1. Choose Your Runtime Path

### Option A — Standalone macOS App (Recommended)

1. Download `Testdometer_<version>_macos-arm64.dmg` (Apple Silicon) or `Testdometer_<version>_macos-x86_64.dmg` (Intel) from [GitHub Releases](https://github.com/PeterNiu7403/testdometer/releases).
2. Drag `Testdometer.app` into `/Applications`.
3. If macOS Gatekeeper blocks the unsigned community build, run once:
   ```bash
   xattr -cr /Applications/Testdometer.app
   ```
4. Launch **Testdometer**. It starts the local daemon on `http://127.0.0.1:47890` automatically.

The standalone app bundles ready-to-run Node ESM binaries (requires `node >= 20`):

```bash
export TD_ADAPTERS="/Applications/Testdometer.app/Contents/Resources/resources/runtime/adapters"
# Available scripts:
#   $TD_ADAPTERS/testdometer-wrap.mjs
#   $TD_ADAPTERS/testdometer-mcp.mjs
#   $TD_ADAPTERS/testdometer-ingest.mjs
```

### Option B — Local Source Checkout

```bash
git clone https://github.com/PeterNiu7403/testdometer.git
cd testdometer
npm ci
npm run build

# Start daemon + live Vite dev UI
npm run dev

# Or start daemon alone (serves built UI at http://127.0.0.1:47890)
npm run dev:daemon
```

From a local checkout, adapter CLIs live at:

```bash
export TD_REPO="/path/to/testdometer"
# Available scripts:
#   $TD_REPO/packages/daemon/dist/cli.js
#   $TD_REPO/packages/adapters/dist/bin/testdometer-wrap.js
#   $TD_REPO/packages/adapters/dist/bin/testdometer-mcp.js
#   $TD_REPO/packages/adapters/dist/bin/testdometer-ingest.js
```

### Try the Interactive Demo

Preview Cockpit gauges, parallel lane swimlanes, stall warnings, failure triage, and idle-grace countdown immediately:

```bash
# From a local checkout:
npm run demo

# Or against any running daemon (including Testdometer.app):
curl -X POST http://127.0.0.1:47890/api/v1/demo/start \
  -H 'Content-Type: application/json' \
  -d '{"scenario":"mixed"}'
```

---

## 2. Zero-Config Folder Onboarding & Passive External Capture

The fastest way to monitor any repository requires **zero changes to your test config**:

1. Press `D` in Testdometer (or click **Add Project** / **Connect** in the menu bar popover).
2. Choose your repository folder in Finder.
3. Testdometer inspects the folder (`POST /api/v1/projects/inspect`), registers it (`POST /api/v1/projects/onboard`), and activates:
   - **Automatic Passive Process Capture (`ProcessTelemetryWatcher`)**: Detects test runners (`vitest`, `playwright`, `jest`, `pytest`, `go test`, `cargo test`, `node --test`, `npm/pnpm/yarn test`) launched from any terminal, IDE, or AI agent inside that folder — including paths containing spaces, apostrophes, or UTF-8/CJK characters.
   - **Automatic File & JUnit Watching**: Watches standard evidence/report roots inside the project.
   - **1-Click Run Inside Testdometer**: Launches detected test presets wrapped in `testdometer-wrap`, with real process-group `Abort Run` (`SIGTERM`).

You can also discover repositories from the CLI (local checkout):

```bash
node packages/daemon/dist/cli.js discover --root ~/Projects
```

---

## 3. Optional 1-Click Reversible Terminal Deep Capture Hook

Passive OS process monitoring automatically captures external test runs and host CPU/RAM load, while the optional **Terminal Deep Capture Hook** upgrades terminal runs to live suite-by-suite telemetry and stall-watchdog protection.

- **Install from UI**: Open **Discover & Connect (`D`)** → **Terminal Deep Capture** → **Install Hook** (calls `POST /api/v1/hooks/shell/install`).
- **Or install via API**:
  ```bash
  curl -X POST http://127.0.0.1:47890/api/v1/hooks/shell/install \
    -H 'Content-Type: application/json' \
    -d '{}'
  ```
- **What it writes**: Creates `~/.testdometer/shell-hook.zsh` (or `.bash`) and appends a single marker-delimited `source` block (`# >>> testdometer shell hook >>>` … `# <<< testdometer shell hook <<<`) to `~/.zshrc` or `~/.bashrc`.
- **Supported commands**: Wraps `vitest`, `playwright`, `jest`, `pytest`, `node --test` inside onboarded project directories, plus provides `td-run <command>` anywhere.
- **1-Click Uninstall**: Click **Uninstall Hook** in the UI or call `POST /api/v1/hooks/shell/uninstall` to remove the marker block cleanly.

---

## 4. Universal CLI Wrapper (`testdometer-wrap`)

Wrap any test command with transparent stdout/stderr passthrough, exit-code preservation, real-time structured parsing (`go test -json`, TAP, pytest verbose output, `@@TESTDOMETER_EVENT`, `@@STUDIO_EVENT`), process-group cleanup on `SIGTERM`/`SIGINT`, and a built-in silent-output stall watchdog.

Define a convenience alias pointing to either your standalone `.app` or local checkout:

```bash
# If using standalone Testdometer.app:
alias testdometer-wrap='node /Applications/Testdometer.app/Contents/Resources/resources/runtime/adapters/testdometer-wrap.mjs'

# Or if using a local source checkout:
alias testdometer-wrap='node /path/to/testdometer/packages/adapters/dist/bin/testdometer-wrap.js'
```

Then wrap any command:

```bash
# Pytest
testdometer-wrap --project my-api --framework pytest -- pytest -v

# Go tests
testdometer-wrap --project my-go-svc --framework go -- go test -json ./...

# Cargo tests
testdometer-wrap --project my-rust-crate --framework cargo -- cargo test

# Node built-in test runner
testdometer-wrap --project my-lib --framework node -- node --test

# Custom script with strict stall thresholds (45s warn, 90s timeout)
testdometer-wrap --project my-app --stall-warn 45 --stall-timeout 90 -- ./scripts/run-e2e.sh
```

---

## 5. Drop-In Framework Reporters (Local Package Link)

Reporters have zero runtime dependency on the target framework and silently no-op when the Testdometer daemon is offline.

To use `@testdometer/adapters` in another local project before public npm publishing, link it from a built local checkout:

```bash
# Option 1: Install as a local file dependency in your project
npm install --save-dev /path/to/testdometer/packages/adapters

# Option 2: Or link globally once from the Testdometer checkout
npm --prefix /path/to/testdometer/packages/protocol link
npm --prefix /path/to/testdometer/packages/adapters link
# Then in your project:
npm link @testdometer/adapters
```

### Vitest

```ts
// vitest.config.ts
import { defineConfig } from 'vitest/config';
import { TestdometerVitestReporter } from '@testdometer/adapters/vitest';

export default defineConfig({
  test: {
    reporters: ['default', new TestdometerVitestReporter({ project: 'my-app' })],
  },
});
```

### Playwright

Maps each `workerIndex` to a parallel swimlane and attaches exact `npx playwright test <file>` rerun commands to failures:

```ts
// playwright.config.ts
import { defineConfig } from '@playwright/test';

export default defineConfig({
  reporter: [
    ['list'],
    ['@testdometer/adapters/playwright', { project: 'my-web-e2e' }],
  ],
});
```

### Jest

```js
// jest.config.js
module.exports = {
  reporters: [
    'default',
    ['@testdometer/adapters/jest', { project: 'my-service' }],
  ],
};
```

---

## 6. Ingest JUnit XML or TAP Reports (`testdometer-ingest`)

Push post-run reports from any tool (Maven, Gradle, PHPUnit, RSpec, Swift, CTest, `pytest --junitxml`) straight into Testdometer:

```bash
# Using standalone Testdometer.app:
node /Applications/Testdometer.app/Contents/Resources/resources/runtime/adapters/testdometer-ingest.mjs \
  --format junit --project my-service --file ./reports/junit.xml

node /Applications/Testdometer.app/Contents/Resources/resources/runtime/adapters/testdometer-ingest.mjs \
  --format tap --project my-lib --file ./reports/results.tap

# Or from a local checkout:
node /path/to/testdometer/packages/adapters/dist/bin/testdometer-ingest.js \
  --format junit --project my-service --file ./reports/junit.xml
```

---

## 7. File-Backed Telemetry Watcher (`live-status.json` + `events.jsonl`)

Sandboxed scripts or containerized runners can stream progress without opening HTTP sockets by writing `live-status.json` (via atomic rename) and appending `events.jsonl` inside a watched directory:

```bash
TESTDOMETER_WATCH_DIRS="/path/to/evidence-root" npm run dev:daemon
```

Or connect any folder via `POST /api/v1/projects/onboard` or `POST /api/v1/discover/connect` (persisted in `~/.testdometer/projects.json` / `~/.testdometer/config.json`). Testdometer normalizes both canonical `TestEvent` records and generic studio-format `live-status.json` / `events.jsonl` files losslessly, enforcing `lstat()` and safe byte limits (`4 MiB` status, `1 MiB` event chunks).

---

## 8. Connect AI Coding Agents via MCP (`testdometer-mcp`)

`testdometer-mcp` is a zero-dependency stdio JSON-RPC 2.0 MCP server giving AI coding agents direct visibility into live test lanes, stall alerts, and pre-formatted failure contexts.

### Exposed MCP Tools (6)

| Tool | Purpose |
| --- | --- |
| `testdometer_overview` | Live summary of active runs, recent runs, pass/fail/stall counts, connected sources, and host health. |
| `testdometer_get_run` | Full run detail including parallel lanes, stall warnings, failures, and ready-to-use `agentPromptContext`. |
| `testdometer_discover` | Scan a directory for local projects and integration snippets. |
| `testdometer_emit_event` | Emit custom verification milestones from an agent straight into Testdometer. |
| `testdometer_demo` | Start or stop a simulated demo run. |
| `testdometer_action` | Abort a run, stop idle-grace warm stacks, or clear completed runs. |

### Agent Configuration Snippets

#### Using Standalone `Testdometer.app` (Recommended on macOS)

**Claude Code CLI:**

```bash
claude mcp add testdometer -- \
  node /Applications/Testdometer.app/Contents/Resources/resources/runtime/adapters/testdometer-mcp.mjs
```

**Cursor / Antigravity / Claude Desktop (`mcpServers` JSON):**

```json
{
  "mcpServers": {
    "testdometer": {
      "command": "node",
      "args": [
        "/Applications/Testdometer.app/Contents/Resources/resources/runtime/adapters/testdometer-mcp.mjs"
      ],
      "env": {
        "TESTDOMETER_URL": "http://127.0.0.1:47890"
      }
    }
  }
}
```

**Codex (`~/.codex/config.toml`):**

```toml
[mcp_servers.testdometer]
command = "node"
args = ["/Applications/Testdometer.app/Contents/Resources/resources/runtime/adapters/testdometer-mcp.mjs"]

[mcp_servers.testdometer.env]
TESTDOMETER_URL = "http://127.0.0.1:47890"
```

#### Using a Local Source Checkout (After `npm run build`)

Replace the `args` script path above with:

```text
/path/to/testdometer/packages/adapters/dist/bin/testdometer-mcp.js
```

---

## 9. Direct HTTP API Notes

All state-mutating `POST` and `DELETE` endpoints on `http://127.0.0.1:47890` enforce localhost security checks:

- Send `Content-Type: application/json` for JSON payloads (or `Content-Type: application/x-ndjson` when streaming NDJSON lines to `POST /api/v1/events`).
- Requests with a non-loopback `Host` header or cross-site `Origin` / `Sec-Fetch-Site: cross-site` header are rejected with `403`.

Example single-event ingestion:

```bash
curl -X POST http://127.0.0.1:47890/api/v1/events \
  -H 'Content-Type: application/json' \
  -d '{
    "version": 1,
    "type": "run_started",
    "runId": "custom-run-001",
    "project": "my-service",
    "framework": "custom",
    "ts": "2026-01-01T00:00:00.000Z"
  }'
```

---

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `TESTDOMETER_HOST` | `127.0.0.1` | Bind host for the local daemon. |
| `TESTDOMETER_PORT` | `47890` | Bind port for the local daemon. |
| `TESTDOMETER_URL` | `http://127.0.0.1:47890` | Target daemon URL for adapters, CLI, UI, and MCP server. |
| `TESTDOMETER_DATA_DIR` | `~/.testdometer` | Directory for local history (`history.jsonl`), `projects.json`, `config.json`, and shell hooks. |
| `TESTDOMETER_WATCH_DIRS` | *(auto-probed)* | Path-delimited directories to watch for `live-status.json` / `events.jsonl`. |
| `TESTDOMETER_SCAN_ROOTS` | `~/Projects` & `cwd` | Default roots for one-click project discovery. |
| `TESTDOMETER_UI_DIST_DIR` | *(auto-resolved)* | Override static web UI directory served by the daemon. |
| `TESTDOMETER_RESOURCES_DIR` | *(auto-resolved)* | Override bundled runtime resources directory (`adapters/` lookup for standalone `.app`). |
| `TESTDOMETER_DAEMON_CLI` | *(auto-resolved)* | Override daemon entrypoint script launched by the Tauri desktop shell. |
| `TESTDOMETER_ENV_STATUS_CMD` | *(optional)* | Optional executable probed for host container / idle-grace status. |
