// Native MCP OAuth 2.1 client provider using @modelcontextprotocol/sdk.
// Lets Nexus authenticate to OAuth-protected remote MCP servers such as
// Figma's Official Remote MCP (https://mcp.figma.com/mcp) via a standard
// browser Authorization Code + PKCE flow with a loopback callback server.

import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import path from "node:path";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { writeFileAtomic } from "../atomic-write.js";
import { activeProfileDir, decryptSecret, encryptSecret } from "../store.js";

type StoredOAuthState = {
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  codeVerifier?: string;
};

// In-memory fallback so OAuth still works in-session when OS safeStorage is unavailable.
const memoryFallback = new Map<string, StoredOAuthState>();

function serverKey(serverUrl: string): string {
  let normalized = String(serverUrl || "").trim();
  try {
    const parsed = new URL(normalized);
    normalized = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
  } catch {
    /* keep raw string */
  }
  return crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 24);
}

function stateFilePath(key: string): string {
  return path.join(activeProfileDir(), "mcp-oauth", `${key}.json`);
}

function sealString(value: string | undefined): string | undefined {
  if (!value) return value;
  const sealed = encryptSecret(value);
  return sealed || undefined;
}

function unsealString(value: string | undefined): string | undefined {
  if (!value) return value;
  const plain = decryptSecret(value);
  return plain || undefined;
}

async function readState(key: string): Promise<StoredOAuthState> {
  const mem = memoryFallback.get(key);
  let disk: StoredOAuthState = {};
  try {
    const raw = JSON.parse(await fs.readFile(stateFilePath(key), "utf8")) as StoredOAuthState;
    disk = {
      ...(raw.clientInformation
        ? {
            clientInformation: {
              ...raw.clientInformation,
              ...("client_secret" in raw.clientInformation && typeof raw.clientInformation.client_secret === "string"
                ? { client_secret: unsealString(raw.clientInformation.client_secret) }
                : {}),
            } as OAuthClientInformationMixed,
          }
        : {}),
      ...(raw.tokens
        ? {
            tokens: {
              ...raw.tokens,
              access_token: unsealString(raw.tokens.access_token) || "",
              ...(raw.tokens.refresh_token ? { refresh_token: unsealString(raw.tokens.refresh_token) } : {}),
            },
          }
        : {}),
      ...(raw.codeVerifier ? { codeVerifier: unsealString(raw.codeVerifier) } : {}),
    };
    if (disk.tokens && !disk.tokens.access_token) delete disk.tokens;
  } catch {
    /* missing or unreadable state file */
  }
  if (!mem) return disk;
  return {
    clientInformation: mem.clientInformation ?? disk.clientInformation,
    tokens: mem.tokens ?? disk.tokens,
    codeVerifier: mem.codeVerifier ?? disk.codeVerifier,
  };
}

async function writeState(key: string, next: StoredOAuthState): Promise<void> {
  memoryFallback.set(key, next);
  const sealed: StoredOAuthState = {};
  if (next.clientInformation) {
    sealed.clientInformation = {
      ...next.clientInformation,
      ...("client_secret" in next.clientInformation && typeof next.clientInformation.client_secret === "string"
        ? { client_secret: sealString(next.clientInformation.client_secret) }
        : {}),
    } as OAuthClientInformationMixed;
  }
  if (next.tokens) {
    const access = sealString(next.tokens.access_token);
    if (access) {
      const refresh = next.tokens.refresh_token ? sealString(next.tokens.refresh_token) : undefined;
      sealed.tokens = {
        ...next.tokens,
        access_token: access,
        ...(refresh ? { refresh_token: refresh } : {}),
      };
      if (!next.tokens.refresh_token) delete sealed.tokens.refresh_token;
    }
  }
  if (next.codeVerifier) {
    const verifier = sealString(next.codeVerifier);
    if (verifier) sealed.codeVerifier = verifier;
  }
  const file = stateFilePath(key);
  if (!sealed.clientInformation && !sealed.tokens && !sealed.codeVerifier) {
    await fs.rm(file, { force: true }).catch(() => {});
    return;
  }
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, JSON.stringify(sealed, null, 2), { mode: 0o600 });
}

export async function hasSavedMcpOAuthTokens(serverUrl: string): Promise<boolean> {
  const st = await readState(serverKey(serverUrl));
  return Boolean(st.tokens?.access_token);
}

export async function clearMcpOAuthState(serverUrl: string): Promise<void> {
  const key = serverKey(serverUrl);
  memoryFallback.delete(key);
  await fs.rm(stateFilePath(key), { force: true }).catch(() => {});
}

async function openInSystemBrowser(url: string): Promise<void> {
  const electron = await import("electron");
  await electron.shell.openExternal(url);
}

export type McpOAuthSession = {
  provider: OAuthClientProvider;
  wasRedirected: () => boolean;
  waitForAuthorizationCode: () => Promise<string>;
  close: () => Promise<void>;
};

