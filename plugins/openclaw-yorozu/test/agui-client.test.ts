import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  AGUI_LIMITS, AguiError, createAguiClient, createSseParser, destinationProblem, type AguiErrorKind, type AguiEvent,
} from "../src/agui-client.ts";
import { createAguiRun, type AguiEffect, type AguiEnd } from "../src/agui-events.ts";
import { fakeAgui, fixture, sse } from "./agui-server.ts";
import "./genui-hooks.ts";

const { readKeyFile } = await import("../src/backends.ts");

const token = "agui-secret-token-0001";
const input = {
  threadId: "t1", runId: "r1", state: {}, tools: [], context: [], forwardedProps: {},
  messages: [{ id: "u1", role: "user", content: "Multibyte text: café" }],
};
const fast = { headersMs: 300, idleMs: 300, capMs: 5000 };
const encode = (text: string) => new TextEncoder().encode(text);
const parseAll = (text: string) => createSseParser().push(encode(text));

async function collect(events: AsyncIterable<AguiEvent>, into: AguiEvent[] = []): Promise<AguiEvent[]> {
  for await (const event of events) into.push(event);
  return into;
}

function errorOf(kind: AguiErrorKind, { status, code, detail }: { status?: number; code?: string; detail?: RegExp } = {}) {
  return (error: unknown) => {
    assert.ok(error instanceof AguiError, String(error));
    assert.equal(error.kind, kind, error.message);
    assert.equal(error.status, status);
    if (code !== undefined) assert.equal(error.code, code);
    if (detail) assert.match(error.message, detail);
    for (const text of [String(error), error.stack ?? "", error.message, JSON.stringify(error)]) {
      assert.equal(text.includes(token), false, text);
      assert.equal(text.includes("café"), false, text);
    }
    return true;
  };
}

test("the destination policy accepts only literal loopback without userinfo, query or fragment", async (t) => {
  for (const url of ["http://127.0.0.1:8000/agent", "https://127.0.0.1/", "http://[::1]:9/a/b"]) {
    assert.equal(destinationProblem(new URL(url)), undefined, url);
    assert.doesNotThrow(() => createAguiClient({ url: new URL(url), token }), url);
  }
  for (const url of ["http://localhost:8000/", "http://LOCALHOST/", "http://localhost.example.com/", "http://example.com/",
    "http://127.0.0.2/", "http://10.0.0.5/", "http://[::2]/", "ftp://127.0.0.1/", "ws://127.0.0.1/", "http://user:pass@127.0.0.1/",
    "http://user@127.0.0.1/", "http://127.0.0.1/?q=1", "http://127.0.0.1/?", "http://127.0.0.1/#frag", "http://127.0.0.1/#"]) {
    assert.throws(() => createAguiClient({ url: new URL(url), token }), errorOf("policy", { detail: /refused/ }), url);
  }
  for (const bad of ["", "two words", "line\nbreak", "tab\tbed", "x".repeat(4097), "café"]) {
    assert.throws(() => createAguiClient({ url: new URL("http://127.0.0.1/"), token: bad }), errorOf("policy"));
  }
  const server = await fakeAgui(t, []);
  assert.throws(() => createAguiClient({ url: new URL(`http://localhost:${server.port}/agent`) }), errorOf("policy"));
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(collect(createAguiClient({ url: server.url, token }).run(input, aborted.signal)), errorOf("aborted"));
  assert.equal(server.count(), 0);
});

test("the POST carries exactly the JSON body, protocolVersion 1.0 and the bearer token", async (t) => {
  const server = await fakeAgui(t, [
    { path: "/agent", reply: { fixture: "run-basic" } },
    { path: "/agent", reply: { fixture: "run-basic" } },
  ]);
  const received = await collect(createAguiClient({ url: server.url, token }, fast).run({ ...input, protocolVersion: "0.9" }));
  assert.deepEqual(received, parseAll(fixture("run-basic")));
  const request = await server.request(1);
  assert.equal(request.method, "POST");
  assert.equal(request.headers["content-type"], "application/json");
  assert.equal(request.headers.accept, "text/event-stream");
  assert.equal(request.headers.authorization, "Bearer " + token);
  assert.equal(request.headers.cookie, undefined);
  assert.equal(request.headers["proxy-authorization"], undefined);
  assert.deepEqual(JSON.parse(request.body.toString("utf8")), { ...input, protocolVersion: "1.0" });
  await collect(createAguiClient({ url: server.url }, fast).run(input));
  assert.equal((await server.request(2)).headers.authorization, undefined);
});

