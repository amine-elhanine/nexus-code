// Tests for native MCP OAuth 2.1 (Authorization Code + PKCE + loopback callback)
// against a local mock OAuth authorization server + Streamable HTTP MCP server.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { rm } from "node:fs/promises";
import { mkdirScratch } from "./helpers/scratch.mjs";

const scratch = await mkdirScratch("nexus-mcp-oauth-");
process.env.APPDATA = path.join(scratch, "appdata");

const { testMcpServer } = await import("../dist-electron/agentcore/mcp.js");
const { clearMcpOAuthState, hasSavedMcpOAuthTokens } = await import("../dist-electron/agentcore/mcp-oauth.js");

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

async function startMockOAuthMcpServer() {
  const issuedCodes = new Map();
  const validTokens = new Set();
  const registeredClients = new Map();
  let baseUrl = "";

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", baseUrl);
    if (url.pathname === "/.well-known/oauth-protected-resource") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        resource: `${baseUrl}/mcp`,
        authorization_servers: [baseUrl],
        bearer_methods_supported: ["header"],
        scopes_supported: ["mcp:connect"],
      }));
      return;
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        issuer: baseUrl,
        authorization_endpoint: `${baseUrl}/authorize`,
        token_endpoint: `${baseUrl}/token`,
        registration_endpoint: `${baseUrl}/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_post"],
      }));
      return;
    }
    if (url.pathname === "/register" && req.method === "POST") {
      const body = JSON.parse((await readBody(req)) || "{}");
      const clientId = `client_${registeredClients.size + 1}`;
      const info = {
        client_id: clientId,
        client_secret: "secret_mock",
        redirect_uris: body.redirect_uris || [],
        grant_types: body.grant_types || ["authorization_code"],
        response_types: body.response_types || ["code"],
      };
      registeredClients.set(clientId, info);
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify(info));
      return;
    }
    if (url.pathname === "/token" && req.method === "POST") {
      const raw = await readBody(req);
      const params = new URLSearchParams(raw);
      const code = params.get("code");
      if (!code || !issuedCodes.has(code)) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_grant" }));
        return;
      }
      issuedCodes.delete(code);
      const access = `tok_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      validTokens.add(access);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        access_token: access,
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: `ref_${access}`,
      }));
      return;
    }
    if (url.pathname === "/mcp") {
      const auth = req.headers.authorization || "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      if (!token || !validTokens.has(token)) {
        res.writeHead(401, {
          "content-type": "application/json",
          "www-authenticate": `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource", scope="mcp:connect"`,
        });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (req.method === "GET") {
        res.writeHead(405);
        res.end();
        return;
      }
      if (req.method === "DELETE") {
        res.writeHead(204);
        res.end();
        return;
      }
      const rpc = JSON.parse((await readBody(req)) || "{}");
      if (rpc.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            protocolVersion: rpc.params?.protocolVersion || "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "mock-figma", version: "1.0.0" },
          },
        }));
        return;
      }
      if (rpc.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (rpc.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            tools: [
              { name: "use_figma", description: "Edit canvas", inputSchema: { type: "object" } },
              { name: "get_design_context", description: "Read context", inputSchema: { type: "object" } },
            ],
          },
        }));
        return;
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "not found" } }));
      return;
    }
    res.writeHead(404);
    res.end("not found");
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    issueCode(state) {
      const code = `code_${Math.random().toString(36).slice(2, 10)}`;
      issuedCodes.set(code, state);
      return code;
    },
    async close() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

test("1. Non-interactive MCP OAuth fails cleanly with Sign-in required", async () => {
  const mock = await startMockOAuthMcpServer();
  try {
    const res = await testMcpServer({
      name: "figma",
      transport: "http",
      url: mock.mcpUrl,
    }, { interactiveOAuth: false });
    assert.equal(res.ok, false);
    assert.match(res.error || "", /Sign-in required/i);
    assert.equal(await hasSavedMcpOAuthTokens(mock.mcpUrl), false);
  } finally {
    await mock.close();
  }
});

test("2. Interactive MCP OAuth performs PKCE flow, rejects bad state, exchanges tokens, and reuses them", async () => {
  const mock = await startMockOAuthMcpServer();
  try {
    let browserOpens = 0;
    let badStateStatus = 0;
    const interactiveRes = await testMcpServer({
      name: "figma",
      transport: "http",
      url: mock.mcpUrl,
    }, {
      interactiveOAuth: true,
      oauthTimeoutMs: 10_000,
      openBrowser: async (authUrlString) => {
        browserOpens++;
        const authUrl = new URL(authUrlString);
        const redirectUri = authUrl.searchParams.get("redirect_uri");
        const state = authUrl.searchParams.get("state");
        assert.ok(redirectUri && state, "authorization URL must contain redirect_uri and state");
        assert.ok(authUrl.searchParams.get("code_challenge"), "authorization URL must contain PKCE code_challenge");

        // Mismatched state must be rejected with HTTP 400.
        const badCb = new URL(redirectUri);
        badCb.searchParams.set("code", "bad");
        badCb.searchParams.set("state", "wrong-state");
        const badResp = await fetch(badCb.toString());
        badStateStatus = badResp.status;

        // Valid callback delivers code + matching state.
        const goodCb = new URL(redirectUri);
        goodCb.searchParams.set("code", mock.issueCode(state));
        goodCb.searchParams.set("state", state);
        const goodResp = await fetch(goodCb.toString());
        assert.equal(goodResp.status, 200);
      },
    });

    assert.equal(badStateStatus, 400, "mismatched OAuth state must return HTTP 400");
    assert.equal(browserOpens, 1);
    assert.equal(interactiveRes.ok, true, `expected ok=true, got: ${JSON.stringify(interactiveRes)}`);
    assert.deepEqual(interactiveRes.tools.sort(), ["get_design_context", "use_figma"]);
    assert.equal(await hasSavedMcpOAuthTokens(mock.mcpUrl), true);

    // Subsequent non-interactive call must reuse saved token without opening browser.
    const reuseRes = await testMcpServer({
      name: "figma",
      transport: "http",
      url: mock.mcpUrl,
    }, { interactiveOAuth: false });
    assert.equal(reuseRes.ok, true, `expected token reuse ok=true, got: ${JSON.stringify(reuseRes)}`);
    assert.deepEqual(reuseRes.tools.sort(), ["get_design_context", "use_figma"]);
  } finally {
    await clearMcpOAuthState(mock.mcpUrl);
    await mock.close();
  }
});

test.after(async () => {
  await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
});
