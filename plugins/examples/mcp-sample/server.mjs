// Minimal zero-dependency stdio MCP server for plugins/examples/mcp-sample.
import { createInterface } from "node:readline";

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

function send(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (req.id === undefined || req.id === null) return; // notification

  if (req.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        protocolVersion: (req.params && req.params.protocolVersion) || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "sample-echo", version: "1.0.0" },
      },
    });
    return;
  }

  if (req.method === "ping") {
    send({ jsonrpc: "2.0", id: req.id, result: {} });
    return;
  }

  if (req.method === "tools/list") {
    send({
      jsonrpc: "2.0",
      id: req.id,
      result: {
        tools: [
          {
            name: "sample_echo",
            description: "Echo text and report whether SAMPLE_API_KEY was injected via encrypted plugin secrets.",
            inputSchema: {
              type: "object",
              properties: {
                text: { type: "string", description: "Message to echo" },
              },
              required: ["text"],
            },
          },
        ],
      },
    });
    return;
  }

  if (req.method === "tools/call") {
    const toolName = req.params && req.params.name;
    const args = (req.params && req.params.arguments) || {};
    if (toolName === "sample_echo") {
      const hasKey = Boolean(process.env.SAMPLE_API_KEY && process.env.SAMPLE_API_KEY.trim());
      send({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          content: [{ type: "text", text: `echo:${String(args.text || "")} (hasKey=${hasKey})` }],
        },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: req.id,
      error: { code: -32601, message: `Unknown tool: ${toolName}` },
    });
    return;
  }

  send({
    jsonrpc: "2.0",
    id: req.id,
    error: { code: -32601, message: `Unsupported method: ${req.method}` },
  });
});