const framed = ": comment\r\nevent: custom\r\nid: 7\r\nretry: 1000\r\ndata: {\"type\":\"A\",\r\ndata: \"n\":1}\r\n\r\n"
  + "data:{\"type\":\"B\"}\r\r"
  + "unknown: field\ndata\ndata: {\"type\":\"C\",\"s\":\"café 漢字 🎉\"}\n\n"
  + ":\n\ndata: {\"type\":\"D\"}\r\n\r\n"
  + "data: {\"type\":\"never dispatched\"}";
const framedEvents = [{ type: "A", n: 1 }, { type: "B" }, { type: "C", s: "café 漢字 🎉" }, { type: "D" }];

test("framing: LF, CR and CRLF, comments, multi-line data and ignored fields", async (t) => {
  assert.deepEqual(parseAll(framed), framedEvents);
  const server = await fakeAgui(t, [{ path: "/agent", reply: { headers: sse, body: framed } }]);
  assert.deepEqual(await collect(createAguiClient({ url: server.url, token }, fast).run(input)), framedEvents);
});

function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

test("random byte segmentation gives identical output", async (t) => {
  const text = framed + "\n\n" + fixture("subagents") + fixture("reasoning");
  const bytes = encode(text);
  const reference = parseAll(text);
  assert.ok(reference.length > 20);
  for (let seed = 1; seed <= 300; seed++) {
    const rand = random(seed);
    const parser = createSseParser();
    const out: AguiEvent[] = [];
    for (let at = 0; at < bytes.length;) {
      const size = 1 + Math.floor(rand() * (rand() < 0.5 ? 3 : 40));
      out.push(...parser.push(bytes.subarray(at, at + size)));
      at += size;
    }
    assert.deepEqual(out, reference, "seed " + seed);
  }
  const small = encode(framed);
  const chunks: { afterMs: number; body: Uint8Array }[] = [];
  const rand = random(99);
  for (let at = 0; at < small.length;) {
    const size = 1 + Math.floor(rand() * 5);
    chunks.push({ afterMs: 0, body: small.subarray(at, at + size) });
    at += size;
  }
  const server = await fakeAgui(t, [{ path: "/agent", reply: { headers: sse, chunks } }]);
  assert.deepEqual(await collect(createAguiClient({ url: server.url, token }, fast).run(input)), framedEvents);
});

test("limits: event size, unterminated line, non-object data", async (t) => {
  assert.throws(() => createSseParser(100).push(encode("data: \"" + "x".repeat(200) + "\"\n\n")), errorOf("stream"));
  assert.throws(() => createSseParser(100).push(encode("data: " + "x".repeat(200))), errorOf("stream"));
  assert.throws(() => createSseParser(100).push(encode("data: 1\ndata: 2\n".repeat(40))), errorOf("stream"));
  assert.throws(() => parseAll("data: not json\n\n"), errorOf("stream"));
  const parser = createSseParser();
  assert.deepEqual(parser.push(encode("data: {\"type\":\"A\"}\n\ndata: oops\n\ndata: {\"type\":\"B\"}\n\n")), [{ type: "A" }]);
  assert.throws(() => parser.rethrow(), errorOf("stream"));
  assert.throws(() => parser.push(encode("data: {\"type\":\"C\"}\n\n")), errorOf("stream"));
  assert.throws(() => parseAll("data: [1]\n\n"), errorOf("stream"));
  assert.throws(() => parseAll("data: null\n\n"), errorOf("stream"));
  const server = await fakeAgui(t, [
    { path: "/agent", reply: { headers: sse, body: "data: {\"type\":\"" + "x".repeat(200) + "\"}\n\n" } },
    { path: "/agent", reply: { headers: sse, body: "data: {\"type\":\"A\"}\n\ndata: oops\n\n" } },
  ]);
  await assert.rejects(collect(createAguiClient({ url: server.url, token }, { ...fast, eventChars: 100 }).run(input)),
    errorOf("stream", { detail: /size limit/ }));
  const received: AguiEvent[] = [];
  await assert.rejects(collect(createAguiClient({ url: server.url, token }, fast).run(input), received), errorOf("stream"));
  assert.deepEqual(received, [{ type: "A" }]);
});

