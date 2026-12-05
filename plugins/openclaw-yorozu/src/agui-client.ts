export type AguiErrorKind = "policy" | "unavailable" | "http" | "redirect" | "content_type" | "timeout" | "aborted" | "stream";

export class AguiError extends Error {
  readonly kind: AguiErrorKind;
  readonly status?: number;
  readonly code?: string;

  constructor(kind: AguiErrorKind, message: string, status?: number, code?: string) {
    super(message);
    this.name = "AguiError";
    this.kind = kind;
    this.status = status;
    this.code = code;
  }
}

export type AguiLimits = {
  headersMs: number; idleMs: number; capMs: number; closeMs: number; eventChars: number; errorBodyBytes: number;
};
export const AGUI_LIMITS: AguiLimits = {
  headersMs: 30_000, idleMs: 120_000, capMs: 30 * 60_000, closeMs: 10_000, eventChars: 1 << 20, errorBodyBytes: 4096,
};

export type AguiEvent = Record<string, unknown>;

export interface AguiClient {
  run(input: Record<string, unknown>, signal?: AbortSignal): AsyncGenerator<AguiEvent, void, undefined>;
}

const LOOPBACK = new Set(["127.0.0.1", "[::1]"]);
const SAFE_TAG = /^[\w.-]{1,64}$/;
const BEARER = /^[\x21-\x7e]{1,4096}$/;

