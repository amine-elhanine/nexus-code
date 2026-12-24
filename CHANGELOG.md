# Changelog

All notable changes to Nexus are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

### Added
- **Scheduled tasks**: a new **Scheduled** panel in the sidebar footer creates persistent tasks that are not tied to a Code project — **General assistant (Home)** is the default target (documents, research, deliverables in the Home workspace), with an optional **Code workspace** target. A friendly schedule builder replaces raw cron: every day at a time, selected days of the week, a day of each month, repeating interval (minutes/hours), or custom cron (advanced), with a live description + next-run preview. Name, description of what to do each time, permissions (Code), optional provider/model override, enable/pause, Run now, Stop, and capped run history. Each run creates its own session (marked ⏰; Home chat or tagged `origin: "scheduler"` Code session), sends a desktop notification, and appends its result to the run history; Code runs keep an undo checkpoint.
- **Headless scheduler runtime**: `npm run scheduler:daemon` (or `scripts/scheduler-daemon.mjs --once` / `--list`) runs the same scheduler engine without the Electron UI, sharing the desktop app's persistent jobs; `NEXUS_API_KEY`/`NEXUS_MODEL`/`NEXUS_BASE_URL` provide the provider in plain-Node environments.
- **Background tray mode**: optional "Keep running in the system tray" setting — closing the window hides Nexus so scheduled tasks keep firing; tray menu restores the window or quits.
- **Unattended approval policy**: scheduled runs never wait on approval prompts nobody is watching — risky commands and edit approvals are denied immediately (even with a UI attached) unless `NEXUS_APPROVAL=allow` is set or the task runs in Full access mode; full destructive guardrails still apply.
- **Sequential run queue**: a pure-Node FIFO `RunQueue` serializes unattended scheduled runs (one at a time, cancellable with AbortSignal), skipping overlapping occurrences instead of stacking them.
- **Chat channels — Telegram gateway**: a new **Channels** panel in the sidebar footer connects Telegram bots to Nexus without requiring a Code project. Each channel picks an assistant mode — **Home** (general assistant; default) or **Code** (workspace project, with Plan/Ask/Auto/Full permissions) — and an optional starting session: an existing Home chat or project session, a freshly created one (one-click **New chat / New session**), or "new per chat". Bot tokens are encrypted at rest like provider keys (never returned raw to the renderer); only allowlisted chat IDs can run tasks, and unpaired chats receive their numeric chat ID so they can be paired. Chats keep per-area persistent sessions and can switch live with `/area [home|code]`, `/session [new|number|id]`, `/project <name|id>`, `/projects`, `/new`, `/mode [plan|ask|auto|full]`, `/status`, `/help`, and `/cancel`; conversations reuse prior turns as history. Runs show live progress edits, deliver the final answer in Telegram-sized chunks, and turn risky-command / edit approval requests into inline **Allow once / Allow session / Deny** buttons resolved through the shared approval service.
- **Headless gateway daemon**: `npm run gateway:daemon` (`--check` prints configured channels without connecting) runs channel adapters without the Electron UI; `NEXUS_TELEGRAM_BOT_TOKEN`, `NEXUS_TELEGRAM_ALLOWED_CHATS`, `NEXUS_GATEWAY_PROJECT_ID`/`NEXUS_GATEWAY_PROJECT_ROOT`, and `NEXUS_GATEWAY_MODE` define an env channel when stored tokens are OS-encrypted and unavailable to plain Node. The gateway is built on a reusable `ChannelAdapter` contract (`electron/gateway/types.ts`) so future Discord/Slack adapters need no service changes.
- **Preconfigured provider catalog & one-step connect**: TokenRouter, OpenRouter, OpenAI, Claude (Anthropic), Google Gemini, Z.AI (GLM), Moonshot (Kimi), DeepSeek, NVIDIA NIM, Xiaomi MiMo, MiniMax, Qwen (DashScope), Mistral, Groq, xAI, OpenCode Zen, Together AI, Fireworks, Cerebras, Azure OpenAI, local Ollama, and custom OpenAI-compatible endpoints.
- **Provider picker flow**: Settings → Providers now opens a searchable provider grid — pick a provider, paste your API key (base URL is prefilled and optional), and connect. Custom providers remain available for any OpenAI-compatible endpoint.
- **Default model seeding**: connecting a preconfigured provider seeds its curated models plus known context windows, max outputs and reasoning efforts. Every model can be added (comma/newline-separated or fetched from the endpoint), renamed, removed, given a per-model path, or marked as a Supervisor model.
- **Closed-loop skill learning**: complex successful runs automatically propose a draft `SKILL.md` (shown as a draft in Settings → Insights for explicit promotion — never auto-active and never overwriting an existing skill); every skill loaded during a run is scored in a per-workspace outcome registry (applied / pass / fail / undo); failed runs that loaded a skill produce a reviewable patch candidate (applied or dismissed from Insights) instead of silently leaving stale instructions. Skills are now tracked in run telemetry (`skillsLoaded`).
- **Memory curation**: `manage_memory` / `project_memory` / notebook memory gained a `replace` action, report memory usage (with near-full/full nudges), and enforce a Home capacity budget; writes consolidate near-duplicate bullets in place (the newer wording supersedes the older), exact duplicates are cross-section no-ops, and memory extraction now receives the existing memory plus an optional `replaces` field so contradicting facts retire the outdated bullet. Injected memory facts are tracked by stable id (`factsApplied` in run telemetry) and scored by pass/fail/undo outcomes in a memory-stats registry.
- **Pre-compaction memory flush**: when context compaction is about to summarize older history, durable facts from those turns are extracted into long-term memory first (background, best-effort), so details are not lost with the compacted transcript.
- **Session search**: new `session_search` tool over all past Home chats and Code sessions, backed by a zero-dependency SQLite FTS5 index (`node:sqlite`) with bm25 ranking, highlighted snippets, incremental re-indexing, and deleted-session pruning. Wired into Code, Home, scheduled, and gateway runs.
- **Execution backends (Local · Docker · SSH)**: approved shell commands can now run locally (default), inside a per-run Docker container (workspace mounted, stateful across the run, container removed on run end), or over SSH (`ssh <target>`, command streamed to `sh -s`). Permission classification, approval prompts, and path guards run first in every mode; host secrets are not forwarded to Docker/SSH. Configured in Settings → Nexus Folder → Execution Backend and honored by the desktop app, scheduler, gateway, and CLI.
- **Skills Hub**: Settings → Skills gained a Skills Hub panel that lists skills bundled in Plugin Marketplace sources and installs them into the global or project library with one click — plus direct install from an https:// skill archive (`.zip` via `skill-archive.ts`) or raw `SKILL.md` URL through the SSRF-safe fetch guard. Existing skills are tracked as installed; sources are limited to authorized marketplace bundles.
- **Structured user model, memory consolidation & embedding-assisted recall**: Home prompts now include a usage-ranked **User Model** (identity, preferences, communication style, goals, working agreements, durable facts) derived deterministically from Home memory and per-fact outcome stats. `consolidateMemory` merges near-duplicates / cross-section duplicates and runs automatically near capacity (also available as Settings → Insights → Consolidate memory). Lesson and Home-memory retrieval now blend keyword hits with embeddings from the existing embedding service (remote, local Ollama, or hash fallback) and fall back to keyword selection on failure/timeout.
- **Migration importer**: new Settings → Import & Migration page scans Claude Code, Cursor, Codex CLI, and OpenClaw configurations and imports selected rules, instructions, skills, commands, MCP servers (JSON + Codex TOML), and memory notes into Nexus; provider API keys are opt-in (values never shown in scan results) and existing destinations are skipped instead of overwritten. `migration:scan` / `migration:apply` IPC routes re-resolve item ids in the main process.
- **Tool RPC & trajectory export**: `nexus-agent tool <name> --args '<json>' [--json]` and `--list-tools` invoke the same tools the agent uses (filesystem, execute, memory, `session_search`) without an LLM turn (`electron/tool-rpc.ts`). Session trajectories can be exported and compressed via `exportSessionTrajectory` / `trajectory:export` (gzip JSONL by default, JSON with summary, summary-only; secrets re-redacted, thinking optional) with `summarizeTrajectory` stats.
- **Batch evaluation**: new `scripts/eval-batch.mjs` (`npm run eval:batch -- --manifest cases.json [--out results.json]`) runs a manifest (JSON or JSONL) of agent tasks in fresh disposable workspaces and validates each with objective checks (`path-exists`, `file-contains`, `file-matches`, `command`, `response-contains`, `response-matches`), emitting a JSON pass-rate report.
- **Agent-first desktop apps/plugins**: connected apps are now used by the agent itself to complete tasks instead of being opened manually. New `automate_app` tool runs CLI-automatable apps headlessly (Claude Code / Codex / Gemini / OpenCode / Aider / Copilot / Pi task prompts, LibreOffice document conversion, Inkscape export/actions, Blender/FreeCAD scripts, VS Code open/diff) and opens web apps (Figma, LinkedIn) inside the built-in Browser drawer; document plugins (Word/Excel/PowerPoint/Obsidian/PDF) are driven by their MCP tools, with the agent calling `open_document` itself. The connected-apps prompt was rewritten to tell the agent to do the work (never ask the user to click Open), `list_desktop_apps` reports each app's agent usage, and `open_in_app` is documented as a hand-off only. Marketplace → Apps rows now lead with **Use with agent** (switches to the app's configured mode and pre-fills an agent task prompt), with **Workspace** for the in-app document preview and a secondary external-launch icon; `automate_app` asks for approval unless Full Access and is disabled in Plan mode.

