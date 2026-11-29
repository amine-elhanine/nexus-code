# Permissions & security model

## Permission model (least privilege)

Known permissions (`electron/plugin-permissions.ts`):

`workspace.read`, `workspace.write`, `fs.read`, `fs.write`,
`shell.execute`, `network.fetch`, `mcp.connect`,
`ui.contribute`, `storage.write`, `background.execute`, `config.read`.

There is intentionally NO `secrets.read`: plugins never receive raw credentials. Unknown permissions in a manifest are rejected at validation.

- Declare in `manifest.permissions`; the user approves the exact set (and any required MCP secrets) at enable time.
- Persisted enablement (`pluginStates` in `store.ts`) remembers previously approved permissions; if a plugin update requests NEW permissions, auto-hydration refuses to grant them and leaves the plugin disabled/failed until the user re-approves.
- Host enforces permissions on every tool execution and every host bridge call (`requirePermission` / `hasPermissions`).
- No self-escalation: `tryDowngradePermissions` only shrinks grants.

## Approvals

Sensitive tools (`requiresApproval: true`, the default) need per-call user approval through the Nexus approval channel. No approval channel → denied.

## Isolation

| Kind | Where it runs | Trust & Confinement |
|---|---|---|
| Declarative (`skills/agents/commands/rules`, modal static HTML) | in-process as data (HTML in opaque-origin `sandbox="allow-scripts"` iframe) | safe by construction |
| Executable `entry` JS (`tools`/`services`) | separate OS child process (`plugin-runner.cjs`) spawned with **Node 24 `--permission`** (`--allow-fs-read` scoped strictly to runner & plugin dirs; `fs.write`/child spawn denied OS-wide with `ERR_ACCESS_DENIED`), secret-scrubbed env (`child-env.ts`), `node:vm`, 4MB stdout cap, host timeouts kill child tree (`taskkill /T /F` on Windows) | untrusted: requires explicit enable + review; capability RPCs pass host permission/SSRF/secret-dotfile guards |
| Bundled MCP (`mcp.json` / `manifest.mcp`) | managed external MCP client (`agentcore/mcp.ts`); `stdio` commands or HTTP/SSE endpoints | untrusted until explicitly enabled with secret prompts; torn down via `invalidateMcpCache()` on disable/uninstall |

## Hook security

- `hooks.json` in project roots and project-local `.nexus/plugins/*/hooks.json` require SHA-256 user trust approval (`discoverTrustedHooks`).
- Shell hooks receive `NEXUS_PLUGIN_DIR` in their environment when loaded from a plugin and secret-scrubbed env (`child-env.ts`).
- `tool:before` denials aggregate monotonically (first denial wins).

## Install integrity

- HTTPS-only remote bundles; `http://`, `file:`, `data:` rejected.
- Zip-slip guards, ≤500 files, ≤25MB download, ≤50MB expanded, listing-id match check, rollback-safe backup/swap.
- Secrets encrypted at rest via OS credential vault (`safeStorage`), masked (`********`) in IPC responses.
