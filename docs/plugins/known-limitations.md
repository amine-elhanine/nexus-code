# Known limitations & honest boundaries

Completed in this architecture: 6 core plugin types (`skills`, `commands`, `agents`, `tools`, `rules`, `mcp`) plus compatible `hooks`/`modal` UI, strict manifest & MCP validation, Node 24 `--permission` out-of-process runner with host capability RPCs (`storage`, `fetch`, `workspace`, `config`), startup discovery & encrypted persistence, tool JSON Schema `parameters`, live cross-process `on()` events & context providers, and MCP Settings visibility.

## Current limitations

- **Code/Home vs Notebook parity**: Skills, rules, commands, subagents, tools, and MCP plugins apply cleanly across `home` and `code` modes (and are filtered by `modes` where applicable). Notebook document pipelines do not bind general agent plugin tools or MCP servers.
- **UI contributions**: Only the `modal` slot renders (`PluginUiModal`: `sandbox="allow-scripts"`, opaque origin, `window.nexusPlugin` bridge). The bridge still has no interactive approval prompt for `requiresApproval: true` tools (use `requiresApproval: false` for UI-triggered tools or invoke via the agent).
- **Artifact signing**: Marketplace bundles enforce HTTPS, zip-bomb/zip-slip guards, strict manifest/MCP validation, ID verification, and rollback-safe swaps; SHA-256 digests are indexed in `registry.json`, while client-side cryptographic publisher signatures remain future work.
- **Bundled MCP process confinement**: Plugin `stdio` MCP servers run as user-level external processes (no AppContainer/Seatbelt wrapper yet), which is why explicit approval + encrypted secret configuration is required before enabling.
