# Nexus Plugin Platform (API v1)

Nexus plugins revolve around **6 core building blocks**:

1. **Skills** (`skills/`) — procedural knowledge and domain playbooks (`SKILL.md`).
2. **Commands** (`commands/` or `nexus.registerCommand`) — custom `/slash` commands with prompt templates.
3. **Sub-agents** (`agents/`) — specialized delegate agents (`.md` agent definitions).
4. **Rules** (`rules/`) — workspace standards and coding conventions (scoped by `modes` when specified).
5. **Tools** (`entry` JS with `nexus.registerTool`) — custom tools running out-of-process under Node 24 `--permission` with JSON Schema `parameters`, permission checks, and host-mediated capability RPCs.
6. **MCP servers** (`mcp.json`, `.mcp.json`, or `manifest.mcp`) — bundled Model Context Protocol servers (stdio / HTTP / SSE) managed with explicit user approval and encrypted secret storage.

Lifecycle hooks (`hooks.json`, `nexus.on("tool:before")`) and sandboxed `modal` UIs remain supported for compatibility and extension workflows.

Principle: **plugins depend on stable public contracts, not on Nexus internals.** A plugin must never import `agent-service`, `store`, or other internal modules directly.

## What lives where

- `electron/plugin-api.ts` — public TypeScript contract for SDK v1 (`ExtensionAPI`).
- `electron/plugin-manifest.ts` — strict manifest validation (zod).
- `electron/plugin-mcp.ts` — plugin `mcp.json` / inline `mcp` parser, `${PLUGIN_DIR}` containment, and encrypted `${SECRET}` resolution.
- `electron/capability-registry.ts` — tools, commands, MCP servers, modal UI, services.
- `electron/plugin-events.ts` — observational events + monotonic policy hooks.
- `electron/plugin-permissions.ts` — least-privilege grants, host-enforced.
- `electron/tool-executor.ts` — centralized tool execution boundary.
- `electron/plugin-process-host.ts` + `electron/plugin-runner.cjs` + `electron/plugin-host-bridge.ts` — out-of-process runner with Node 24 `--permission` and host-mediated `storage`/`fetch`/`workspace`/`config` RPCs.
- `electron/plugin-lifecycle.ts` — discover → enable → disable → dispose + startup discovery & persisted state hydration.
- `electron/plugins-service.ts` — declarative bundles + marketplace install (archive limits, id-match check, rollback-safe updates).

## Plugin kinds

1. **Declarative** (no code): `skills/`, `agents/`, `commands/`, `rules/`, `hooks.json`. Data only — active immediately on install (workspace `hooks.json` stays SHA-256 trust-gated).
2. **Managed (Tools & MCP)** (API v1): `manifest.json` with `entry` tools, bundled `mcp.json` / `manifest.mcp` servers, or `modal` UI. Discovered at startup & install, persisted encrypted across restarts, and gated behind explicit permission & secret approval in **Settings → Plugins → Managed Extensions**.

## Quick links

- `manifest.md` — manifest reference + modes/permissions/entry/mcp rules.
- `sdk.md` — ExtensionAPI reference, `parameters` JSON Schema, and `nexus.storage/fetch/workspace/config`.
- `mcp.md` — bundling MCP servers inside plugins, `${PLUGIN_DIR}`, and `${SECRET}` placeholders.
- `permissions-security.md` — permission model, approvals, Node 24 `--permission` isolation, and honest boundaries.
- `development.md` — templates, local dev, `validate-plugin` script, versioning.
- `marketplace.md` — management UI, Managed Extensions approval, encrypted keys, updates/rollback.
- `compatibility.md` — API version policy + migration notes.
- `known-limitations.md` — what is NOT done yet.