export async function createMcpOAuthSession(options: {
  serverUrl: string;
  serverName: string;
  interactive: boolean;
  openBrowser?: (url: string) => Promise<void> | void;
  timeoutMs?: number;
}): Promise<McpOAuthSession> {
  const key = serverKey(options.serverUrl);
  const expectedState = crypto.randomBytes(24).toString("base64url");
  const timeoutMs = options.timeoutMs ?? 120_000;
  let redirected = false;
  let server: http.Server | null = null;
  let redirectUrl = "http://127.0.0.1/oauth/callback";
  let closed = false;

  let resolveCode: ((code: string) => void) | null = null;
  let rejectCode: ((err: Error) => void) | null = null;
  const codePromise = new Promise<string>((resolve, reject) => {
    resolveCode = resolve;
    rejectCode = reject;
  });
  // Prevent unhandled rejection if the flow aborts before waitForAuthorizationCode is awaited.
  codePromise.catch(() => {});

  if (options.interactive) {
    server = http.createServer((req, res) => {
      try {
        const reqUrl = new URL(req.url || "/", redirectUrl);
        if (reqUrl.pathname !== "/oauth/callback") {
          res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
          res.end("Not found");
          return;
        }
        const oauthError = reqUrl.searchParams.get("error");
        if (oauthError) {
          const desc = reqUrl.searchParams.get("error_description") || oauthError;
          res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
          res.end(`<!doctype html><html><body style="font-family:sans-serif;padding:32px"><h2>Sign-in failed</h2><p>${desc.replace(/[<>&"']/g, "")}</p><p>You can close this tab.</p></body></html>`);
          rejectCode?.(new Error(`${options.serverName} authorization failed: ${desc}`));
          return;
        }
        const state = reqUrl.searchParams.get("state");
        const code = reqUrl.searchParams.get("code");
        if (!state || state !== expectedState) {
          res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
          res.end("<!doctype html><html><body style=\"font-family:sans-serif;padding:32px\"><h2>Invalid OAuth state</h2><p>State mismatch. Please retry sign-in from Nexus.</p></body></html>");
          return;
        }
        if (!code) {
          res.writeHead(400, { "content-type": "text/html; charset=utf-8" });
          res.end("<!doctype html><html><body style=\"font-family:sans-serif;padding:32px\"><h2>Missing authorization code</h2><p>Please retry sign-in from Nexus.</p></body></html>");
          rejectCode?.(new Error(`${options.serverName} authorization returned no code.`));
          return;
        }
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<!doctype html><html><body style=\"font-family:sans-serif;padding:32px\"><h2>Connected to Nexus</h2><p>Authorization succeeded — you can close this tab and return to Nexus.</p></body></html>");
        resolveCode?.(code);
      } catch (err) {
        res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
        res.end("Internal error");
        rejectCode?.(err instanceof Error ? err : new Error(String(err)));
      }
    });
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(0, "127.0.0.1", () => {
        server!.removeListener("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      await new Promise<void>((r) => server!.close(() => r()));
      throw new Error("Failed to bind local OAuth callback port.");
    }
    redirectUrl = `http://127.0.0.1:${addr.port}/oauth/callback`;
  }

  const clientMetadata: OAuthClientMetadata = {
    client_name: "Nexus",
    redirect_uris: [redirectUrl],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "client_secret_post",
  };

  const provider: OAuthClientProvider = {
    get redirectUrl() {
      return redirectUrl;
    },
    get clientMetadata() {
      return clientMetadata;
    },
    state() {
      return expectedState;
    },
    async clientInformation() {
      const st = await readState(key);
      return st.clientInformation;
    },
    async saveClientInformation(info) {
      const st = await readState(key);
      await writeState(key, { ...st, clientInformation: info });
    },
    async tokens() {
      const st = await readState(key);
      return st.tokens;
    },
    async saveTokens(tokens) {
      const st = await readState(key);
      await writeState(key, { ...st, tokens });
    },
    async saveCodeVerifier(codeVerifier) {
      const st = await readState(key);
      await writeState(key, { ...st, codeVerifier });
    },
    async codeVerifier() {
      const st = await readState(key);
      if (!st.codeVerifier) throw new Error(`Missing OAuth PKCE verifier for ${options.serverName}.`);
      return st.codeVerifier;
    },
    async redirectToAuthorization(authorizationUrl) {
      if (!options.interactive) {
        throw new Error(
          `Sign-in required for ${options.serverName} — open Marketplace → Apps → Configure MCP and click "Sign in & Test" to authorize in your browser.`
        );
      }
      const proto = authorizationUrl.protocol.toLowerCase();
      const isLoopbackHttp =
        proto === "http:" &&
        (authorizationUrl.hostname === "127.0.0.1" ||
          authorizationUrl.hostname === "localhost" ||
          authorizationUrl.hostname === "[::1]");
      if (proto !== "https:" && !isLoopbackHttp) {
        throw new Error(`Refusing to open non-HTTPS authorization URL for ${options.serverName}.`);
      }
      redirected = true;
      const opener = options.openBrowser ?? openInSystemBrowser;
      await opener(authorizationUrl.toString());
    },
    async invalidateCredentials(scope) {
      const st = await readState(key);
      if (scope === "all") {
        await clearMcpOAuthState(options.serverUrl);
        return;
      }
      const next: StoredOAuthState = { ...st };
      if (scope === "client") delete next.clientInformation;
      else if (scope === "tokens") delete next.tokens;
      else if (scope === "verifier") delete next.codeVerifier;
      await writeState(key, next);
    },
  };

  return {
    provider,
    wasRedirected: () => redirected,
    waitForAuthorizationCode: async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          codePromise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`Timed out waiting for ${options.serverName} browser sign-in after ${Math.round(timeoutMs / 1000)}s.`)),
              timeoutMs,
            );
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
    close: async () => {
      if (closed) return;
      closed = true;
      if (server) {
        const s = server;
        server = null;
        await new Promise<void>((resolve) => s.close(() => resolve()));
      }
    },
  };
}