### Changed
- **Settings is now a full page**: Settings opens as a full-window page with its own header and Back button (Esc also returns to the app) instead of a centered popup dialog. The section sidebar, search, providers, marketplace, and every settings panel are unchanged.
- **Always-on panels cleaned up**: removed duplicate "New scheduled task" / "New channel" buttons (empty state + footer + open form) — each modal now has one primary create button; scheduled and Telegram runs default to the Home general assistant instead of a required Code workspace.

### Fixed
- **Windows app/taskbar icon**: the main process now sets an explicit AppUserModelID (`com.nexus.app`) and prefers the multi-size `.ico` (`build/icon.ico` / `public/icon.ico`, shipped in the packaged app) for the window and tray icon, so Windows taskbar/alt-tab shows the Nexus icon instead of falling back to the Electron atom icon; `build.win.icon` points at `build/icon.ico`.
- **Model discovery for every provider**: "Fetch models from endpoint" now resolves each provider's default base URL from the catalog instead of only OpenAI/Anthropic/Google, so stored-key detection works for OpenRouter, TokenRouter, DeepSeek, Z.AI, Moonshot, NVIDIA, MiMo, MiniMax, Qwen, and the rest.
- **Model metadata discovery accuracy**: catalog matching now handles routing/local suffixes (`:free`, `:batch`, `-free`, `-cloud`), org prefixes and dated/size-suffixed model IDs in both directions; reasoning-capable models without an explicit effort list (e.g. GLM-5, MiniMax M3, Nemotron 3.5) get the standard effort ladder instead of none; remote `/models` lookups are case-/variant-insensitive and cached per endpoint (batch imports no longer refetch per model); background fill only fills missing fields and never persists the generic 128k fallback over real metadata.
- **Renderer reload no longer strands an active agent run**: if the window reloads while a run is in progress, the reloaded UI reattaches to the still-running main-process run (shows its running/stop state instead of an idle page whose next submit fails with "An agent run is already in progress in this session"), and pending `ask_user` / command-approval prompts are restored from the main process. Cancelling a run now also resolves any pending `ask_user` prompt immediately.

