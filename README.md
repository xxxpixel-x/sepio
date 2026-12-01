<div align="center">

<img src="public/brand/sepio.svg" width="84" height="84" alt="Sepio Logo" />

# Sepio

**A local-first multi-AI collaborative desktop workspace.**

Bring **Claude Code**, **Codex**, **Gemini**, **DeepSeek**, embedded **Pi**, and custom **ACP** agents into the same room to discuss ideas, divide up work, and edit the same project folder together.

[![Latest Release](https://img.shields.io/github/v/release/xxxpixel-x/sepio?color=1D8468&label=Release)](https://github.com/xxxpixel-x/sepio/releases/latest)
[![CI](https://github.com/xxxpixel-x/sepio/actions/workflows/ci.yml/badge.svg)](https://github.com/xxxpixel-x/sepio/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/License-MIT-173732)](./LICENSE)
![Local-First](https://img.shields.io/badge/Local--First-Desktop_App-1D8468)
![Platforms](https://img.shields.io/badge/Platforms-Windows%20%7C%20macOS%20%7C%20Linux-4A5B56)
![Engines](https://img.shields.io/badge/Engines-Claude%20%7C%20Codex%20%7C%20Gemini%20%7C%20DeepSeek%20%7C%20Pi%20%7C%20ACP-2C6CB3)
![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.19.0-4A5B56)

**English** · [简体中文](./README.zh-CN.md)

[Why Sepio](#why-sepio) · [Collaboration Modes](#two-ways-to-collaborate) · [Key Features](#key-features) · [Installation](#installation) · [Quick Start](#quick-start) · [Security & Data](#permissions-security--data) · [Docs](#development--documentation)

</div>

---

## Why Sepio

Most AI coding and writing tools lock you into a single model or a single thread. When you want a second opinion—or want one AI to architect a solution while others review, implement, and verify it—you end up copy-pasting prompts and file paths between windows.

Sepio gives your AIs a shared workspace while keeping you in the driver's seat:

| Pillar | What It Means in Practice |
| :--- | :--- |
| **One Folder, Multiple AIs** | Mix local CLI tools (reusing your existing logins and subscription quotas), API models, embedded `pi` coding agents, and custom ACP tools in the same space. |
| **Two Collaboration Modes** | Brainstorm and co-edit in a **Chat Space**, then promote decisions into multi-round, dependency-tracked execution graphs in a **Task Space**. |
| **Structured Space Memory** | Distills consensus into categorized **Space Memory** with message citations (`#N`), paired with rolling recaps and automatic session handoffs before context fills up. |
| **Cross-Tool Session Relay** | Import ongoing sessions from Claude Code, Codex, Gemini CLI, DeepSeek Harness, WorkBuddy, ZCode, or web exports from ChatGPT and Claude.ai without starting over. |
| **Human-in-the-Loop Control** | Four workspace permission levels, interactive command approval cards, SHA-256-guarded verification checks, inline diff annotations, and isolated Git worktrees keep every change transparent. |

---

## Two Ways to Collaborate

```mermaid
flowchart LR
  subgraph Chat["💬 Chat Space"]
    direction TB
    C1["Round-Table / Solo Chat"] --> C2["Space Memory & Rolling Recap"]
    I1["External Session Import"] --> C1
  end

  subgraph Task["⚡ Task Space (Multi-Round)"]
    direction TB
    T1["1. Clarify & Draft Plan"] --> T2["2. Peer Review & Arbitration"]
    T2 --> T3["3. Parallel Execution (Git Worktree)"]
    T3 --> T4["4. Verify, Review & Git Merge"]
    B1["Backlog & Read-Only Threads"] -.-> T1
  end

  Chat -- "Move to Task Space / Backlog" --> Task
  Task -- "Post Round Summary Back" --> Chat
```

| Mode | Best For | How It Works |
| :--- | :--- | :--- |
| **Chat Space** | Brainstorming, architecture review, co-writing, interactive file edits | Members take turns responding to you and to each other over a shared folder. Route turns with `@member`, use **Ask only** to address a single AI, or interrupt, skip, and stop anytime. Resume-capable engines maintain a **persistent session** (receiving only new messages each turn). Spaces with a single member automatically run in **Solo Chat** mode with no turn limits. |
| **Task Space** | Multi-round implementation, refactoring, parallel module delivery | Run iterative **rounds** over the project with dedicated stage roles (**Plan**, **Peer Review**, **Execute**, **Verify**). The planner asks up to 3 clarifying questions (with sensible defaults) and drafts a subtask dependency graph with acceptance criteria, followed by up to 2 rounds of peer review (pausing for per-item dispute arbitration if disagreements remain). Workers execute subtasks in parallel via isolated `git worktree` checkouts (or sequentially for non-Git folders), followed by verification commands, independent review, and merge. |

### From Discussion to Delivery

1. **Promote chat decisions to tasks** — Select key messages in a Chat Space and click **Move to a task space** (either verbatim or distilled into a structured spec by a chosen member) to spin up a new Task Space or push directly into an existing Task Space's **Backlog** or next round.
2. **Backlog, Threads & mid-flight steering** — Capture follow-up ideas, worker incidental findings, and scheduled proposals in the **Backlog**, or open read-only **Threads** around any idea, subtask, or summary to deliberate before promoting conclusions into the plan. Mid-flight user messages are triaged by the Coordinator (attach notes, revise plan, log to backlog, open a thread, or answer directly) with full undo/redo support.
3. **Verify, merge & iterate** — Run user-confirmed verification commands and per-criterion checks before merging Git branches with an AI-drafted commit message matched to your repository's style. Optionally post the round summary back to the origin Chat Space and continue iterating across rounds.

---

## Key Features

### 1. Mix Any AI Engine

Add different engines—or multiple instances of the same engine with distinct names, role personas, models, and reasoning effort levels—into one space:

| Connection Type | Supported Engines & Models | How It Connects |
| :--- | :--- | :--- |
| **Local CLI Tools** | **Claude Code**, **Codex**, **DeepSeek Harness** (`dsh`), **Gemini CLI** | Reuses your existing CLI installation, login session, and subscription quota. Auto-detected from `PATH` or configured via custom binary path. Claude Code can also route through third-party Anthropic-compatible providers. |
| **Embedded `pi` Agent** | Any OpenAI-compatible model acting as a full coding agent | Bundled with Sepio (`Pi · <Provider>`)—no extra install required. Equips API models with native file read/write, shell execution, and skill/MCP mounting. |
| **Custom AI (ACP)** | Any CLI agent speaking **Agent Client Protocol** (stdio JSON-RPC) | Register under **Settings → AI connections → Custom AI (ACP)**. Includes presets for **Cursor** (`agent acp`), **Antigravity** (`agy acp`), **CodeBuddy** (`codebuddy --acp`), **Trae** (`traecli acp serve`), and **ZCode** (`zcode-acp-server`). Verifies handshake on save and maps tool calls to Sepio's approval cards. |
| **Gemini API** | Google Gemini models | Direct connection via Gemini API key (with optional custom endpoint URL). |
| **OpenAI-Compatible API** | DeepSeek, Qwen, Kimi, Zhipu, OpenAI, local **Ollama**, etc. | Configure endpoint URL, model ID, and API key (optional for local servers like Ollama). Can also be enabled for Claude Code via **Also use with Claude Code**. |

### 2. Space Memory & Context Budget

Long multi-AI discussions quickly exhaust context windows or lose track of earlier decisions. Sepio treats context governance as a first-class system:

- **Structured Space Memory** — Automatically curates consensus into **Decisions** (including resolved plan disputes), **Constraints**, **Preferences**, **Project Facts**, **Rejected Approaches** (distinguishing user-declined options from per-model/attempt trial-and-error), **Questions / Proposals / Disagreements**, and **Task Results**. Every entry tracks reasons, verifies source citations (`#N`), and pairs with zero-token raw message archiving (`messages/<seq>.md`).
- **Cache-Friendly Layered Injection** — Orders prompts to preserve shared prefixes (`imports → L1 → history → L2/extras`), protects mandatory user constraints during budget trimming, and runs tool-less background organization on an idle debounce schedule (or via an optional low-cost global API organizer model).
- **Rolling Recaps & Auto-Handoff** — Older conversation turns roll into a versioned, user-editable recap. When a persistent session crosses its context threshold (`50%` by default, configurable per member—falling back to Sepio's built-in multi-script token estimator when an engine does not report usage), Sepio drafts a handoff brief during idle time and rotates cleanly to a fresh session.
- **Interactive Memory & Context Panels** — Member badges display live context usage rings and quota warnings. Use the **Context** panel to inspect the latest prompt breakdown or manually restart a session, and use the **Memory** panel to **Accept / Reject** proposals and disagreements, **Answer** questions, **Edit**, **Retract**, or trigger **Organize now**.

### 3. Role Cards, Teams, Skills & MCP Library

Open **Settings → Library** to manage reusable building blocks across spaces:

- **Role Cards & Preset Teams** — Ships with 7 built-in bilingual role cards and preset teams. Customize instructions, reset defaults anytime, start directly from a team on the welcome screen, or export/import cards as standalone Markdown files with preview.
- **Skills & MCP Marketplace** — All spaces share the library, and its resources survive space deletion. Sepio scans existing local tools and installs new skills in its own data directory. Select the local CLI option during installation to also link a skill into `~/.agents/skills` and `~/.claude/skills`. Before installing an MCP server, review its launch command and arguments or HTTP URL, permission mode, and requested credentials.
- **Per-Member Isolated Mounting** — Mount specific skills and MCP servers per member for embedded `pi`, Claude Code, and Codex, with automatic elevation prompts if a mutating MCP server exceeds the space's current permission tier.

### 4. Import External Conversations & Topic Handoffs

Bring context from outside Sepio into a new or existing space without repeating yourself:

- **Direct Local Session Discovery** — Scans local conversation history from **Claude Code**, **Codex**, **DeepSeek Harness**, **Gemini CLI**, **WorkBuddy / CodeBuddy**, and **ZCode** in read-only mode (never modifies original files).
- **Paste or Upload Exports** — Paste raw transcripts or drop export files (`.zip`, `.json`, `.md`, `.txt`) from **ChatGPT**, **Claude.ai**, **Gemini web**, and other tools.
- **Native Claude Code Continuation** — Branches directly from the last imported Claude Code message so the Claude member retains its prior file context, with one-click incremental sync if you continue chatting in Claude Code.
- **4 Context Handoff Modes** — Choose **Full transcript**, **Summarize older history**, **Generate a Markdown handoff doc**, or **By topic** (extracts decisions, constraints, and open items for a specific keyword into a `Topic-<name>.md` brief inside the shared folder).

> [!TIP]
> See the [Conversation Import Guide](docs/usage.md#导入别处的对话) and [Supported Import Sources](docs/importers.md) (in Chinese) for source locations and format details.

### 5. Code Review, Diff Annotations & Schedules

- **Workspace Tree & Inline Diff Annotations** — Browse, edit, and create files in the resizable right sidebar. Inspect per-turn diffs, revert individual file changes (with conflict warnings if modified later), and click or `Shift`-select diff lines to batch **inline code comments** into `@member` feedback.
- **Images & File Attachments** — Drag or paste images (`Ctrl+V` / `⌘V`) and files into the composer. Vision-capable engines receive new images directly; regular files are staged into the workspace's `attachments/` folder (and automatically excluded from Git status via `.git/info/exclude`).
- **Scheduled Automations** — Configure one-time, weekly, or fixed-interval schedules per space or globally to spin up task spaces, post prompts into chat spaces, or run read-only **optimization proposals** that append deduplicated suggestions to a target Task Space's Backlog. When schedules are active, closing the main window keeps Sepio running in the system tray / menu bar.

---

## Installation

> [!NOTE]
> This README reflects the current source tree (`v0.4.1`). Refer to [**GitHub Releases**](https://github.com/xxxpixel-x/sepio/releases/latest) for prebuilt binaries.
> **Upgrading from an earlier version (formerly Agenda)?** Installed builds use a dedicated data directory (`%APPDATA%\Sepio\data`, `~/Library/Application Support/Sepio/data`, or `~/.config/Sepio/data`). When running from source against an existing `data/` folder, pre-split legacy spaces are automatically backed up to `data/legacy-backup/<timestamp>/`.

### Prebuilt Installers

Download the installer for your platform from [**GitHub Releases**](https://github.com/xxxpixel-x/sepio/releases/latest):

| Platform | Package |
| :--- | :--- |
| **Windows 10 / 11 (x64)** | `Sepio-<version>-win-x64.exe` |
| **macOS (Apple Silicon)** | `Sepio-<version>-mac-arm64.dmg` |
| **macOS (Intel)** | `Sepio-<version>-mac-x64.dmg` |
| **Linux (x64)** | `Sepio-<version>-x86_64.AppImage` / `Sepio-<version>-linux-amd64.deb` |

<details>
<summary><strong>First-launch notes for unsigned installers (Windows / macOS / Linux)</strong></summary>

Prebuilt installers are currently not code-signed:

- **Windows**: If Microsoft Defender SmartScreen appears, click **More info → Run anyway**.
- **macOS**: Open the `.dmg`, drag **Sepio** to **Applications**, then right-click **Sepio** in Applications and choose **Open**. If macOS reports the app as damaged, run `xattr -cr /Applications/Sepio.app` in Terminal and open it again.
- **Linux (AppImage)**: Mark the binary executable before launching: `chmod +x Sepio-*.AppImage`. The AppImage embeds update metadata, so [AppImageUpdate](https://github.com/AppImageCommunity/AppImageUpdate) can update it in place from GitHub Releases.

</details>

### Run from Source

Requires **Node.js 22.19.0+** (and **Git** for parallel worktree execution in Task Spaces).

```sh
git clone https://github.com/xxxpixel-x/sepio.git
cd sepio
npm ci
npm start
```

- **Demo Mode (no AI accounts or API keys required)**:
  ```sh
  npm run mock
  ```
- **Windows Quick Launcher**: Double-click `启动.cmd` in the repository root (auto-installs dependencies on first run), or run `npm run build:launcher -- -DesktopShortcut` to build a native `Sepio.exe` launcher and desktop shortcut.

---

## Quick Start

1. **Connect your AIs** — Open **Settings → AI connections** (bottom-left). Installed and signed-in CLI tools are detected automatically; add API keys or custom ACP agents as needed.
2. **Create a space** — Click **New Space** to create a **Chat Space** or **Task Space**, start from a **Preset Team** on the welcome screen, or pick **Import Conversation**. Choose an existing project folder or let Sepio create a managed workspace folder.
3. **Collaborate & execute** — In a Chat Space, send a message or `@mention` specific members. In a Task Space, answer clarifying questions, review peer-review outcomes or adjust the dependency graph in the **Plan** tab, confirm verification commands, and start execution.
4. **Inspect, annotate & merge** — Use the resizable right sidebar (drag the edge to resize, double-click to reset) to switch between **Files**, **Changes**, **Plan / Backlog / Threads**, **Context**, and **Memory**. Annotate diffs inline, review subtask outputs, and merge completed Git task branches when ready.

> [!TIP]
> Under **Settings → General**, you can switch the UI and AI prompt language (**English**, **Chinese**, or **System default**), choose **Light / Dark** themes and **Comfortable / Compact** UI density, configure desktop notifications, prevent system sleep while AIs work, adjust the automatic context handoff threshold, and select a global memory organizer model.

---

## Permissions, Security & Data

### Workspace Permission Tiers

| Tier | Scope & Behavior |
| :--- | :--- |
| **Read only** | Inspect files and discuss without modifying any workspace files. |
| **Edit files** | Read and modify files strictly inside the shared workspace folder. |
| **Run commands** | Starts in the shared folder. Approval-capable chat engines prompt via an interactive card before running commands; engines without approval support fall back to *Edit files* in chat. |
| **Full access** | Unrestricted file and command access, including paths outside the shared folder. |

> [!IMPORTANT]
> **Embedded `pi` Security Boundary**: `pi` executes shell commands under your OS user account and can reach paths outside the shared folder. At the **Run commands** tier, every shell command and mutating MCP tool call requires one-time interactive approval; in unattended contexts without an approval channel (such as background task workers), both shell execution and mutating MCP calls are automatically disabled. Protected read-only directories (like the space memory store) remain write-protected against file tools.

### Verification, Credentials & Storage

- **Guarded Verification Commands** — Verification subprocesses strip credential environment variables (API keys, tokens, passwords, secrets, `AWS_*`), and check-definition files are fingerprinted with **SHA-256** so any modification pauses execution for your re-confirmation.
- **Credential & Snapshot Redaction** — API keys and MCP secrets are encrypted at rest via OS-level encryption (`Electron safeStorage`) whenever available. Workspace snapshots sent to direct API models omit Git-ignored files and sensitive credentials (`.env`, `.npmrc`, `.pypirc`, SSH keys, `.pem`/`.key`), and file history redacts secret contents.
- **Local Data Directories**:
  - **Installed app**: `%APPDATA%\Sepio\data` (Windows) · `~/Library/Application Support/Sepio/data` (macOS) · `~/.config/Sepio/data` (Linux)
  - **From source**: `./data/` (standard mode) · `./data-mock/` (demo mode)
- **File History & Idle Guard** — Built-in undo history tracks up to 3,000 text files (up to 1 MiB each). Stalled CLI/Pi processes (20 min idle) and stalled API streams (10 min idle) are automatically terminated so runs never hang indefinitely (customizable via `RT_IDLE_MINUTES`).

---

## Verification Status

- **Automated & Live Provider Coverage** — Embedded `pi`, Claude Code with third-party providers, automatic session handoff, long-discussion space memory, multi-round task workflows, per-member skill/MCP mounting, and ACP integration are covered by automated mock-engine test suites. End-to-end live verification across all third-party providers and ACP presets (`Cursor`, `Antigravity`, `CodeBuddy`, `Trae`, `ZCode`) is ongoing.
- **Cross-Platform Testing** — Recent releases are primarily verified on Windows. macOS and Linux installers are built continuously via GitHub Actions; full live hardware verification (including Claude Code isolated session directories, system tray, and native notifications) is ongoing. Found a bug? [Open an issue](https://github.com/xxxpixel-x/sepio/issues).

---

## Development & Documentation

```sh
# Run JS syntax checks, package metadata validation, and the automated test suite
npm run verify

# Launch desktop app with mock AI engines and isolated data-mock/ storage
npm run mock

# Package an installer for the current OS into dist/
npm run dist

# Replay a space chronologically to evaluate and compare memory organizer models
node scripts/replay-memory.mjs --space data/spaces/<id>.json --mock
```

### Documentation

- [Usage Guide](docs/usage.md) *(Chinese)*
- [Supported Import Sources & Adding Importers](docs/importers.md) *(Chinese)*
- [Architecture, Development & Release Guide](docs/development.md) *(Chinese)*
- [Contributing Guide](CONTRIBUTING.md) *(Includes English instructions for adding translations)*

---

## License & Acknowledgements

Released under the [MIT License](LICENSE).

- AI provider brand icons are provided by [LobeHub](public/icons/LICENSE.md).
- The Coordinator / Worker architecture and subtask dependency graph in Task Spaces were inspired by [Orca](https://github.com/stablyai/orca).
- See [Third-Party Notices](THIRD_PARTY_NOTICES.md) for full attribution and license details.