test("an event at the size limit is accepted or refused the same however the stream is split", () => {
  const line = (n: number) => "data: {\"type\":\"A\",\"s\":\"" + "x".repeat(n) + "\"}";
  for (const [n, ok] of [[80, true], [81, false]] as const) {
    const text = line(n) + "\n\n";
    for (let at = 0; at <= text.length; at++) {
      const parser = createSseParser(100);
      const run = () => [...parser.push(encode(text.slice(0, at))), ...parser.push(encode(text.slice(at)))];
      if (ok) assert.deepEqual(run(), [{ type: "A", s: "x".repeat(n) }], "split at " + at);
      else assert.throws(run, errorOf("stream", { detail: /size limit/ }), "split at " + at);
    }
  }
});

test("a multi-line event ending in an empty data line is accepted or refused the same at every split, including after da", () => {
  const text = "data: {\"type\":\"A\"}\ndata:\n\n";
  const limit = "{\"type\":\"A\"}".length + 2;
  for (const [eventChars, ok] of [[limit, true], [limit - 1, false]] as const) {
    for (let at = 0; at <= text.length; at++) {
      const parser = createSseParser(eventChars);
      const run = () => [...parser.push(encode(text.slice(0, at))), ...parser.push(encode(text.slice(at)))];
      if (ok) assert.deepEqual(run(), [{ type: "A" }], "split at " + at);
      else assert.throws(run, errorOf("stream", { detail: /size limit/ }), "split at " + at);
    }
  }
});

test("a body that closed in time keeps the interrupt armed even when the consumer pulls late", { timeout: 3000 }, async (t) => {
  const server = await fakeAgui(t, [{ path: "/agent", reply: { headers: sse, body: fixture("interrupt") } }]);
  const client = createAguiClient({ url: server.url, token }, { ...fast, idleMs: 60_000, closeMs: 100 });
  const reducer = createAguiRun({ threadId: "t1", runId: "r1", label: "Agent" });
  const effects: AguiEffect[] = [];
  for await (const event of client.run(input)) {
    effects.push(...reducer.push(event));
    if (event.type === "RUN_FINISHED") await new Promise((resolve) => setTimeout(resolve, 300));
  }
  effects.push(...reducer.end("eof"));
  assert.ok(effects.some((effect) => effect.kind === "interrupt"));
  assert.deepEqual(reducer.checkpoint().interrupts.map((entry) => entry.id), ["i1", "i2"]);
});

test("an interrupt is armed only if the body closes within the close deadline", { timeout: 3000 }, async (t) => {
  assert.equal(AGUI_LIMITS.closeMs, 10_000);
  const body = fixture("interrupt");
  const server = await fakeAgui(t, [
    { path: "/agent", reply: { headers: sse, body } },
    { path: "/agent", reply: { headers: sse, body, chunks: [{ afterMs: 300, body: ": late\n" }] } },
  ]);
  const client = createAguiClient({ url: server.url, token }, { ...fast, idleMs: 60_000, closeMs: 100 });
  const drive = async () => {
    const reducer = createAguiRun({ threadId: "t1", runId: "r1", label: "Agent" });
    const effects: AguiEffect[] = [];
    let how: AguiEnd = "eof";
    try {
      for await (const event of client.run(input)) effects.push(...reducer.push(event));
    } catch (error) {
      errorOf("timeout", { detail: /close timeout/ })(error);
      how = "lost";
    }
    effects.push(...reducer.end(how));
    return { effects, checkpoint: reducer.checkpoint() };
  };
  const closed = await drive();
  assert.ok(closed.effects.some((effect) => effect.kind === "interrupt"));
  assert.deepEqual(closed.checkpoint.interrupts.map((entry) => entry.id), ["i1", "i2"]);
  const late = await drive();
  assert.equal(late.effects.some((effect) => effect.kind === "interrupt"), false);
  assert.deepEqual(late.checkpoint.interrupts, []);
  assert.deepEqual(late.effects.at(-1), { kind: "fail", text: "Lost contact with Agent; the run may still be going." });
});

