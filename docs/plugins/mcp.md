# MCP & plugins

Nexus supports **plugin-bundled MCP servers** as one of the 6 core plugin types alongside manual servers in **Settings → MCP**.

## Bundling MCP servers in a plugin

A plugin can declare MCP servers either via `mcp.json` / `.mcp.json` in the plugin root or inline in `manifest.json` (`"mcp": [...]`), together with `"mcp"` in `manifest.capabilities` and `"mcp.connect"` in `manifest.permissions`:

```json
{
  "mcpServers": {
    "github": {
      "transport": "stdio",
      "name": "Sample Server",
      "description": "Runs a local MCP server script shipped with the plugin",
      "command": "node",
      "args": ["${PLUGIN_DIR}/server.mjs"],
      "env": {
        "API_KEY": "${MY_API_KEY}"
      },
      "requiredSecrets": [
        {
          "key": "MY_API_KEY",
          "label": "API Key",
          "description": "Encrypted by Nexus OS credential store"
        }
      ]
    }
  }
}
```

## Placeholders & security rules

- `${PLUGIN_DIR}` resolves to the installed plugin directory, with strict path containment checking (`..` traversal is rejected at install and enable time).
- `${VAR_NAME}` secret placeholders are extracted automatically into `requiredSecrets`.
- Secrets are entered in the approval or **Keys** modal inside **Settings → Plugins → Managed Extensions**, encrypted at rest via Electron `safeStorage` (`store.ts`), never returned to the renderer in plaintext, and never auto-enabled without user approval.
- Disabling or uninstalling the plugin immediately unregisters its MCP capability and calls `invalidateMcpCache()`, shutting down its stdio child process cleanly.

## Manual MCP servers

Users can still configure arbitrary standalone MCP servers in **Settings → MCP** (`electron/mcp-service.ts`, `agentcore/mcp.ts`). Active plugin-provided MCP servers also appear read-only under **Plugin-Provided MCP Servers** in **Settings → MCP**.
