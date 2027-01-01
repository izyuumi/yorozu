import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

export const fixtureDir = new URL("./fixtures/agui-1.0/", import.meta.url);
export const sse = { "Content-Type": "text/event-stream" };

type Body = string | Uint8Array;

export type Reply = {
  status?: number;
  headers?: Record<string, string>;
  body?: Body;
  chunks?: { afterMs: number; body: Body }[];
  end?: "hang" | "reset";
};

export type Step = { method?: "POST"; path: string; reply: Reply | { fixture: string } };

export type RecordedRequest = {
  method: string | undefined;
  path: string | undefined;
  headers: IncomingHttpHeaders;
  body: Buffer;
  closed: Promise<void>;
};

export const fixture = (name: string) => readFileSync(new URL(name + ".sse", fixtureDir), "utf8");

async function respond(res: ServerResponse, source: Step["reply"]): Promise<void> {
  const reply: Reply = "fixture" in source ? { headers: sse, body: fixture(source.fixture) } : source;
  if (reply.status === undefined && !reply.headers && reply.body === undefined && !reply.chunks) {
    if (reply.end === "reset") {
      res.socket?.resetAndDestroy();
      return;
    }
    if (reply.end === "hang") return;
  }
  res.writeHead(reply.status ?? 200, reply.headers);
  if (reply.body !== undefined) res.write(reply.body);
  for (const chunk of reply.chunks ?? []) {
    await delay(chunk.afterMs);
    if (res.destroyed) return;
    res.write(chunk.body);
  }
  if (reply.end === "reset") res.socket?.resetAndDestroy();
  else if (reply.end === "hang") res.flushHeaders();
  else res.end();
}

export async function fakeAgui(t: TestContext, script: Step[]) {
  const requests: RecordedRequest[] = [];
  const arrivals = new Map<number, ReturnType<typeof Promise.withResolvers<RecordedRequest>>>();
  const responseErrors: unknown[] = [];
  function arrival(n: number) {
    let result = arrivals.get(n);
    if (!result) {
      result = Promise.withResolvers<RecordedRequest>();
      arrivals.set(n, result);
    }
    return result;
  }

  const server = createServer((req, res) => {
    const closed = Promise.withResolvers<void>();
    res.on("close", () => closed.resolve());
    const row: RecordedRequest = { method: req.method, path: req.url, headers: req.headers, body: Buffer.alloc(0),
      closed: closed.promise };
    const n = requests.push(row);
    const step = script[n - 1];
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("error", (error) => responseErrors.push(error));
    req.on("end", () => {
      row.body = Buffer.concat(chunks);
      arrival(n).resolve(row);
      if (!step || row.method !== (step.method ?? "POST") || row.path !== step.path) {
        res.writeHead(500).end();
        return;
      }
      void respond(res, step.reply).catch((error: unknown) => {
        if ((error as { code?: string }).code !== "ERR_STREAM_DESTROYED") responseErrors.push(error);
        res.destroy();
      });
    });
  });

  let closing: Promise<void> | undefined;
  function close(): Promise<void> {
    return closing ??= new Promise((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    });
  }
  t.after(async () => {
    await close();
    assert.deepEqual(responseErrors, []);
    assert.deepEqual(requests.map(({ method, path }) => [method, path]),
      script.map(({ method, path }) => [method ?? "POST", path]));
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    url: new URL(`http://127.0.0.1:${address.port}/agent`),
    port: address.port,
    request: (n: number) => arrival(n).promise,
    count: () => requests.length,
    close,
  };
}