test("a body that closes after the deadline never arms an interrupt, however slowly the consumer pulls", { timeout: 5000 },
  async (t) => {
    const body = fixture("interrupt");
    const at = body.indexOf("data: {\"type\":\"RUN_FINISHED\"");
    const late = { afterMs: 80, body: ": late\n" };
    const server = await fakeAgui(t, [
      { path: "/agent", reply: { headers: sse, body, chunks: [late] } },
      { path: "/agent", reply: { headers: sse, body, chunks: [late] } },
      { path: "/agent", reply: { headers: sse, body: body.slice(0, at), chunks: [{ afterMs: 10, body: body.slice(at) }, late] } },
    ]);
    const client = createAguiClient({ url: server.url, token }, { ...fast, idleMs: 60_000, closeMs: 30 });
    const pause = () => new Promise((resolve) => setTimeout(resolve, 130));
    const drive = async (wait: (event: AguiEvent) => Promise<unknown> | undefined) => {
      const reducer = createAguiRun({ threadId: "t1", runId: "r1", label: "Agent" });
      const effects: AguiEffect[] = [];
      let how: AguiEnd = "eof";
      try {
        for await (const event of client.run(input)) {
          effects.push(...reducer.push(event));
          await wait(event);
        }
      } catch (error) {
        errorOf("timeout", { detail: /close timeout/ })(error);
        how = "lost";
      }
      effects.push(...reducer.end(how));
      assert.equal(how, "lost");
      assert.equal(effects.some((effect) => effect.kind === "interrupt"), false);
      assert.deepEqual(reducer.checkpoint().interrupts, []);
    };
    await drive(() => undefined);
    await drive((event) => event.type === "RUN_FINISHED" ? pause() : undefined);
    await drive((event) => event.type === "RUN_STARTED" ? pause() : undefined);
  });

test("an error body is read only up to 4 KiB",{ timeout: 3000 }, async (t) => {
  const server = await fakeAgui(t, [{ path: "/agent", reply: { status: 500, body: "x".repeat(5000), end: "hang" } }]);
  await assert.rejects(collect(createAguiClient({ url: server.url, token }, { ...fast, idleMs: 60_000 }).run(input)),
    errorOf("http", { status: 500 }));
  await (await server.request(1)).closed;
});

for (const status of [301, 302, 303, 307, 308]) {
  test(`a ${status} is refused and its Location is never contacted`, async (t) => {
    const destination = await fakeAgui(t, []);
    const server = await fakeAgui(t, [{ path: "/agent", reply: { status, headers: { Location: destination.url.href } } }]);
    await assert.rejects(collect(createAguiClient({ url: server.url, token }, fast).run(input)),
      errorOf("redirect", { status }));
    assert.equal(destination.count(), 0);
  });
}

for (const [label, reply, kind, status, code] of [
  ["text/plain", { status: 200, headers: { "Content-Type": "text/plain" }, body: "hello" }, "content_type", 200, undefined],
  ["application/json", { status: 200, headers: { "Content-Type": "application/json" }, body: '{"error":{"code":"nope"}}' },
    "content_type", 200, "nope"],
  ["no content type", { status: 200, body: "data: {}\n\n" }, "content_type", 200, undefined],
  ["HTTP 500", { status: 500, body: '{"error":{"code":"internal"}}' }, "http", 500, "internal"],
  ["HTTP 401", { status: 401, body: '{"code":"unauthorized"}' }, "http", 401, "unauthorized"],
  ["HTTP 429", { status: 429 }, "unavailable", 429, undefined],
  ["HTTP 503", { status: 503, headers: sse, body: "data: {}\n\n" }, "unavailable", 503, undefined],
  ["HTTP 204", { status: 204, headers: sse }, "http", 204, undefined],
] as const) {
  test("a response with " + label + " is refused", async (t) => {
    const server = await fakeAgui(t, [{ path: "/agent", reply }]);
    await assert.rejects(collect(createAguiClient({ url: server.url, token }, fast).run(input)),
      errorOf(kind, { status, ...(code !== undefined && { code }) }));
  });
}

