<div align="center">

# Testdometer

**面向 macOS 的本地优先测试指挥舱（Local-First Test Mission Control）**

*实时驾驶舱仪表、无侵入外部测试进程捕获、并行车道泳道、卡死熔断监测、极简 macOS 菜单栏状态灯，以及原生 AI 编程代理 MCP 排障接口。*

[English](./README.md) | 简体中文

[![CI](https://github.com/PeterNiu7403/testdometer/actions/workflows/ci.yml/badge.svg)](https://github.com/PeterNiu7403/testdometer/actions/workflows/ci.yml)
[![Platform](https://img.shields.io/badge/macOS-Apple%20Silicon%20%26%20Intel-111827?logo=apple&logoColor=white)](https://github.com/PeterNiu7403/testdometer/releases)
[![Node](https://img.shields.io/badge/Node.js-%E2%89%A5%2020-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Tauri v2](https://img.shields.io/badge/Desktop-Rust%20%2F%20Tauri%20v2-24C8DB?logo=tauri&logoColor=white)](https://v2.tauri.app/)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-0EA5E9.svg)](./LICENSE)

</div>

---

## 界面总览

<table>
  <tr>
    <td align="center" width="50%">
      <img src="./docs/images/cockpit-dark.png" alt="Testdometer 驾驶舱 — 黑曜石深色主题" width="100%" />
      <br />
      <sub><strong>黑曜石深色（Obsidian Dark）</strong> — 驾驶舱模式（260° 主速度表、CPU/内存遥测、双通道 VU 仪表架）</sub>
    </td>
    <td align="center" width="50%">
      <img src="./docs/images/cockpit-light.png" alt="Testdometer 驾驶舱 — 陶瓷浅色主题" width="100%" />
      <br />
      <sub><strong>陶瓷浅色（Ceramic Light）</strong> — 并行车道遥测、通过完整度与主机负载压力</sub>
    </td>
  </tr>
</table>

---

## 为什么需要 Testdometer？

本地开发往往同时在多个测试框架、终端、IDE 和 AI 编程代理之间切换。现有工具在测试**正在运行**时存在明显的可观测性空白：

| 能力维度 | 单框架 UI<br>*(Vitest UI / Playwright UI)* | 事后 CI 报告<br>*(Allure / ReportPortal)* | 原始终端日志 | **Testdometer** |
| --- | --- | --- | --- | --- |
| 多框架实时统一视图（JS/TS、Python、Go、Rust） | 仅限单一框架 | 仅在运行结束后生成 | 多进程日志交错 | **统一实时测试指挥舱** |
| 常驻 macOS 菜单栏状态指示 | 无 | 无 | 无 | **Retina 状态灯 + 迷你进度条 + 弹层** |
| 自动捕获终端 / IDE / AI 代理触发的测试 | 需从专属 UI 启动 | 需上传构建产物 | 手动盯终端 | **自动系统进程与文件监听** |
| 无输出卡死检测与主机 CPU / 内存压力 | 无 | 无 | 手动开活动监视器 | **双阈值卡死熔断 + `vm_stat` 内存拆解** |
| AI 编程代理协同（MCP + 排障上下文） | 无 | 无 | 手动复制原始堆栈 | **原生 6 工具 MCP 服务 + 一键复制修复上下文** |
| 本地优先、零云端依赖 | 本地 | 需部署服务与数据库 | 本地 | **100% 本地运行（`127.0.0.1:47890`），零外传** |

---

## 核心特性

### 1. 驾驶舱 & 专业双模式（`M`）

一键在高精度仪表盘视图（**驾驶舱模式**）与高密度并行排障工作台（**专业模式**）之间切换：

- **260° 主速度表（Master Speedometer）**：高精度 SVG 弧形表盘，实时展示总完成进度、五阶段生命周期（`锁定与预算` → `环境准备` → `并行运行` → `清理收尾` → `空闲宽限`）、已耗时与预计剩余时间。
- **240° CPU 负载与活动监视器口径内存拆解**：实时 CPU 表盘搭配平滑贝塞尔曲线示波器；通过 macOS `vm_stat` 精确还原活动监视器内存口径（`App`、`Wired`、`Compressed`、`Cached`、`Available`，同时适配 Apple Silicon 16 KiB 与 Intel 4 KiB 页大小；Linux 下回退读取 `/proc/meminfo` `MemAvailable`）；内置**按 CPU 核心数标定的并发节流槽（`1/N`–`N/N`）**。
- **对称式通过完整度仪表舱（Pass Integrity）**：实时展示通过 / 失败 / 运行中用例统计、通过率圆环与温栈空闲宽限倒计时，支持一键 `释放空闲栈`。
- **双通道专业音频级 VU 仪表架**：分段 LED 电平表同时监控 **测试压力（Test Pressure）**（主机负载 + 并发饱和度）与 **卡死风险 / 输出静默（Stall Risk / Output Silence）**（最静默活跃车道与超时阈值的占比）。
- **专业模式（`M` 切换，`1` 泳道、`2` 列表、`L` 实时日志、`T` 失败分诊）**：并行车道泳道视图、首错优先分诊抽屉、清洗后的日志尾部、精准重跑命令，以及面向 Claude Code、Cursor、Codex、Antigravity 的一键 **复制代理修复上下文**。

### 2. 极简 macOS 菜单栏状态指示器

- **Retina `@2x` 彩色状态灯 + 迷你胶囊进度条**：去除冗余文字干扰，以 `54×22 pt`（`108×44 px`）高精度渲染，在 macOS 深色/浅色菜单栏下均清晰锐利：
  - **蓝色**：测试正常运行中，无失败、无卡死预警
  - **黄色 / 琥珀色**：出现静默卡死预警、处于空闲宽限倒计时或运行已中止
  - **红色**：检测到用例失败或确认卡死超时
  - **绿色**：最近一次测试 100% 全部通过
  - **石板灰**：待机 / 空闲
- **菜单栏锚定迷你驾驶舱（`380×520`）**：点击菜单栏指示器即可在不离开编辑器的情况下查看活跃车道、失败聚焦、卡死风险与快捷操作。
- **高信噪比原生系统通知**：仅在关键状态跃迁时触发通知——首次失败、卡死预警/超时、整轮结束、空闲宽限即将到期。

### 3. 零摩擦项目接入与外部运行自动捕获

- **一键选目录接入（`D`）**：通过 macOS 原生 Finder 选择任意仓库目录，自动识别测试框架、脚本预设与报告路径。
- **外部测试进程被动监听（`ProcessTelemetryWatcher`）**：通过 `ps` + `lsof`（完整支持 UTF-8 与中文路径解码）自动感知任意终端、IDE 或 AI 代理触发的测试运行，无需修改项目配置。
- **文件与报告自动监听**：自动跟踪接入项目或 `TESTDOMETER_WATCH_DIRS` 下的 `live-status.json`、`events.jsonl` 与 JUnit XML 报告。
- **可选的一键可逆终端深度捕获钩子**：在 `~/.zshrc` 或 `~/.bashrc` 中写入带明确起止标记的代码块，自动为 `vitest`、`playwright`、`jest`、`pytest`、`node --test` 与 `td-run` 注入用例级实时遥测，支持一键干净卸载。
- **一键应用内运行与真进程组中止**：直接在 Testdometer 中触发检测到的测试预设，并通过 `Abort Run` 向受管进程组发送 `SIGTERM` 彻底终止卡死任务。

### 4. 通用框架与 AI 代理适配器

- **支持框架与格式**：Vitest、Playwright、Jest、`node --test`、Pytest、Go（`go test -json`）、Cargo、JUnit XML、TAP、自定义 `@@TESTDOMETER_EVENT` / `@@STUDIO_EVENT` 协议行，以及通用命令包装器 `testdometer-wrap`。
- **原生 6 工具 Stdio MCP 服务（`testdometer-mcp`）**：为 Claude Code、Cursor、Codex、Antigravity 提供实时测试状态查询、失败修复上下文读取、项目发现、自定义事件上报与运行控制能力。

### 5. 双语界面与双主题

- 支持 **English / 简体中文** 即时切换，以及 **Obsidian Dark（黑曜石深色）/ Ceramic Light（陶瓷浅色）** 主题切换，主窗口与菜单栏弹层实时同步。

---

## 下载与安装（macOS）

独立的 macOS `.dmg` 安装包与 `.app.tar.gz` 压缩包发布在 [**GitHub Releases**](https://github.com/PeterNiu7403/testdometer/releases)，同时提供两种芯片架构：

| 架构 | 适用 Mac 机型 | 发布包文件名 |
| --- | --- | --- |
| **Apple Silicon（`aarch64`）** | M1 / M2 / M3 / M4 系列 Mac | `Testdometer_<version>_macos-arm64.dmg` |
| **Intel（`x86_64`）** | Intel 处理器 Mac | `Testdometer_<version>_macos-x86_64.dmg` |

### 安装步骤

1. 前往 [GitHub Releases](https://github.com/PeterNiu7403/testdometer/releases) 下载对应架构的 `.dmg` 安装包（可选：使用 `shasum -a 256 -c SHA256SUMS.txt` 校验完整性）。
2. 双击打开 `.dmg`，将 **Testdometer.app** 拖入 `/Applications`（应用程序）目录。
3. 确认本机已安装 **Node.js >= 20**（Testdometer 会自动从 Homebrew、`/usr/local`、`nvm`、`volta`、`fnm`、`mise`、`asdf`、`nodenv` 中查找满足 `>= 20` 的 `node`）。
4. **未签名构建的 macOS Gatekeeper 提示说明**：若首次打开时 macOS 提示“Testdometer 已损坏，无法打开”或拦截未公证应用，请先将其拷贝到 `/Applications`，再执行一次隔离属性清理命令：

```bash
xattr -cr /Applications/Testdometer.app
```

5. 从应用程序或聚焦搜索启动 **Testdometer**。独立 `.app` 已在 `Testdometer.app/Contents/Resources/resources/runtime/` 中内置完整的守护进程、前端界面与适配器 CLI，无需克隆源码即可直接使用。

### 直接调用内置 CLI 包装器与报告导入器

安装 `Testdometer.app` 后，无需等待 npm 发布即可直接调用内置工具：

```bash
# 包装任意测试命令，获得实时车道进度与静默卡死监控
node /Applications/Testdometer.app/Contents/Resources/resources/runtime/adapters/testdometer-wrap.mjs \
  --project my-app -- pytest -v

# 导入已有的 JUnit XML 或 TAP 测试报告
node /Applications/Testdometer.app/Contents/Resources/resources/runtime/adapters/testdometer-ingest.mjs \
  --format junit --project my-service --file ./reports/junit.xml
```

Claude Code、Cursor、Codex、Antigravity 的 MCP 接入配置请见 [docs/integration-guide.md](./docs/integration-guide.md)。

---

## 从源码构建

需要 **Node.js >= 20**；若同时构建 macOS 原生桌面应用，还需要 **Rust（stable）** 与 **Xcode Command Line Tools**。

```bash
git clone https://github.com/PeterNiu7403/testdometer.git
cd testdometer
npm ci
npm run build
npm run typecheck
npm test
```

### 本地启动（守护进程 + Web 仪表盘）

```bash
# 同时启动守护进程与 Vite 开发界面
npm run dev

# 或仅启动守护进程（构建后直接在 http://127.0.0.1:47890 提供仪表盘）
npm run dev:daemon

# 启动多车道模拟运行，立即体验全部仪表盘与分诊功能
npm run demo
```

### 构建独立 macOS 桌面应用（Tauri v2）

```bash
# 1. 构建 JS 工作区并打包自包含运行时资源到桌面端 bundle
npm run build
node apps/desktop/scripts/stage-resources.mjs

# 2. 运行 Rust 单元测试与 Clippy 检查
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml
cargo clippy --manifest-path apps/desktop/src-tauri/Cargo.toml --all-targets -- -D warnings

# 3. 构建当前架构的 .app 与 .dmg
npm run desktop:build

# 可选：在 Apple Silicon 上交叉检查 Intel x86_64 目标
rustup target add x86_64-apple-darwin
cargo check --manifest-path apps/desktop/src-tauri/Cargo.toml --target x86_64-apple-darwin
```

---

## 快捷键

| 按键 | 功能 |
| --- | --- |
| `M` | 切换 **驾驶舱模式** ↔ **专业模式** |
| `1` | 切至专业模式 **并行车道泳道** 视图 |
| `2` | 切至专业模式 **用例列表** 视图 |
| `D` | 打开 / 关闭 **项目发现与接入** 弹窗 |
| `L` | 打开专业模式 **实时日志** 抽屉 |
| `T` | 打开 / 折叠 **失败分诊** 抽屉 |
| `Esc` | 清除当前用例检查态 / 关闭下拉弹层 |

---

## 本地守护进程 HTTP & SSE API（`http://127.0.0.1:47890`）

守护进程在 `/api/v1` 下暴露 **22 个仅限本地访问的 HTTP/SSE 路由**：

| 分类 | 方法与路由 | 说明 |
| --- | --- | --- |
| **健康与遥测** | `GET /api/v1/health` | 守护进程存活状态、版本、运行时长与活跃任务数。 |
| | `GET /api/v1/overview` | 全量快照：活跃/历史运行、已接入项目、遥测源、Shell 钩子状态与主机健康度。 |
| | `GET /api/v1/runs` | 获取活跃与近期测试运行列表。 |
| | `GET /api/v1/runs/:runId` | 获取单次运行详情 `RunSnapshot` 与事件流记录。 |
| | `GET /api/v1/stream` | SSE 实时推送流（`overview`、`run_updated`、`event`、`host_health`、`targets_updated`、`ping`）。 |
| **数据上报** | `POST /api/v1/events` | 上报单条 `TestEvent`、`{ events: [...] }` 批次或 `application/x-ndjson` 流。 |
| | `POST /api/v1/snapshots` | 上报完整 `RunSnapshot` 快照。 |
| **项目发现与接入** | `GET / POST /api/v1/discover` | 扫描本地目录以识别代码库与测试框架。 |
| | `POST /api/v1/discover/connect` | 持久化并接入一个已发现目标。 |
| | `GET /api/v1/projects` | 列出所有已接入项目。 |
| | `POST /api/v1/projects/inspect` | 探测指定目录的测试框架、运行预设与证据路径。 |
| | `POST /api/v1/projects/onboard` | 接入目录，开启被动进程监听、文件监听与一键预设运行。 |
| | `DELETE /api/v1/projects/:projectId` | 移除已接入项目。 |
| | `POST /api/v1/projects/:projectId/run` | 通过 `testdometer-wrap` 启动指定项目的测试预设。 |
| **终端钩子** | `GET /api/v1/hooks/shell` | 查询可逆 `~/.zshrc` / `~/.bashrc` 深度捕获钩子状态。 |
| | `POST /api/v1/hooks/shell/install` | 安装或更新带起止标记的 Shell 钩子。 |
| | `POST /api/v1/hooks/shell/uninstall` | 干净移除带起止标记的 Shell 钩子。 |
| **演示与控制** | `POST /api/v1/demo/start` | 启动内置多车道模拟运行（`mixed`、`passing`、`stall_recovery`、`fast`）。 |
| | `POST /api/v1/demo/stop` | 停止运行中的模拟任务。 |
| | `POST /api/v1/actions/stop-idle` | 立即释放处于 `idle_grace` 的温栈倒计时。 |
| | `POST /api/v1/actions/abort-run` | 向受管测试进程组发送 `SIGTERM` 并将运行标记为已中止。 |
| | `POST /api/v1/actions/clear-runs` | 清空内存中已结束的运行历史。 |

### 本地安全边界

- **仅绑定回环地址**：默认仅监听 `127.0.0.1:47890`，无遥测外传、无云端同步。
- **防 DNS Rebinding 与 CSRF**：拒绝非回环 `Host` 头（`403`）、拒绝跨站 `Origin` 或 `Sec-Fetch-Site: cross-site`（`403`），并对写操作 `POST`/`DELETE` 强制校验 `Content-Type: application/json`（`/api/v1/events` 同时允许 `application/x-ndjson`，其他类型返回 `415`，彻底阻断无预检 `text/plain` 跨站攻击）。
- **文件系统与 WebView 隔离**：静态资源服务执行 `realpath()` 边界校验以防止符号链接越界，文件监听器执行 `lstat()` 与字节上限保护，Tauri WebView 启用严格仅限 localhost 的 CSP。

---

## 仓库结构与文档

| 路径 | 说明 |
| --- | --- |
| [`packages/protocol`](./packages/protocol) | `@testdometer/protocol` — 零依赖规范类型、不可变状态归约器、边界校验器、卡死算法与 API 契约。 |
| [`packages/daemon`](./packages/daemon) | `@testdometer/daemon` — 本地 HTTP/SSE 服务、`ProcessTelemetryWatcher`、`FileTelemetryWatcher`、`OnboardingService`、Shell 钩子管理、`vm_stat` 主机指标与 `testdometer` CLI。 |
| [`packages/adapters`](./packages/adapters) | `@testdometer/adapters` — 非阻塞客户端、Vitest/Playwright/Jest 报告器、JUnit/TAP/Go/Pytest 解析器、`testdometer-wrap`、`testdometer-ingest` 与 `testdometer-mcp`。 |
| [`packages/ui`](./packages/ui) | `@testdometer/ui` — React 19 + Vite + Tailwind CSS 驾驶舱/专业模式仪表盘（`/`）与菜单栏弹层（`#/popover`）。 |
| [`apps/desktop`](./apps/desktop) | Tauri v2 macOS 原生壳：Retina 菜单栏 LED + 进度条渲染、受管守护进程生命周期、原生对话框、系统通知与独立 `.app` 资源打包脚本。 |

- **[架构说明（Architecture）](./docs/architecture.md)** — 完整 Mermaid 系统架构图、独立打包运行时布局、设计不变量与扩展点。
- **[集成指南（Integration Guide）](./docs/integration-guide.md)** — 涵盖被动捕获、Shell 钩子、CLI 包装器、Vitest/Playwright/Jest 报告器、JUnit/TAP 导入、文件监听与 AI 代理 MCP 配置。

## 许可证

本项目采用 [GNU Affero General Public License v3.0（AGPL-3.0-or-later）](./LICENSE) 开源许可协议。任何衍生作品及通过网络向用户提供服务的部署均须遵守 AGPL-3.0 条款并公开对应源代码。
