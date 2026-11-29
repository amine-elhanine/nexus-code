# SDK reference (v1)

Import surface: **only** `electron/plugin-api.ts` (or the frozen `nexus` global inside the out-of-process runner). Version: `PLUGIN_SDK_VERSION = "1"`.

## Entry shape

Either top-level calls or CommonJS factory exports (`module.exports = (nexus) => ...` / `exports.default = definePlugin(...)`) work in `entry`:

```js
// dist/index.js
"use strict";

nexus.registerTool({
  name: "greet",
  description: "Greet someone by name",
  parameters: {
    type: "object",
    properties: {
      name: { type: "string", description: "Person to greet" },
    },
    required: ["name"],
  },
  requiresApproval: false,
  handler: async (args) => {
    const prev = await nexus.storage.get("lastGreeted");
    return { greeting: `Hello, ${args.name}!`, previous: prev ?? null };
  },
});

nexus.registerCommand({
  name: "hello",
  description: "Say hello",
  promptTemplate: "Greet {{input}} concisely.",
});
```

## registerTool

```ts
nexus.registerTool({
  name: "greet",                 // [a-z0-9._-], unique per plugin
  description: "Greet someone",  // shown to the model + UI
  parameters: {                  // optional JSON Schema (type: "object") sent to the model
    type: "object",
    properties: { ... },
    required: ["..."],
  },
  modes: ["home", "code"],       // optional; clamped to manifest modes
  permissions: [],               // optional; subset of approved manifest grants
  requiresApproval: false,       // default true (ask every call)
  timeoutMs: 30000,              // 1000–120000
  handler: (args, ctx) => ...,   // async or sync handler in the runner
});
```

Execution boundary (`electron/tool-executor.ts`): arg object + required-parameter validation → mode gate → permission gate → `tool:before` policy hooks (monotonic deny) → approval → timeout/cancellation (process killed on timeout) → secret redaction.

## Host-mediated capabilities

Plugins have NO direct Node `fs`/`process`/`fetch`/`require` access. Instead, the frozen `nexus` global provides host-checked RPC namespaces (`electron/plugin-host-bridge.ts`):

- `nexus.storage` — per-plugin persisted key/value store (1MB cap): `get(key)`, `list()`, and (requires `storage.write`) `set(key, val)`, `delete(key)`.
- `nexus.fetch(url, init)` — requires `network.fetch`; routed through Nexus SSRF/DNS-rebind guard (`safePublicFetch`), 1MB response cap, 30s max timeout.
- `nexus.workspace` — requires `workspace.read`; `readFile(relPath)` and `listFiles(relDir?)` use `safePath` containment and block secret dotfiles (`.env`, `.npmrc`, `id_rsa`, `.git/config`).
- `nexus.config.get(key)` — requires `config.read`; non-secret settings allowlist only (`platform`, `arch`, `theme`, `commandSandbox`, `searchBackend`).

## registerCommand & registerContextProvider

```ts
nexus.registerCommand({
  name: "hello",
  description: "Say hello",
  promptTemplate: "Greet {{input}}",
  modes: ["home", "code"],
});

nexus.registerContextProvider(
  { name: "repo-facts", description: "Inject lightweight summary", modes: ["code"] },
  async (ctx) => "Branch info or plugin notes..."
);
```

## on(event, handler)

Live cross-process events: `run:start`, `run:end`, `tool:before`, `tool:after`, `task:completed`, `task:failed`.

- Policy (`tool:before`): returning `"deny"` or `{ verdict: "deny", reason }` blocks tool execution monotonically.
- Observational events emit diagnostics only.

## UI contributions (modal)

```json
"ui": [{ "slot": "modal", "title": "Calendar", "entry": "./ui/calendar.html" }]
```

Static HTML (≤512KB) mounted in `sandbox="allow-scripts"` iframe (`PluginUiModal.tsx`) with opaque origin and `window.nexusPlugin` (`callTool`, `close`, `log`).
