# Manifest reference (API v1)

Strict validation lives in `electron/plugin-manifest.ts` (zod). Purely declarative bundles keep loading through `plugins-service.ts`; anything with `entry`, `apiVersion`, `mcp`, or `mcp.json` must pass strict validation.

```json
{
  "id": "nexus.database-tools",
  "name": "Database Tools",
  "version": "1.0.0",
  "apiVersion": "1",
  "description": "Database inspection, custom tool, and MCP server",
  "capabilities": ["tools", "mcp", "commands", "skills"],
  "modes": ["code", "home"],
  "permissions": ["workspace.read", "mcp.connect"],
  "entry": "./dist/index.js",
  "dependencies": {},
  "minAppVersion": "0.4.5",
  "ui": [{ "slot": "modal", "title": "Query Inspector", "entry": "./ui/inspector.html" }]
}
```

## Fields

| Field | Required | Rules |
|---|---|---|
| `id` | yes | `[a-z0-9._-]{1,64}`, must match the bundle id on install |
| `name` | yes | 1–80 chars |
| `version` | no (default `0.1.0`) | lenient semver (`1`, `1.2`, `1.2.3` + prerelease) |
| `apiVersion` | no (default `"1"`) | must be `"1"`; anything else rejected |
| `description`/`author` | no | ≤500 / ≤120 chars |
| `capabilities` | yes (≥1) | `skills`, `agents`, `commands`, `rules`, `tools`, `mcp`, `hooks`, `services`, `ui`; unknown rejected |
| `modes` | no | omitted = all modes (implicit); `[]` = all modes (explicit); otherwise 1–3 of `home`, `code`, `notebook`. Unknown modes rejected. |
| `permissions` | no (default `[]`) | known permissions (see `permissions-security.md`); unknown rejected |
| `entry` | required for `tools`/`services`/`ui` | relative `.js/.mjs/.cjs` inside plugin dir; no `..`, no absolute, no URL, no hidden files; ≤256KB |
| `mcp` | no | optional array of inline MCP server specs (requires `"mcp"` capability); plugins may also ship `mcp.json` or `.mcp.json` |
| `dependencies` | no | `{ "<plugin-id>": "<constraint>" }`; missing dep blocks enable |
| `minAppVersion` | no | semver; enable fails when running app is older |
| `ui` | no | requires `"ui"` capability; slot `"modal"` |

## Capability ↔ contents

- `tools`/`services` without `entry` → rejected.
- `entry` without an executable capability (`tools`/`services`/`ui`) → rejected.
- `mcp` entries inline without `"mcp"` capability → rejected.
- Declarative folders (`skills/`, `agents/`, `commands/`, `rules/`, `hooks.json`) and `mcp.json`/`.mcp.json` are checked by `scripts/validate-plugin.mjs`.

## Modes semantics

`manifestAppliesToMode()`: omitted or `[]` → true for every mode (`home`, `code`, `notebook`). Explicit list → only those modes. Invalid input is never treated as "all".