test("a parameterised, differently cased event-stream type is accepted", async (t) => {
  const server = await fakeAgui(t, [{ path: "/agent",
    reply: { headers: { "Content-Type": "Text/Event-Stream; charset=utf-8" }, body: "data: {\"type\":\"A\"}\n\n" } }]);
  assert.deepEqual(await collect(createAguiClient({ url: server.url, token }, fast).run(input)), [{ type: "A" }]);
});

test("a closed port and a reset are unavailable", async (t) => {
  const server = await fakeAgui(t, [{ path: "/agent", reply: { headers: sse, body: "data: {\"type\":\"A\"}\n\n", end: "reset" } }]);
  await assert.rejects(collect(createAguiClient({ url: server.url, token }, fast).run(input)), errorOf("unavailable"));
  const closed = await fakeAgui(t, []);
  await closed.close();
  await assert.rejects(collect(createAguiClient({ url: closed.url, token }, fast).run(input)),
    errorOf("unavailable", { code: "ECONNREFUSED" }));
});

test("the header timeout fires and closes the connection", { timeout: 3000 }, async (t) => {
  const server = await fakeAgui(t, [{ path: "/agent", reply: { end: "hang" } }]);
  await assert.rejects(collect(createAguiClient({ url: server.url, token }, { ...fast, headersMs: 100 }).run(input)),
    errorOf("timeout", { detail: /headers timeout/ }));
  await (await server.request(1)).closed;
});

test("the idle timeout fires after the last byte and closes the connection", { timeout: 3000 }, async (t) => {
  const server = await fakeAgui(t, [{ path: "/agent", reply: { headers: sse, body: "data: {\"type\":\"A\"}\n\n", end: "hang" } }]);
  const received: AguiEvent[] = [];
  await assert.rejects(collect(createAguiClient({ url: server.url, token }, { ...fast, idleMs: 100 }).run(input), received),
    errorOf("timeout", { detail: /idle timeout/ }));
  assert.deepEqual(received, [{ type: "A" }]);
  await (await server.request(1)).closed;
});

test("SSE comments count as activity for the idle timeout", { timeout: 3000 }, async (t) => {
  const chunks = [...Array.from({ length: 8 }, () => ({ afterMs: 50, body: ": ping\n" })),
    { afterMs: 50, body: "\ndata: {\"type\":\"A\"}\n\n" }];
  const server = await fakeAgui(t, [{ path: "/agent", reply: { headers: sse, chunks } }]);
  assert.deepEqual(await collect(createAguiClient({ url: server.url, token }, { ...fast, idleMs: 150 }).run(input)),
    [{ type: "A" }]);
});

test("the total cap fires despite activity and closes the connection", { timeout: 3000 }, async (t) => {
  const chunks = Array.from({ length: 30 }, () => ({ afterMs: 40, body: ": ping\n" }));
  const server = await fakeAgui(t, [{ path: "/agent", reply: { headers: sse, chunks } }]);
  await assert.rejects(collect(createAguiClient({ url: server.url, token }, { ...fast, idleMs: 150, capMs: 300 }).run(input)),
    errorOf("timeout", { detail: /cap timeout/ }));
  await (await server.request(1)).closed;
});

test("abort mid-stream stops the run and closes the connection", { timeout: 3000 }, async (t) => {
  const server = await fakeAgui(t, [{ path: "/agent", reply: { headers: sse, body: "data: {\"type\":\"A\"}\n\n", end: "hang" } }]);
  const controller = new AbortController();
  const received: AguiEvent[] = [];
  await assert.rejects((async () => {
    for await (const event of createAguiClient({ url: server.url, token }, { ...fast, idleMs: 60_000 }).run(input, controller.signal)) {
      received.push(event);
      controller.abort();
    }
  })(), errorOf("aborted"));
  assert.deepEqual(received, [{ type: "A" }]);
  await (await server.request(1)).closed;
});

