// Agent Client Protocol (ACP) server over newline-delimited JSON-RPC 2.0
// (Phase 7 — lets Zed, Neovim, JetBrains, and ACP-compatible editors drive
// Nexus directly over stdio). Pure Node with injectable streams for tests.

import crypto from "node:crypto";
import readline from "node:readline";

export type AcpRunInput = {
  sessionId: string;
  cwd: string;
  mode: "plan" | "ask" | "auto" | "full";
  prompt: string;
  signal: AbortSignal;
  onEvent: (event: { type: string; text?: string; items?: unknown[] }) => void;
};

export type AcpServerOptions = {
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  version?: string;
  runner: (input: AcpRunInput) => Promise<{ response: string }>;
};

type AcpSession = {
  id: string;
  cwd: string;
  mode: "plan" | "ask" | "auto" | "full";
  activeControllers: Set<AbortController>;
};

export class AcpServer {
  private readonly input: NodeJS.ReadableStream;
  private readonly output: NodeJS.WritableStream;
  private readonly version: string;
  private readonly runner: (input: AcpRunInput) => Promise<{ response: string }>;
  private readonly sessions = new Map<string, AcpSession>();
  private rl: readline.Interface | null = null;

  constructor(options: AcpServerOptions) {
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.output.on?.("error", () => { /* broken stdout pipe */ });
    this.version = options.version ?? "0.5.0";
    this.runner = options.runner;
  }

  start(): void {
    if (this.rl) return;
    this.rl = readline.createInterface({ input: this.input, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      void this.handleLine(trimmed);
    });
  }

  stop(): void {
    for (const s of this.sessions.values()) {
      for (const c of s.activeControllers) c.abort();
      s.activeControllers.clear();
    }
    this.rl?.close();
    this.rl = null;
  }

  private send(msg: Record<string, unknown>): void {
    try {
      this.output.write(`${JSON.stringify(msg)}\n`);
    } catch { /* broken pipe */ }
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  private respond(id: string | number | null, result: unknown): void {
    this.send({ jsonrpc: "2.0", id, result });
  }

  private respondError(id: string | number | null, code: number, message: string): void {
    this.send({ jsonrpc: "2.0", id, error: { code, message } });
  }

  async handleLine(raw: string): Promise<void> {
    let req: { jsonrpc?: string; id?: string | number | null; method?: string; params?: any };
    try {
      req = JSON.parse(raw);
    } catch {
      this.respondError(null, -32700, "Parse error");
      return;
    }
    const id = req.id !== undefined ? req.id : null;
    const method = String(req.method || "");
    const params = req.params || {};

    try {
      if (method === "initialize") {
        this.respond(id, {
          protocolVersion: 1,
          agentInfo: { name: "nexus", version: this.version },
          agentCapabilities: {
            modes: ["plan", "ask", "auto", "full"],
            streaming: true,
            promptCapabilities: { embeddedContext: true },
          },
        });
        return;
      }

      if (method === "session/new") {
        const sessionId = `acp_${crypto.randomUUID().slice(0, 12)}`;
        const cwd = String(params.cwd || process.cwd());
        const rawMode = String(params.mode || "auto");
        const mode = (["plan", "ask", "auto", "full"].includes(rawMode) ? rawMode : "auto") as AcpSession["mode"];
        this.sessions.set(sessionId, { id: sessionId, cwd, mode, activeControllers: new Set() });
        this.respond(id, { sessionId, mode });
        return;
      }

      if (method === "session/set_mode") {
        const session = this.sessions.get(String(params.sessionId || ""));
        if (!session) { this.respondError(id, -32001, "Session not found"); return; }
        const rawMode = String(params.modeId || params.mode || "");
        if (!["plan", "ask", "auto", "full"].includes(rawMode)) {
          this.respondError(id, -32602, `Invalid mode "${rawMode}"`);
          return;
        }
        session.mode = rawMode as AcpSession["mode"];
        this.respond(id, { ok: true, mode: session.mode });
        return;
      }

      if (method === "session/cancel") {
        const session = this.sessions.get(String(params.sessionId || ""));
        if (session) {
          for (const c of session.activeControllers) c.abort();
        }
        if (id !== null) this.respond(id, { ok: true });
        return;
      }

      if (method === "session/prompt") {
        const session = this.sessions.get(String(params.sessionId || ""));
        if (!session) { this.respondError(id, -32001, "Session not found"); return; }
        const promptParts = Array.isArray(params.prompt) ? params.prompt : [{ type: "text", text: String(params.prompt || "") }];
        const promptText = promptParts
          .map((p: any) => (typeof p === "string" ? p : String(p?.text ?? "")))
          .join("\n")
          .trim();
        if (!promptText) { this.respondError(id, -32602, "Prompt text is required"); return; }

        const controller = new AbortController();
        session.activeControllers.add(controller);
        let streamed = false;
        try {
          const result = await this.runner({
            sessionId: session.id,
            cwd: session.cwd,
            mode: session.mode,
            prompt: promptText,
            signal: controller.signal,
            onEvent: (event) => {
              if (event.type === "token" && event.text) {
                streamed = true;
                this.notify("session/update", {
                  sessionId: session.id,
                  update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: event.text } },
                });
              } else if (event.type === "thinking" && event.text) {
                this.notify("session/update", {
                  sessionId: session.id,
                  update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: event.text } },
                });
              } else if (event.type === "tool") {
                this.notify("session/update", {
                  sessionId: session.id,
                  update: { sessionUpdate: "tool_call", title: event.text || "tool", status: "in_progress" },
                });
              } else if (event.type === "plan" && Array.isArray(event.items)) {
                this.notify("session/update", {
                  sessionId: session.id,
                  update: { sessionUpdate: "plan", entries: event.items },
                });
              }
            },
          });
          if (!streamed && result.response) {
            this.notify("session/update", {
              sessionId: session.id,
              update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: result.response } },
            });
          }
          this.respond(id, { stopReason: controller.signal.aborted ? "cancelled" : "end_turn" });
        } catch (err) {
          if (controller.signal.aborted) {
            this.respond(id, { stopReason: "cancelled" });
          } else {
            this.respondError(id, -32000, err instanceof Error ? err.message : String(err));
          }
        } finally {
          session.activeControllers.delete(controller);
        }
        return;
      }

      if (id !== null) this.respondError(id, -32601, `Method not found: ${method}`);
    } catch (err) {
      if (id !== null) this.respondError(id, -32603, err instanceof Error ? err.message : String(err));
    }
  }
}