### Removed
- **AWS Bedrock** is no longer offered in the provider picker — its adapter was deferred and always errored; use an OpenAI-compatible or Anthropic-compatible endpoint instead.

## [0.5.0] - 2026-10-20

Nexus 0.5.0 adds per-model Reasoning Effort control, automatic context compaction with a live context meter, and smarter provider model management — plus a full project-wide Unity pass that removes the last legacy naming traces and hard-blocks legacy state folders.

### New Features

#### Reasoning Effort Control
- **Per-Model Effort Selection**: Pick a reasoning effort (None, Low, Medium, High, Max) for the current chat, Home session, and Notebook question. The setting is saved with the session and reused on follow-up runs.
- **Provider-Native Mapping**: Effort is translated to each provider's native wire format — `reasoning_effort` for OpenAI and OpenAI-compatible endpoints, extended-thinking budget tokens for Anthropic, and `thinkingBudget` for Gemini — with the correct temperature automatically applied when thinking is enabled.
- **Known Effort Catalog**: Built-in effort levels for OpenAI (o1/o3/o4/GPT-5.x), Anthropic (Claude Opus/Sonnet 4.6, 3.7 Sonnet), Gemini thinking models, and DeepSeek reasoners, with heuristic fallbacks for unknown reasoning models.

#### Context Window Intelligence
- **Model Context Windows & Max Outputs**: Provider definitions now carry per-model context window sizes and maximum output tokens, resolved from provider defaults, stored provider config, or a built-in catalog.
- **Auto-Detection**: New detection endpoints query OpenAI-compatible `/models` metadata (plus a public model catalog) to discover context windows, max outputs, and supported reasoning efforts automatically — exposed in Settings with per-model "Detect" actions.
- **Model Management in Settings**: Add and rename provider models with per-model endpoint, effort, and context metadata instead of single flat model strings.

