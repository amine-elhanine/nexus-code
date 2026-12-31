// Streaming HTTP plumbing for the provider adapters: an SSE line parser and a
// fetch wrapper whose errors preserve what the run's error classification
// reads (status, headers for Retry-After, provider body text for the
// rate-limit/context-window regexes). Where LangChain surfaced provider
// errors as APIError objects, these carry the same signal shape.

export interface SSEResult {
  status: number;
  headers: Record<string, string>;
  /** Iterates parsed `data:` payloads; empty lines and comments are skipped. */
  events(): AsyncGenerator<string, void, unknown>;
  raw(): Response;
}

export function headerMap(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => { out[key.toLowerCase()] = value; });
  return out;
}

export class ProviderHttpError extends Error {
  status: number;
  headers: Record<string, string>;
  body: unknown;
  provider: string;
  constructor(provider: string, status: number, headers: Record<string, string>, bodyText: string) {
    let parsed: unknown = null;
    try { parsed = JSON.parse(bodyText); } catch { parsed = bodyText; }
    // Extract the most model-relevant error text so the transient/rate-limit/
    // context-window classifiers (regexes over message + status) keep working.
    const payload = parsed as any;
    const providerMessage =
      payload?.error?.message ||
      payload?.message ||
      payload?.error?.type ||
      (typeof payload === "string" ? payload.slice(0, 400) : "");
    const typeTag = payload?.error?.type || payload?.type || "";
    super(`HTTP ${status}${typeTag ? ` (${typeTag})` : ""}: ${providerMessage || bodyText.slice(0, 400) || "provider error"}`);
    this.name = "ProviderHttpError";
    this.provider = provider;
    this.status = status;
    this.headers = headers;
    this.body = parsed;
    (this as any).error = parsed;
    (this as any).body = parsed;
  }
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;
export const DEFAULT_STREAM_IDLE_MS = 120_000;

const responseAbortControllers = new WeakMap<Response, AbortController>();

/** POST JSON and require a 200 — non-2xx becomes ProviderHttpError. */
export async function postJSON(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  provider: string,
  signal?: AbortSignal,
  timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS
): Promise<Response> {
  const timeoutController = timeoutMs > 0 && Number.isFinite(timeoutMs) ? new AbortController() : null;
  const streamAbortController = typeof AbortSignal.any === "function" ? new AbortController() : null;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (timeoutController) {
    timer = setTimeout(() => {
      timedOut = true;
      timeoutController.abort(new Error(`${provider} request timeout after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
  }
  const signals = [signal, timeoutController?.signal, streamAbortController?.signal].filter(
    (s): s is AbortSignal => Boolean(s)
  );
  const fetchSignal = signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: fetchSignal,
    });
  } catch (err) {
    if (timedOut && !signal?.aborted) {
      throw new Error(`${provider} request timeout after ${Math.round(timeoutMs / 1000)}s`);
    }
    throw err;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new ProviderHttpError(provider, response.status, headerMap(response.headers), text);
  }
  if (streamAbortController) responseAbortControllers.set(response, streamAbortController);
  return response;
}

/** Parses an SSE stream off a fetch response body. */
export function sseFrom(response: Response, idleTimeoutMs = DEFAULT_STREAM_IDLE_MS): SSEResult {
  const headers = headerMap(response.headers);
  const status = response.status;
  if (!response.body) {
    throw new ProviderHttpError("stream", status, headers, "empty response");
  }
  const reader = response.body.getReader();
  const readChunk = async () => {
    if (!(idleTimeoutMs > 0 && Number.isFinite(idleTimeoutMs))) {
      return reader.read();
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const err = new Error(`Provider stream idle timeout after ${Math.round(idleTimeoutMs / 1000)}s`);
            reject(err);
            try { responseAbortControllers.get(response)?.abort(err); } catch { /* ignore */ }
          }, idleTimeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  async function* events(): AsyncGenerator<string, void, unknown> {
    const decoder = new TextDecoder();
    let buffer = "";
    // Per the SSE spec, consecutive `data:` lines belong to ONE event, joined
    // with "\n", dispatched by the next blank line. Yielding each data line
    // separately fragmented any payload a provider/gateway split across
    // data: lines — the fragments failed JSON.parse and were silently
    // dropped mid-stream by every adapter.
    let dataLines: string[] = [];
    try {
      for (;;) {
        const { done, value } = await readChunk();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let newlineIdx = buffer.indexOf("\n");
        while (newlineIdx !== -1) {
          const line = buffer.slice(0, newlineIdx).replace(/\r$/, "");
          buffer = buffer.slice(newlineIdx + 1);
          newlineIdx = buffer.indexOf("\n");
          if (line === "") {
            // Blank line = event dispatch.
            if (dataLines.length) {
              yield dataLines.join("\n");
              dataLines = [];
            }
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trim());
          } else if (line.startsWith("{")) {
            // Some gateways omit the "data:" prefix entirely.
            if (dataLines.length) {
              yield dataLines.join("\n");
              dataLines = [];
            }
            yield line;
          }
          // event:/id:/retry: and comment lines are ignored, as before.
        }
      }
      buffer += decoder.decode();
      const rest = buffer.replace(/\r$/, "").trim();
      if (rest.startsWith("data:")) {
        dataLines.push(rest.slice(5).trim());
        yield dataLines.join("\n");
        dataLines = [];
      } else {
        if (dataLines.length) {
          yield dataLines.join("\n");
          dataLines = [];
        }
        if (rest.startsWith("{")) yield rest;
      }
    } finally {
      try {
        await Promise.race([
          reader.cancel().catch(() => {}),
          new Promise<void>((r) => setTimeout(r, 500)),
        ]);
      } catch { /* stream already closed */ }
      try { reader.releaseLock(); } catch { /* already released */ }
      try { responseAbortControllers.delete(response); } catch { /* ignore */ }
    }
  }
  return { status, headers, events, raw: () => response };
}