export function destinationProblem(url: URL): string | undefined {
  if (url.protocol !== "http:" && url.protocol !== "https:") return "the scheme must be http or https";
  if (!LOOPBACK.has(url.hostname)) return "the host must be 127.0.0.1 or [::1]";
  if (url.username || url.password) return "the URL must not carry credentials";
  if (url.search || url.hash || url.href.includes("?") || url.href.includes("#")) {
    return "the URL must not carry a query or fragment";
  }
  return undefined;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function cost(line: string, partial = false): number {
  if (partial && line && "data".startsWith(line)) return 1;
  const colon = line.indexOf(":");
  if ((colon < 0 ? line : line.slice(0, colon)) !== "data") return line.length;
  return colon < 0 ? 1 : line.length - colon - (line[colon + 1] === " " ? 1 : 0);
}

export function createSseParser(eventChars = AGUI_LIMITS.eventChars) {
  const decoder = new TextDecoder();
  let pending = "";
  let skipLF = false;
  let data: string[] = [];
  let size = 0;
  let failed: AguiError | undefined;
  const fail = (events: AguiEvent[], message: string) => {
    failed = new AguiError("stream", message);
    if (!events.length) throw failed;
    return events;
  };
  return {
    push(bytes: Uint8Array): AguiEvent[] {
      if (failed) throw failed;
      let text = decoder.decode(bytes, { stream: true });
      if (!text) return [];
      if (skipLF && text[0] === "\n") text = text.slice(1);
      skipLF = text.endsWith("\r");
      const lines = (pending + text).split(/\r\n|\r|\n/);
      pending = lines.pop() ?? "";
      const events: AguiEvent[] = [];
      for (const line of lines) {
        if (line === "") {
          const joined = data.join("\n");
          data = [];
          size = 0;
          if (!joined) continue;
          let value: unknown;
          try {
            value = JSON.parse(joined);
          } catch {
            return fail(events, "an SSE data event is not JSON");
          }
          const event = object(value);
          if (!event) return fail(events, "an SSE data event is not a JSON object");
          events.push(event);
          continue;
        }
        if (size + cost(line) > eventChars) return fail(events, "an SSE event is over the size limit");
        if (line[0] === ":") continue;
        const colon = line.indexOf(":");
        if ((colon < 0 ? line : line.slice(0, colon)) !== "data") continue;
        const value = colon < 0 ? "" : line.slice(line[colon + 1] === " " ? colon + 2 : colon + 1);
        data.push(value);
        size += value.length + 1;
      }
      if (size + cost(pending, true) > eventChars) return fail(events, "an SSE event is over the size limit");
      return events;
    },
    rethrow() {
      if (failed) throw failed;
    },
  };
}

function causeCode(error: unknown): string | undefined {
  const code = (object(object(error)?.cause) ?? object(error))?.code;
  return typeof code === "string" && SAFE_TAG.test(code) ? code : undefined;
}

export function createAguiClient(
  { url, token }: { url: URL; token?: string },
  options: Partial<AguiLimits> = {},
): AguiClient {
  const limits = { ...AGUI_LIMITS, ...options };
  const problem = destinationProblem(url);
  if (problem) throw new AguiError("policy", "AG-UI URL refused: " + problem);
  if (token !== undefined && !BEARER.test(token)) throw new AguiError("policy", "AG-UI token is not a bearer token");
  const target = new URL(url.href);
  const redact = (text: string) => (token ? text.replaceAll(token, "[redacted]") : text);
  const path = redact(target.pathname);
  const failure = (kind: AguiErrorKind, detail: string, status?: number, code?: string) => {
    const safeCode = code !== undefined && SAFE_TAG.test(code) && !(token && code.includes(token)) ? code : undefined;
    const message = ["POST", path, status, detail, safeCode].filter((part) => part !== undefined).join(" ");
    return new AguiError(kind, redact(message), status, safeCode);
  };
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "text/event-stream" };
  if (token) headers.Authorization = "Bearer " + token;

  async function errorBody(response: Response, arm: () => void): Promise<string | undefined> {
    const reader = response.body?.getReader();
    if (!reader) return undefined;
    const parts: Uint8Array[] = [];
    let bytes = 0;
    try {
      while (bytes < limits.errorBodyBytes) {
        const chunk = await reader.read();
        if (chunk.done) break;
        arm();
        parts.push(chunk.value);
        bytes += chunk.value.byteLength;
      }
    } catch {
      return undefined;
    } finally {
      void reader.cancel().catch(() => {});
    }
    const body = Buffer.concat(parts).subarray(0, limits.errorBodyBytes).toString("utf8");
    let data: Record<string, unknown> | undefined;
    try {
      data = object(JSON.parse(body));
    } catch {
      return undefined;
    }
    const code = object(data?.error)?.code ?? data?.code ?? data?.error;
    return typeof code === "string" ? code : undefined;
  }

  return {
    async *run(input, callerSignal) {
      const body = JSON.stringify({ ...input, protocolVersion: "1.0" });
      const controller = new AbortController();
      const signal = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal;
      let expired: "headers" | "idle" | "cap" | "close" | undefined;
      const expire = (why: "headers" | "idle" | "cap" | "close") => () => {
        expired ??= why;
        controller.abort();
      };
      let idle = setTimeout(expire("headers"), limits.headersMs);
      const cap = setTimeout(expire("cap"), limits.capMs);
      let closing = false;
      const arm = () => {
        if (closing) return;
        clearTimeout(idle);
        idle = setTimeout(expire("idle"), limits.idleMs);
      };
      const interrupted = (event: AguiEvent) => event.type === "RUN_FINISHED" && event.runId === input.runId
        && object(event.outcome)?.type === "interrupt";
      const stopped = () => callerSignal?.aborted ? failure("aborted", "aborted")
        : expired ? failure("timeout", expired + " timeout") : undefined;
      try {
        if (callerSignal?.aborted) throw failure("aborted", "aborted");
        let response: Response;
        try {
          response = await fetch(target, { method: "POST", headers, body, redirect: "manual", signal });
        } catch (error) {
          throw stopped() ?? failure("unavailable", "connection failed", undefined, causeCode(error));
        }
        arm();
        const { status } = response;
        if (status >= 300 && status < 400) {
          void response.body?.cancel().catch(() => {});
          throw failure("redirect", "redirect refused", status);
        }
        const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
        if (status !== 200 || type !== "text/event-stream") {
          const code = await errorBody(response, arm);
          const stop = stopped();
          if (stop) throw stop;
          if (status !== 200) throw failure(status === 429 || status === 503 ? "unavailable" : "http", "refused", status, code);
          throw failure("content_type", "not an event stream", status, code);
        }
        if (!response.body) return;
        const reader = response.body.getReader();
        const parser = createSseParser(limits.eventChars);
        const parse = <T>(step: () => T): T => {
          try {
            return step();
          } catch (error) {
            throw error instanceof AguiError ? failure("stream", error.message) : error;
          }
        };
        const queue: { event: AguiEvent; size: number }[] = [];
        let head = 0;
        let queued = 0;
        let end = undefined as { error?: unknown } | undefined;
        let more = () => {};
        let room = () => {};
        void (async () => {
          let carry = 0;
          while (true) {
            if (queued > limits.eventChars) await new Promise<void>((resolve) => { room = resolve; });
            const chunk = await reader.read();
            if (chunk.done) break;
            arm();
            carry += chunk.value.byteLength;
            const events = parse(() => parser.push(chunk.value));
            for (const [i, event] of events.entries()) {
              if (!closing && interrupted(event)) {
                closing = true;
                clearTimeout(idle);
                idle = setTimeout(expire("close"), limits.closeMs);
              }
              const size = i === events.length - 1 ? carry : 0;
              queue.push({ event, size });
              queued += size;
            }
            if (events.length) carry = 0;
            more();
            parse(() => parser.rethrow());
          }
          clearTimeout(idle);
        })().then(() => {
          end = {};
        }, (error: unknown) => {
          end = { error: stopped() ?? (error instanceof AguiError ? error
            : failure("unavailable", "stream failed", undefined, causeCode(error))) };
        }).finally(() => more());
        try {
          while (true) {
            const next = queue[head];
            if (next) {
              if (++head === queue.length) queue.length = head = 0;
              queued -= next.size;
              room();
              yield next.event;
              const stop = stopped();
              if (stop) throw stop;
            } else if (end) {
              if (end.error) throw end.error;
              return;
            } else {
              await new Promise<void>((resolve) => { more = resolve; });
            }
          }
        } finally {
          room();
          void reader.cancel().catch(() => {});
        }
      } finally {
        clearTimeout(idle);
        clearTimeout(cap);
        controller.abort();
      }
    },
  };
}