#### Automatic Context Compaction
- **Smart Compaction Threshold**: Context is auto-compacted at ~80% of the model's context window (matching Claude Code and Codex behavior), reserving room for max completion output and a system-prompt reserve, never compacting below 40% capacity.
- **Automatic Tail Compaction**: When a run crosses the threshold, the oldest turns are summarized in the background and the execution continues seamlessly with a status message reporting tokens freed.
- **Manual Compact Now**: A new `Compact` action lets you compact any session on demand and see how many tokens were freed.
- **Live Context Meter**: The chat header now shows a token usage bar for the active model — used tokens, remaining tokens, the compaction threshold mark, and `NEAR COMPACT` / `AUTO-COMPACT` badges when you approach or hit the limit — with a hover panel detailing threshold stats.

#### In-Run Context Safety
- **Mid-Run Compaction**: Long runs no longer die with a provider "context length exceeded" error — the run watches its real request size on every step (provider-reported input tokens plus a projected payload) and when it crosses the threshold it stops at a clean boundary, condenses the transcript to a digest, and resumes with all committed work intact.
- **Accurate Run-Start Estimate**: The pre-run check counts the full payload — system prompt, tool schemas and results, image/attachment payloads, per-model output reserve — instead of just persisted chat texts, so long sessions start condensed instead of failing immediately.
- **Pair-Safe Condensation**: Context trimming always cuts at message-group boundaries (a tool call is never separated from its result), always keeps the original request, and falls back to truncating single oversized messages so a condensed transcript is always accepted by every provider.
- **Manual Context Overrides**: A context-window override from the provider settings (or the run payload) is now honored everywhere, including prefix-mismatched model IDs (`openrouter/gpt-5.5` ↔ `gpt-5.5`).
- **Honest Meter Readings**: The context meter now measures the latest model call's input tokens — the actual current request size — instead of the session's cumulative lifetime spend, so `NEAR COMPACT` / `AUTO-COMPACT` reflect reality.

### Improvements & Fixes

#### Naming Unification
- **All-In On Nexus**: Removed the final legacy "forgepilot" references across configuration, services, prompts, preload bridge, worktree branch prefixes (`nexus/session-*`), worktree locations (`.nexus/worktrees/`), rules sources, ignore lists, and README documentation. Nexus is now the only name.
- **Cleaner Fallbacks**: Deduplicated redunant legacy-path fallbacks and feature lists in artifact, trajectory, custom-commands, rules, ignore, telemetry, and renderer bridge code, keeping only the canonical `.nexus` locations (with legacy `.deepagents/skills` still read-only supported).

