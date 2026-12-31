// OpenAI-compatible HTTP API Server (Phase 7 — Hermes API Server parity).
// Exposes GET /health, GET /v1/models, POST /v1/chat/completions (streaming SSE
// and non-streaming JSON), and POST /v1/responses over loopback by default.
// Refuses non-loopback binding unless an explicit auth token is configured.

import crypto from "node:crypto";
import http from "node:http";

export type ApiServerRunInput = {
  model: string;
  mode: "home" | "code";
  request: string;
  history: Array<{ role: "user" | "assistant"; text: string }>;
  projectRoot?: string;
  sessionId?: string;
  onEvent?: (event: { type: string; text?: string }) => void;
  signal: AbortSignal;
};

export type ApiServerRunResult = {
  response: string;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
};

export type ApiServerOptions = {
  host?: string;
  port?: number;
  apiKey?: string;
  version?: string;
  profile?: string;
  listModels?: () => Promise<string[]>;
  runner: (input: ApiServerRunInput) => Promise<ApiServerRunResult>;
};

export type RunningApiServer = {
  url: string;
  host: string;
  port: number;
  close: () => Promise<void>;
};

function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

function writeJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 5_000_000) throw new Error("Request body exceeds 5 MB.");
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : String((part as any)?.text ?? "")))
      .join("\n")
      .trim();
  }
  return "";
}

function safeTimingEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export async function startApiServer(options: ApiServerOptions): Promise<RunningApiServer> {
  const host = options.host?.trim() || "127.0.0.1";
  const port = options.port ?? 8787;
  const apiKey = options.apiKey?.trim() || process.env.NEXUS_API_SERVER_TOKEN?.trim() || "";

  if (!isLoopbackHost(host) && !apiKey) {
    throw new Error(`Refusing to bind Nexus API server on non-loopback host "${host}" without an auth token (NEXUS_API_SERVER_TOKEN).`);
  }

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || "/").split("?")[0];

    if (req.method === "GET" && urlPath === "/health") {
      writeJson(res, 200, { ok: true, name: "nexus", version: options.version || "0.5.0", profile: options.profile || "default" });
      return;
    }

    if (apiKey) {
      const authHeader = String(req.headers.authorization || "");
      const bearer = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
      if (!bearer || !safeTimingEqual(bearer, apiKey)) {
        writeJson(res, 401, { error: { message: "Unauthorized", type: "authentication_error" } });
        return;
      }
    }

    if (req.method === "GET" && urlPath === "/v1/models") {
      const extra = options.listModels ? await options.listModels().catch(() => []) : [];
      const ids = [...new Set(["nexus-home", "nexus-code", ...extra])];
      writeJson(res, 200, {
        object: "list",
        data: ids.map((id) => ({ id, object: "model", created: Math.floor(Date.now() / 1000), owned_by: "nexus" })),
      });
      return;
    }

    if (req.method === "POST" && (urlPath === "/v1/chat/completions" || urlPath === "/v1/responses")) {
      let body: any;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        writeJson(res, 400, { error: { message: err instanceof Error ? err.message : "Invalid JSON" } });
        return;
      }
      const modeHeader = String(req.headers["x-nexus-mode"] || "").toLowerCase();
      const requestedModel = String(body.model || "nexus-home");
      const mode: "home" | "code" = modeHeader === "code" || requestedModel === "nexus-code" ? "code" : "home";
      const projectRoot = typeof req.headers["x-nexus-project"] === "string" ? req.headers["x-nexus-project"] : undefined;
      const sessionId = typeof req.headers["x-nexus-session-id"] === "string" ? req.headers["x-nexus-session-id"] : undefined;

      const rawMessages = urlPath === "/v1/responses"
        ? (Array.isArray(body.input) ? body.input : [{ role: "user", content: String(body.input ?? "") }])
        : (Array.isArray(body.messages) ? body.messages : []);

      const systemInstructions: string[] = [];
      if (typeof body.instructions === "string" && body.instructions.trim()) {
        systemInstructions.push(body.instructions.trim());
      }
      const history: Array<{ role: "user" | "assistant"; text: string }> = [];
      let requestText = "";
      for (const msg of rawMessages) {
        const rawRole = String(msg?.role || "user").toLowerCase();
        const text = extractText(msg?.content ?? msg?.text);
        if (!text) continue;
        if (rawRole === "system" || rawRole === "developer") {
          systemInstructions.push(text);
          continue;
        }
        const role = rawRole === "assistant" ? "assistant" : "user";
        history.push({ role, text });
      }
      if (history.length > 0 && history[history.length - 1].role === "user") {
        requestText = history.pop()!.text;
      } else {
        requestText = String(body.prompt || body.input || "").trim();
      }
      if (!requestText) {
        writeJson(res, 400, { error: { message: "No user message found in request." } });
        return;
      }
      if (systemInstructions.length > 0) {
        requestText = `[System Instructions]\n${systemInstructions.join("\n\n")}\n\n${requestText}`;
      }

      const controller = new AbortController();
      res.on("close", () => { if (!res.writableEnded) controller.abort(); });
      const id = `${urlPath === "/v1/responses" ? "resp" : "chatcmpl"}-${crypto.randomUUID().slice(0, 12)}`;
      const created = Math.floor(Date.now() / 1000);
      const stream = body.stream === true;

      if (stream && urlPath === "/v1/responses") {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        const sendEvent = (eventType: string, payload: Record<string, unknown>) => {
          if (res.writableEnded) return;
          res.write(`event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`);
        };
        let emittedTokens = false;
        let fullText = "";
        try {
          const result = await options.runner({
            model: requestedModel,
            mode,
            request: requestText,
            history,
            projectRoot,
            sessionId,
            signal: controller.signal,
            onEvent: (event) => {
              if (event.type === "token" && event.text) {
                emittedTokens = true;
                fullText += event.text;
                sendEvent("response.output_text.delta", { type: "response.output_text.delta", delta: event.text, output_index: 0, content_index: 0 });
              }
            },
          });
          if (!emittedTokens && result.response) {
            fullText = result.response;
            sendEvent("response.output_text.delta", { type: "response.output_text.delta", delta: result.response, output_index: 0, content_index: 0 });
          }
          sendEvent("response.completed", {
            type: "response.completed",
            response: {
              id,
              object: "response",
              created_at: created,
              model: requestedModel,
              status: "completed",
              output_text: fullText,
              output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: fullText }] }],
            },
          });
          res.write("data: [DONE]\n\n");
          res.end();
        } catch (err) {
          sendEvent("response.failed", { type: "response.failed", error: { message: err instanceof Error ? err.message : String(err) } });
          res.end();
        }
        return;
      }

      if (stream) {
        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        const sendChunk = (delta: Record<string, unknown>, finishReason: string | null = null) => {
          if (res.writableEnded) return;
          const payload = {
            id,
            object: "chat.completion.chunk",
            created,
            model: requestedModel,
            choices: [{ index: 0, delta, finish_reason: finishReason }],
          };
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        };
        sendChunk({ role: "assistant" });
        let emittedTokens = false;
        try {
          const result = await options.runner({
            model: requestedModel,
            mode,
            request: requestText,
            history,
            projectRoot,
            sessionId,
            signal: controller.signal,
            onEvent: (event) => {
              if (event.type === "token" && event.text) {
                emittedTokens = true;
                sendChunk({ content: event.text });
              } else if (event.type === "thinking" && event.text) {
                sendChunk({ reasoning_content: event.text });
              }
            },
          });
          if (!emittedTokens && result.response) sendChunk({ content: result.response });
          sendChunk({}, "stop");
          res.write("data: [DONE]\n\n");
          res.end();
        } catch (err) {
          sendChunk({ content: `\n[Error: ${err instanceof Error ? err.message : String(err)}]` }, "stop");
          res.write("data: [DONE]\n\n");
          res.end();
        }
        return;
      }

      try {
        const result = await options.runner({
          model: requestedModel,
          mode,
          request: requestText,
          history,
          projectRoot,
          sessionId,
          signal: controller.signal,
        });
        const usage = {
          prompt_tokens: Number(result.usage?.inputTokens || 0),
          completion_tokens: Number(result.usage?.outputTokens || 0),
          total_tokens: Number(result.usage?.totalTokens || 0),
        };
        if (urlPath === "/v1/responses") {
          writeJson(res, 200, {
            id,
            object: "response",
            created_at: created,
            model: requestedModel,
            status: "completed",
            output_text: result.response,
            output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: result.response }] }],
            usage: {
              input_tokens: usage.prompt_tokens,
              output_tokens: usage.completion_tokens,
              total_tokens: usage.total_tokens,
            },
          });
          return;
        }
        writeJson(res, 200, {
          id,
          object: "chat.completion",
          created,
          model: requestedModel,
          choices: [{ index: 0, message: { role: "assistant", content: result.response }, finish_reason: "stop" }],
          usage,
        });
      } catch (err) {
        writeJson(res, 500, { error: { message: err instanceof Error ? err.message : String(err) } });
      }
      return;
    }

    writeJson(res, 404, { error: { message: `Unknown route ${req.method} ${urlPath}` } });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : port;
  const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return {
    url: `http://${formattedHost}:${actualPort}`,
    host,
    port: actualPort,
    close: () =>
      new Promise<void>((resolve) => {
        (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