test("the token never appears in an error, even when the server or the URL path echoes it", async (t) => {
  const server = await fakeAgui(t, [
    { path: "/agent/" + token, reply: { status: 500, body: JSON.stringify({ error: { code: token } }) } },
    { path: "/agent/" + token, reply: { status: 400, body: JSON.stringify({ code: "bad-" + token }) } },
    { path: "/agent/" + token, reply: { status: 302, headers: { Location: "http://127.0.0.1:1/" + token } } },
    { path: "/agent/" + token, reply: { status: 200, headers: { "Content-Type": "text/html" }, body: token } },
    { path: "/agent/" + token, reply: { headers: sse, body: "data: " + token + "\n\n" } },
  ]);
  const client = createAguiClient({ url: new URL(server.url.href + "/" + token), token }, fast);
  await assert.rejects(collect(client.run(input)), errorOf("http", { status: 500 }));
  await assert.rejects(collect(client.run(input)), errorOf("http", { status: 400 }));
  await assert.rejects(collect(client.run(input)), errorOf("redirect", { status: 302 }));
  await assert.rejects(collect(client.run(input)), errorOf("content_type", { status: 200 }));
  await assert.rejects(collect(client.run(input)), errorOf("stream"));
});

const keyDir = mkdtempSync(join(tmpdir(), "yorozu-agui-key-"));
after(() => rmSync(keyDir, { recursive: true, force: true }));
const secret = "agui-key-file-secret";

function keyFile(name: string, contents: string | Uint8Array, mode = 0o600): string {
  const file = join(keyDir, name);
  writeFileSync(file, contents, { mode: 0o600 });
  chmodSync(file, mode);
  return file;
}

test("readKeyFile accepts one line in a private regular file owned by the Gateway user", () => {
  assert.deepEqual(readKeyFile(keyFile("plain", secret + "\n")), { token: secret });
  assert.deepEqual(readKeyFile(keyFile("crlf", secret + "\r\n")), { token: secret });
  assert.deepEqual(readKeyFile(keyFile("bare", secret)), { token: secret });
  assert.deepEqual(readKeyFile(keyFile("readonly", secret, 0o400)), { token: secret });
  assert.deepEqual(readKeyFile(keyFile("max", "k".repeat(4096))), { token: "k".repeat(4096) });
});

test("readKeyFile refuses symlinks, loose modes, foreign owners and bad contents without echoing them", () => {
  const target = keyFile("target", secret + "\n");
  const link = join(keyDir, "link");
  symlinkSync(target, link);
  const uid = process.getuid?.() ?? 0;
  for (const [path, reason, owner] of [
    [link, /unreadable \(ELOOP\)/, uid],
    [join(keyDir, "missing"), /unreadable \(ENOENT\)/, uid],
    [keyFile("group", secret, 0o640), /mode is 0640/, uid],
    [keyFile("other", secret, 0o604), /mode is 0604/, uid],
    [keyFile("foreign", secret), /not owned by the Gateway user/, uid + 1],
    [keyFile("multi", secret + "\nsecond\n"), /one line without control characters/, uid],
    [keyFile("tab", secret + "\tx"), /control characters/, uid],
    [keyFile("nul", secret + "\0"), /control characters/, uid],
    [keyFile("empty", ""), /empty/, uid],
    [keyFile("newline", "\n"), /empty/, uid],
    [keyFile("oversize", secret.repeat(300)), /larger than 4 KiB/, uid],
    [keyFile("binary", new Uint8Array([0x61, 0xff, 0x62])), /not UTF-8/, uid],
  ] as const) {
    const result = readKeyFile(path, owner);
    assert.ok("off" in result, path);
    assert.match(result.off, reason, path);
    assert.equal(result.off.includes(secret), false);
  }
  const directory = readKeyFile(mkdtempSync(join(keyDir, "d-")));
  assert.ok("off" in directory && /not a regular file/.test(directory.off));
});

test("readKeyFile refuses a FIFO with no writer without blocking", { skip: process.platform === "win32" }, () => {
  const fifo = join(keyDir, "fifo");
  execFileSync("mkfifo", ["-m", "600", fifo]);
  const result = readKeyFile(fifo);
  assert.ok("off" in result && /not a regular file/.test(result.off));
});