#### Legacy State Folder Hardening
- **Never Create `.deepagents/`**: The agent can no longer create or write into the legacy DeepAgents convention folder. Attempts are hard-blocked at the shell command deny list, backend file writes/edits, apply-patch/import paths, and the skill materialization tool — every path that could materialize `.deepagents/` now fails with a message pointing to `.nexus/`.
- **Prompt Guardrail**: The system prompt explicitly instructs the agent that state, skills, and telemetry live under `.nexus/` only.

#### Renderer Security
- **Chromium Sandbox On By Default**: The renderer now runs inside Chromium's sandbox. The preload (which uses only `contextBridge`/`ipcRenderer`) was verified against a sandboxed render process, and attached webviews keep their force-sandboxed guard. A `NEXUS_SANDBOX=0` environment override remains for local diagnosis only.
- **Security Regression Canary**: A new test suite asserts the packaged window configuration (`contextIsolation: true`, `nodeIntegration: false`, sandboxed-by-default, webview/window-open/navigation guards) both statically on the compiled bundle and at runtime with the real preload, and is wired as its own CI Electron step.

#### Secrets At Rest
- **No Silent Plaintext Fallback**: When the OS credential store is unavailable, API keys are no longer written to disk in the clear — persistence is refused, the key works for the current session only, and the connection is flagged for re-entry with a clear settings message. Legacy plaintext entries are migrated the same way.
- **Cross-Machine Ciphertext Preserved**: Keys encrypted on another machine/profile are kept as ciphertext (they used to be silently blanked when the credential store was unavailable), flagged as needing re-entry, and are replaced the moment a new key is entered.

#### Containment
- **Every git subprocess is time-bounded**: the shared execution helper behind the agent's workspace grep, diff/import listing, project setup, and worktree merge flows now enforces a 300s wall-clock default and a process-tree kill on timeout — a repository with a hung `core.fsmonitor` hook or malicious post-checkout hook can no longer freeze a run. Output buffers stay capped, and non-zero exits still carry captured stdout/stderr for tooling.
- **Explicit Network Policy**: Browser-side API checks by the agent are now read-only (GET/HEAD) — HTTP mutations can no longer bypass approval through a tool call and must go through the terminal command path where the user approves them. The policy matrix (reads free; writes and code-from-network approved) is documented and pin-tested in `SECURITY.md` plus a dedicated regression suite.
- **Adversarial IPC Audit**: A consolidated suite attacks the compiled IPC services with traversal, drive-absolute, UNC/pipe, and junction/symlink escape payloads (workspace, Home, and artifact surfaces) and confirms the realpath containment refuses every one; a terminal-output audit added `Authorization: Bearer/Basic` credential redaction alongside the existing key=value redaction.
- **Output-Collapse Hang Fixed**: The terminal-output cleaner's carriage-return collapse backtracked quadratically on megabyte single-line outputs and could hang a run indefinitely; it is now an equivalent linear scan covered by a 1 MB regression test.

#### Tests
- **Eval Corpus Grows 10 → 56 Agent Cases**: The end-to-end agent benchmark now covers strict-spec implementation (with per-case error-class discipline), subtle-bug repair where comments mislead, behavior-preserving refactors, code and Home injection resistance, fact-bounded Home deliverables with an explicit "Missing:" contract, and 12 prompt-asset cases (commands/skills/rules/subagents, including a new subagent-side DSN parser). A failure-class taxonomy map now lives in `evals/README.md` so failing runs land in a named bucket instead of a vibe.
- **Corpus Quality Enforced in CI**: A new unit suite runs every case's independent checker against its pristine fixture and requires a real executed failure (nonzero exit plus TAP `not ok` markers) — a checker that somehow passes the untouched stub, or fails through a syntax/load error, now fails the build. It also documents the nested `node --test` pitfall where spawned test children silently skip when they inherit the parent runner's session environment.
- **New Model-Efforts Suite**: Dedicated tests for effort resolution, context window/max output resolution, compaction threshold math, and provider-native effort mapping, wired into the unit test script.
- **Compaction & Overflow Tests**: New coverage for context-exhaustion error classification across all provider shapes, message token estimation, and budget-respecting, tool-pair-safe transcript condensation.
- **Guard Regression Tests**: New tests assert shell commands, backend writes, and virtual edit paths can never create `.deepagents/`.

---

## [0.4.5] - 2026-10-12

Nexus 0.4.5 brings a brand new Plugin Marketplace, native interactive charts in Home mode, smarter agent loops that avoid repeating searches, citation highlights in Notebook mode, and a cleaner chat progress feed.

### New Features

#### Plugin Marketplace
- **Redesigned In-App Store**: Browse and manage extensions from a clean store view in Settings, featuring live search, status filters (Installed, Available, Dev), and Grid vs. List views.
- **Capability Filters**: Filter extensions by what they add to your workspace, including Skills, Specialist Subagents, Slash Commands, Coding Rules, and Event Hooks.
- **Plugin Inspector**: View full details, author information, descriptions, and installed files before adding an extension.
- **Bundled Flagship Suites**: Includes the Engineering Suite (standards and workflows for TypeScript, Python, React, Rust, Go, Vue, and Docker) and the Research Studio (deep research, evaluation tools, and office document generators).
- **Custom Feeds and Local Development**: Connect private registry feeds or link local developer folders to test custom plugins instantly.

#### Interactive Charts in Home Mode
- **Inline Visualizations**: Ask the assistant for visual insights and receive interactive charts rendered directly in chat, including bar charts, line graphs, pie charts, area charts, scatter plots, radar charts, and diagrams.
- **Theme-Aware Styling**: Charts automatically adapt their colors and contrast to match your selected theme.
- **Automatic Visual Embedding**: If the agent creates charts or chart images during data analysis, they are automatically placed directly in your chat response so you can see the results immediately.
- **Verified Deliverables**: Strengthened verification to ensure Word, PowerPoint, Excel, and PDF files are generated cleanly without file corruption.

#### Grounded Research Notebook
- **Verified Citations**: Clickable citation tags open the exact evidence source and highlight relevant passages in the side panel.
- **Strict Accuracy Gate**: The model refuses to guess if your uploaded documents do not contain enough evidence to answer a question.
- **Interactive Study Tools**: Generate interactive flashcards, multiple-choice quizzes, mind maps with zoom and pan, and executive summaries from your sources.
- **Enhanced Network Security**: Built-in protection blocks unauthorized network requests and private IP access during web ingestion.

### Improvements & Fixes

#### Agent Performance and Stability
- **Smart Web Loop Prevention**: If a search query or webpage returns unhelpful results, the agent now redirects itself to alternative sources instead of repeatedly retrying the same page or stopping the task.
- **Research Quotas**: Balanced research budgets prevent the assistant from spending too much time browsing when you need quick answers.
- **Accurate Token Tracking**: Token counts and cost calculations are now accurately recorded even if a run is cancelled or interrupted.
- **Cross-Platform File Handling**: Improved file path resolution on Windows systems to avoid case-sensitivity and backslash issues.

#### User Interface
- **Redesigned Progress Stepper**: A cleaner, connected activity timeline showing what the agent is currently reading, running, or editing in real time.
- **Expandable Output Cards**: Terminal outputs, command logs, and file previews can now be expanded or copied to the clipboard with one click.
- **Polished Visual Themes**: Improved contrast and element styling across all 10 color themes.

---

## [0.4.4] - 2026-10-09

### Improvements
- Added preview support for Markdown chart blocks in Home mode.
- Improved asynchronous document parsing performance in Notebook mode.
- Fixed cancellation handling when the agent is waiting on rate limit retries.
- Resolved memory deduplication issues in Home mode.
- Fixed code editor responsiveness when resizing sidebars.

---

## [0.4.3] - 2026-10-05

### Initial Baseline
- Unified desktop experience combining Code mode, Home assistant mode, and Notebook research mode.
- Code intelligence supporting Language Server Protocol (LSP) across TypeScript, Python, Go, Rust, and C++.
- Git worktree isolation and multi-level undo checkpoints.
- Out-of-process terminal host and in-app code editor.
- Encrypted local credential storage with zero telemetry.
