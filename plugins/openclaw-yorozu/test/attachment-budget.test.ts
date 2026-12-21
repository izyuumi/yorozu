import assert from "node:assert/strict";
import test from "node:test";
import { attachmentBudget, MAX_EARLIER_FILE_CHARS } from "../src/attachment-budget.ts";

type Obj = Record<string, unknown>;
const ctx = { agentId: "main", sessionKey: "own" };
const hook = attachmentBudget((c) => c.sessionKey === "own");
const run = (event: Obj, context = ctx) => hook(event as never, context);

const image = (turn: number, n: number) => Buffer.from(`turn ${turn} image ${n} `.repeat(8)).toString("base64");
const file = (name: string, size: number) => `<file name="${name}" mime="text/plain">\n${name.repeat(Math.ceil(size / name.length)).slice(0, size)}\n</file>`;

type Turn = { text: string; images: string[] };
const earlier: Turn[] = [1, 2, 3].map((t) => ({ text: `turn ${t}`, images: [0, 1, 2, 3].map((n) => image(t, n)) }));
const current: Turn = { text: "now", images: [image(4, 0), image(4, 1)] };

const history = (turns: Turn[]) =>
  turns.flatMap((turn, i) => [
    { role: "user", content: [{ type: "text", text: turn.text }, ...turn.images.map((data) => ({ type: "image", data, mimeType: "image/png" }))] },
    ...(i < turns.length - 1 ? [{ role: "assistant", content: [{ type: "text", text: "ok" }] }] : []),
  ]);

const tools = [{ name: "read", description: "Read a file", input_schema: { type: "object", properties: { path: { type: "string" } } } }];
const protectedFields = { model: "test-model", tools, tool_choice: { type: "auto" } };

const anthropic = (turns: Turn[]) => ({
  ...protectedFields,
  system: [{ type: "text", text: "system" }],
  max_tokens: 1024,
  messages: turns.flatMap((turn, i) => [
    { role: "user", content: [{ type: "text", text: turn.text }, ...turn.images.map((data) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } }))] },
    ...(i < turns.length - 1 ? [{ role: "assistant", content: [{ type: "text", text: "ok" }] }] : []),
  ]),
});
const responses = (turns: Turn[]) => ({
  ...protectedFields,
  instructions: "system",
  input: turns.flatMap((turn, i) => [
    { role: "user", content: [{ type: "input_text", text: turn.text }, ...turn.images.map((data) => ({ type: "input_image", detail: "auto", image_url: `data:image/png;base64,${data}` }))] },
    ...(i < turns.length - 1 ? [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "ok" }] }] : []),
  ]),
});
const chat = (turns: Turn[]) => ({
  ...protectedFields,
  messages: [
    { role: "system", content: "system" },
    ...turns.flatMap((turn, i) => [
      { role: "user", content: [{ type: "text", text: turn.text }, ...turn.images.map((data) => ({ type: "image_url", image_url: { url: `data:image/png;base64,${data}` } }))] },
      ...(i < turns.length - 1 ? [{ role: "assistant", content: "ok" }] : []),
    ]),
  ],
});

const formats = [
  { name: "Anthropic Messages", build: anthropic, list: "messages", image: "image", text: "text", data: (p: Obj) => (p.source as Obj).data },
  { name: "OpenAI Responses", build: responses, list: "input", image: "input_image", text: "input_text", data: (p: Obj) => String(p.image_url).split(",")[1] },
  { name: "Chat Completions", build: chat, list: "messages", image: "image_url", text: "text", data: (p: Obj) => String((p.image_url as Obj).url).split(",")[1] },
] as const;

const userParts = (payload: Obj, list: string) =>
  (payload[list] as Obj[]).filter((m) => m.role === "user").map((m) => m.content as Obj[]);
const STUB = /^\[Earlier attachment omitted from this request: image\/png\. It is saved on the host; open it with your file tools if needed\.\]$/;

for (const format of formats) {
  test(`${format.name}: earlier images keep only the newest four, current images stay whole`, () => {
    const turns = [...earlier, current];
    const payload = format.build(turns);
    const before = JSON.stringify(payload);
    const result = run({ runtime: "embedded", requestKind: "turn", payload, provider: "p", model: "m", messages: history(turns) });
    assert.ok(result);
    assert.equal(JSON.stringify(payload), before);
    const next = result.payload as Obj;
    for (const key of ["tools", "tool_choice", "model"]) assert.equal(JSON.stringify(next[key]), JSON.stringify((payload as Obj)[key]));
    const users = userParts(next, format.list);
    for (const [t, parts] of users.slice(0, 2).entries()) {
      assert.equal(parts[0]?.text, `turn ${t + 1}`);
      assert.equal(parts.length, 5);
      for (const part of parts.slice(1)) {
        assert.equal(part.type, format.text);
        assert.match(String(part.text), STUB);
      }
    }
    assert.deepEqual(users[2]?.slice(1).map((p) => format.data(p)), earlier[2]!.images);
    assert.deepEqual(users[3]?.slice(1).map((p) => format.data(p)), current.images);
    assert.equal(JSON.stringify(users[3]), JSON.stringify(userParts(payload as Obj, format.list)[3]));
  });

  test(`${format.name}: an under-budget payload is left unchanged`, () => {
    const turns = [earlier[0]!, current];
    assert.equal(run({ runtime: "embedded", requestKind: "turn", payload: format.build(turns), messages: history(turns) }), undefined);
  });
}

test("the image byte budget drops older earlier images even under the count", () => {
  const big = (n: number) => "A".repeat(3_000_000) + n;
  const turns: Turn[] = [{ text: "a", images: [big(1), big(2)] }, { text: "b", images: [big(3)] }, current];
  const result = run({ runtime: "embedded", requestKind: "turn", payload: anthropic(turns), messages: history(turns) });
  const users = userParts(result?.payload as Obj, "messages");
  assert.match(String(users[0]?.[1]?.text), STUB);
  assert.equal(((users[0]?.[2]?.source) as Obj)?.data, big(2));
  assert.equal(((users[1]?.[1]?.source) as Obj)?.data, big(3));
});

test("earlier file blocks over the character budget become stubs; current file blocks stay", () => {
  const size = Math.ceil(MAX_EARLIER_FILE_CHARS / 3);
  const files = ["a.txt", "b.txt", "c.txt", "d.txt"].map((n) => file(n, size));
  const now = file("now.txt", MAX_EARLIER_FILE_CHARS * 2);
  const texts = [`first\n${files[0]}\n${files[1]}`, `second\n${files[2]}`, `third\n${files[3]}`, `current\n${now}`];
  const messages = texts.flatMap((text, i) => [{ role: "user", content: text }, ...(i < 3 ? [{ role: "assistant", content: [{ type: "text", text: "ok" }] }] : [])]);
  const payload = { ...protectedFields, messages: messages.map((m) => ({ role: m.role, content: typeof m.content === "string" ? [{ type: "text", text: m.content, cache_control: { type: "ephemeral" } }] : m.content })) };
  const result = run({ runtime: "embedded", requestKind: "turn", payload, messages });
  const users = userParts(result?.payload as Obj, "messages").map((parts) => String(parts[0]?.text));
  assert.equal(users[0], "first\n[Earlier file omitted from this request: a.txt. It is saved on the host; open it with your file tools if needed.]\n[Earlier file omitted from this request: b.txt. It is saved on the host; open it with your file tools if needed.]");
  assert.equal(users[1], texts[1]);
  assert.equal(users[2], texts[2]);
  assert.equal(users[3], texts[3]);
  assert.deepEqual((userParts(result?.payload as Obj, "messages")[0]?.[0] as Obj).cache_control, { type: "ephemeral" });
});

test("string user content and tool-result images are handled safely", () => {
  const big = file("old.txt", MAX_EARLIER_FILE_CHARS + 1);
  const toolImage = image(9, 9);
  const messages = [
    { role: "user", content: [{ type: "text", text: big }, { type: "image", data: toolImage, mimeType: "image/png" }] },
    { role: "toolResult", content: [{ type: "image", data: toolImage, mimeType: "image/png" }] },
    { role: "user", content: "now" },
  ];
  const toolResult = { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "image", source: { type: "base64", media_type: "image/png", data: toolImage } }] }] };
  const earlierImage = { type: "image", source: { type: "base64", media_type: "image/png", data: toolImage } };
  const payload = { ...protectedFields, messages: [{ role: "user", content: [{ type: "text", text: big }, earlierImage] }, toolResult, { role: "user", content: "now" }] };
  const next = run({ runtime: "embedded", requestKind: "turn", payload, messages })?.payload as Obj;
  const list = next.messages as Obj[];
  assert.match(String((list[0]?.content as Obj[])[0]?.text), /^\[Earlier file omitted from this request: old\.txt\./);
  assert.equal((list[0]?.content as Obj[])[1], earlierImage);
  assert.equal(list[1], toolResult);
  assert.equal(list[2], payload.messages[2]);
  const mixed = { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }, { type: "text", text: "now" }] };
  assert.equal(run({ runtime: "embedded", requestKind: "turn", payload: { ...payload, messages: [payload.messages[0], mixed] }, messages }), undefined);
  const stringOnly = { ...payload, messages: [{ role: "user", content: big }, toolResult, { role: "user", content: "now" }] };
  assert.equal(run({ runtime: "embedded", requestKind: "turn", payload: stringOnly, messages }), undefined);
});

test("unknown formats, foreign sessions, other request kinds and thrown errors return undefined", () => {
  const turns = [...earlier, current];
  const messages = history(turns);
  const payload = anthropic(turns);
  assert.ok(run({ runtime: "embedded", requestKind: "turn", payload, messages }));
  assert.equal(run({ runtime: "embedded", requestKind: "turn", payload: { contents: payload.messages }, messages }), undefined);
  assert.equal(run({ runtime: "embedded", requestKind: "turn", payload: "raw", messages }), undefined);
  assert.equal(run({ runtime: "other", requestKind: "turn", payload, messages }), undefined);
  assert.equal(run({ runtime: "embedded", requestKind: "turn", payload, messages }, { agentId: "main", sessionKey: "agent:main:signal:direct:owner" }), undefined);
  for (const requestKind of ["compaction", "side_question", "future"]) assert.equal(run({ runtime: "embedded", requestKind, payload, messages }), undefined);
  assert.equal(run({ runtime: "embedded", requestKind: "turn", payload, messages: [] }), undefined);
  const hostile = new Proxy(payload, { get() { throw new Error("hostile"); } });
  assert.equal(run({ runtime: "embedded", requestKind: "turn", payload: hostile, messages }), undefined);
  const throwing = attachmentBudget(() => { throw new Error("hostile"); });
  assert.equal(throwing({ runtime: "embedded", requestKind: "turn", payload, messages } as never, ctx), undefined);
});

test("CLI payload images and earlier prompt file blocks are bounded", () => {
  const turns = [...earlier, current];
  const messages = history(turns);
  const old = file("old.txt", MAX_EARLIER_FILE_CHARS + 10);
  const kept = file("kept.txt", 100);
  const now = file("now.txt", MAX_EARLIER_FILE_CHARS + 10);
  (messages[0]!.content as Obj[]).push({ type: "text", text: old });
  (messages[2]!.content as Obj[]).push({ type: "text", text: kept });
  (messages.at(-1)!.content as Obj[]).push({ type: "text", text: now });
  const images = [...earlier.flatMap((t) => t.images), ...current.images].map((data, i) => ({ type: "image", data, mimeType: "image/png", ...(i === 0 && { displayName: "photo.png" }) }));
  const prompt = `User: turn 1\n${old}\n\nAssistant: ok\n\nUser: turn 2\n${kept}\n\nUser: turn 3\n\nUser: now\n${now}`;
  const payload = { prompt, appendContext: "ctx", images };
  const before = JSON.stringify(payload);
  const next = run({ runtime: "cli", requestKind: "turn", payload, messages })?.payload as Obj;
  assert.equal(JSON.stringify(payload), before);
  assert.deepEqual(Object.keys(next).sort(), ["appendContext", "images", "prompt"]);
  assert.equal(next.appendContext, "ctx");
  assert.deepEqual((next.images as Obj[]).map((i) => i.data), [...earlier[2]!.images, ...current.images]);
  const text = String(next.prompt);
  assert.ok(!text.includes(old));
  assert.ok(text.includes("[Earlier file omitted from this request: old.txt."));
  assert.ok(text.includes(kept));
  assert.ok(text.includes(now));
  assert.ok(text.includes("[Earlier attachment omitted from this request: photo.png."));
  assert.equal(text.match(/Earlier attachment omitted/g)?.length, 8);
  assert.equal(run({ runtime: "cli", requestKind: "turn", payload: { prompt: "hi", images: current.images.map((data) => ({ type: "image", data, mimeType: "image/png" })) }, messages }), undefined);
  assert.equal(run({ runtime: "cli", requestKind: "compaction", payload, messages }), undefined);
});

const FILE_STUB = (name: string) => `[Earlier file omitted from this request: ${name}. It is saved on the host; open it with your file tools if needed.]`;
const IMAGE_STUB = (label: string) => `[Earlier attachment omitted from this request: ${label}. It is saved on the host; open it with your file tools if needed.]`;

test("generated user messages after the human turn do not take its place", () => {
  const turns = [...earlier, current];
  const generated = [
    { role: "user", content: [{ type: "text", text: "OpenClaw runtime context: now" }, { type: "image", data: earlier[0]!.images[0], mimeType: "image/png" }], runtimeContextCarrier: true },
    { role: "user", content: "operator update now", operatorMessage: { turnScoped: true } },
    { role: "user", content: [{ type: "text", text: "summary now" }], synthetic: true },
    { role: "user", content: "retained now", runtimeContext: {} },
  ];
  const messages = [...history(turns), ...generated];
  const base = anthropic(turns);
  const asPayload = (part: Obj) => (part.type === "image" ? { type: "image", source: { type: "base64", media_type: "image/png", data: part.data } } : part);
  const extra = generated.map((m) => ({ role: "user", content: typeof m.content === "string" ? m.content : (m.content as Obj[]).map(asPayload) }));
  const payload = { ...base, messages: [...base.messages, ...extra] };
  const textOnly = extra.map((m) => (Array.isArray(m.content) ? { ...m, content: m.content.slice(0, 1) } : m));
  assert.equal(run({ runtime: "embedded", requestKind: "turn", payload: { ...base, messages: [...base.messages, ...textOnly] }, messages }), undefined);
  assert.equal(run({ runtime: "embedded", requestKind: "turn", payload: { ...base, messages: [...base.messages, ...extra.slice(1)] }, messages }), undefined);
  const next = run({ runtime: "embedded", requestKind: "turn", payload, messages })?.payload as Obj;
  const users = userParts(next, "messages");
  assert.deepEqual(users[3]?.slice(1).map((p) => (p.source as Obj).data), current.images);
  assert.deepEqual(users[2]?.slice(1).map((p) => (p.source as Obj).data), earlier[2]!.images);
  assert.match(String(users[0]?.[1]?.text), STUB);
  assert.deepEqual((next.messages as Obj[]).slice(-4), extra);
});

test("Chat Completions tool-result images are never trimmed or taken for a human turn", () => {
  const turns = [...earlier, current];
  const reread = earlier[0]!.images[0]!;
  const messages = [
    ...history(turns),
    { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "read", arguments: {} }] },
    { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "image", data: reread, mimeType: "image/png" }] },
  ];
  const toolImages = (data: string) => ({
    role: "user",
    content: [{ type: "text", text: "Image(s) from tool result #1 (read):" }, { type: "image_url", image_url: { url: `data:image/png;base64,${data}` } }],
  });
  const base = chat(turns);
  const list = base.messages as Obj[];
  const firstReply = list.findIndex((m) => m.role === "assistant");
  const older = toolImages(earlier[1]!.images[0]!);
  const payload = {
    ...base,
    messages: [
      ...list.slice(0, firstReply + 1),
      { role: "tool", tool_call_id: "t0", content: "(see attached image)" },
      older,
      ...list.slice(firstReply + 1),
      { role: "assistant", content: null, tool_calls: [{ id: "t1", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "t1", content: "(see attached image)" },
      toolImages(reread),
    ],
  };
  const next = run({ runtime: "embedded", requestKind: "turn", payload, messages })?.payload as Obj;
  const out = next.messages as Obj[];
  assert.equal(out.at(-1), payload.messages.at(-1));
  assert.equal(out[firstReply + 2], older);
  const humans = out.filter((m) => m.role === "user" && !String((m.content as Obj[])[0]?.text).startsWith("Image(s)")).map((m) => m.content as Obj[]);
  assert.match(String(humans[0]?.[1]?.text), STUB);
  assert.deepEqual(humans[3]?.slice(1).map((p) => String((p.image_url as Obj).url).split(",")[1]), current.images);
});

test("file blocks need the real attachment tag and never swallow prose", () => {
  const big = file("old.txt", MAX_EARLIER_FILE_CHARS + 1);
  const prose = "<file-list>\na.txt\n</file-list>\nSee <file> and <file x> here.\n";
  const messages = [
    { role: "user", content: `${prose}${big}` },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: "now" },
  ];
  const payload = { ...protectedFields, messages: messages.map((m) => ({ role: m.role, content: typeof m.content === "string" ? m.content : "ok" })) };
  const next = run({ runtime: "embedded", requestKind: "turn", payload, messages })?.payload as Obj;
  assert.equal((next.messages as Obj[])[0]?.content, `${prose}${FILE_STUB("old.txt")}`);
});

test("adversarial file tags are scanned in linear time", () => {
  const texts = [
    "<file ".repeat(90_000),
    "<file name=\"a\">".repeat(36_000),
    `${"<file name=\"a\">x".repeat(30_000)}</file>`,
    `<file name="${"a".repeat(540_000)}`,
    `${"</file>".repeat(40_000)}<file name="a">`.repeat(2),
  ];
  for (const text of texts) {
    const messages = [{ role: "user", content: text }, { role: "assistant", content: "ok" }, { role: "user", content: "now" }];
    const payload = { ...protectedFields, messages: [...messages] };
    const t0 = performance.now();
    run({ runtime: "embedded", requestKind: "turn", payload, messages });
    run({ runtime: "cli", requestKind: "turn", payload: { prompt: `${text}\n${text}` }, messages });
    const ms = performance.now() - t0;
    assert.ok(ms < 1000, `took ${ms} ms`);
  }
});

test("a resent image or file budgets the earlier copies and keeps the current one", () => {
  const same = image(1, 0);
  const doc = file("same.txt", MAX_EARLIER_FILE_CHARS + 1);
  const turns: Turn[] = [
    { text: `first\n${doc}`, images: [same, image(1, 1)] },
    { text: "second", images: [1, 2, 3, 4].map((n) => image(2, n)) },
    { text: `again\n${doc}`, images: [same] },
  ];
  const messages = history(turns);
  const next = run({ runtime: "embedded", requestKind: "turn", payload: anthropic(turns), messages })?.payload as Obj;
  const users = userParts(next, "messages");
  assert.equal(users[0]?.[0]?.text, `first\n${FILE_STUB("same.txt")}`);
  assert.match(String(users[0]?.[1]?.text), STUB);
  assert.match(String(users[0]?.[2]?.text), STUB);
  assert.deepEqual(users[1]?.slice(1).map((p) => (p.source as Obj).data), turns[1]!.images);
  assert.equal(users[2]?.[0]?.text, `again\n${doc}`);
  assert.deepEqual(users[2]?.slice(1).map((p) => (p.source as Obj).data), [same]);

  const images = turns.flatMap((t) => t.images).map((data) => ({ type: "image", data, mimeType: "image/png" }));
  const prompt = `User: first\n${doc}\n\nUser: second\n\nUser: again\n${doc}`;
  const cliNext = run({ runtime: "cli", requestKind: "turn", payload: { prompt, images }, messages })?.payload as Obj;
  assert.deepEqual((cliNext.images as Obj[]).map((i) => i.data), [same, ...turns[1]!.images, same]);
  assert.equal(cliNext.prompt, `${prompt}\n\n${IMAGE_STUB("image/png")}`);
});

test("CLI keeps file blocks that assistant or tool text also quotes", () => {
  const doc = file("quoted.txt", MAX_EARLIER_FILE_CHARS + 1);
  const messages = [
    { role: "user", content: [{ type: "text", text: `first\n${doc}` }] },
    { role: "assistant", content: [{ type: "text", text: `Here it is:\n${doc}` }] },
    { role: "user", content: [{ type: "text", text: "now" }] },
  ];
  const prompt = `User: first\n${doc}\n\nAssistant: Here it is:\n${doc}\n\nUser: now`;
  assert.equal(run({ runtime: "cli", requestKind: "turn", payload: { prompt }, messages }), undefined);
  const plain = [messages[0]!, { role: "assistant", content: [{ type: "text", text: "ok" }] }, messages[2]!];
  assert.equal(run({ runtime: "cli", requestKind: "turn", payload: { prompt }, messages: plain }), undefined);
  const next = run({ runtime: "cli", requestKind: "turn", payload: { prompt: `User: first\n${doc}\n\nUser: now` }, messages: plain })?.payload as Obj;
  assert.equal(next.prompt, `User: first\n${FILE_STUB("quoted.txt")}\n\nUser: now`);
});

test("a generated quote of a resent file is never taken for the current turn when history is omitted", () => {
  const doc = file("notes.txt", MAX_EARLIER_FILE_CHARS + 1);
  const messages: Obj[] = [
    { role: "user", content: [{ type: "text", text: "first" }, { type: "text", text: doc }] },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: [{ type: "text", text: "second" }] },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: [{ type: "text", text: "again" }, { type: "text", text: doc }] },
    { role: "user", content: [{ type: "text", text: "OpenClaw runtime context" }], runtimeContextCarrier: true },
    { role: "user", content: [{ type: "text", text: `Quoted: again\n${doc}` }], synthetic: true },
  ];
  const turn = { role: "user", content: [{ type: "text", text: "again" }, { type: "text", text: doc }] };
  const quote = { role: "user", content: [{ type: "text", text: `Quoted: again\n${doc}` }] };
  const omitted = {
    ...protectedFields,
    messages: [{ role: "user", content: [{ type: "text", text: "second" }] }, { role: "assistant", content: "ok" }, turn, { role: "user", content: "OpenClaw runtime context" }, quote],
  };
  assert.equal(run({ runtime: "embedded", requestKind: "turn", payload: omitted, messages }), undefined);
  const unflagged = messages.slice(0, -1);
  assert.equal(run({ runtime: "embedded", requestKind: "turn", payload: omitted, messages: unflagged }), undefined);
  const prompt = `User: second\n\nUser: again\n${doc}\n\nQuoted: again\n${doc}`;
  assert.equal(run({ runtime: "cli", requestKind: "turn", payload: { prompt }, messages }), undefined);
});

test("an earlier turn identical to the current one still lets earlier images be budgeted", () => {
  const turns: Turn[] = [...earlier, { text: "yes", images: [] }, { text: "yes", images: [] }];
  const users = userParts(run({ runtime: "embedded", requestKind: "turn", payload: anthropic(turns), messages: history(turns) })?.payload as Obj, "messages");
  assert.match(String(users[0]?.[1]?.text), STUB);
  assert.equal(users[4]?.[0]?.text, "yes");
});

test("many complete or malformed file tags stay well under a second", () => {
  const many = Array.from({ length: 20_000 }, (_, i) => file(`f${i}.txt`, 150)).join("\n");
  const tiny = `<file name="a">x</file>`.repeat(110_000);
  const mixed = Array.from({ length: 30_000 }, (_, i) => (i % 2 ? file(`m${i}.txt`, 150) : `<file name="open">`)).join("\n");
  const convo = (text: string) => [{ role: "user", content: text }, { role: "assistant", content: "ok" }, { role: "user", content: "now" }];
  for (const text of [many, tiny, mixed]) {
    const messages = convo(text);
    const t0 = performance.now();
    const next = run({ runtime: "embedded", requestKind: "turn", payload: { ...protectedFields, messages: [...messages] }, messages })?.payload as Obj | undefined;
    const cliNext = run({ runtime: "cli", requestKind: "turn", payload: { prompt: `User: ${text}\n\nUser: now` }, messages })?.payload as Obj | undefined;
    const ms = performance.now() - t0;
    assert.ok(ms < 1000, `took ${ms} ms`);
    if (next) assert.ok(String((next.messages as Obj[])[0]?.content).length < text.length);
    if (cliNext) assert.ok(String(cliNext.prompt).length < text.length + 12);
  }
  const next = run({ runtime: "embedded", requestKind: "turn", payload: { ...protectedFields, messages: convo(many) }, messages: convo(many) })?.payload as Obj;
  assert.ok(String((next.messages as Obj[])[0]?.content).includes(FILE_STUB("f0.txt")));
  assert.equal(run({ runtime: "embedded", requestKind: "turn", payload: { ...protectedFields, messages: convo(tiny) }, messages: convo(tiny) }), undefined);
});

test("CLI keeps images that tool results also hold and files the prompt places elsewhere", () => {
  const shared = earlier[0]!.images[0]!;
  const messages: Obj[] = history([...earlier, current]);
  messages.splice(-1, 0, { role: "toolResult", content: [{ type: "image", data: shared, mimeType: "image/png" }] });
  const images = [shared, ...earlier[1]!.images, ...earlier[2]!.images, ...current.images].map((data) => ({ type: "image", data, mimeType: "image/png" }));
  const next = run({ runtime: "cli", requestKind: "turn", payload: { prompt: "User: now", images }, messages })?.payload as Obj;
  assert.deepEqual((next.images as Obj[]).map((i) => i.data), [shared, ...earlier[2]!.images, ...current.images]);

  const doc = file("placed.txt", MAX_EARLIER_FILE_CHARS + 1);
  const plain = [
    { role: "user", content: [{ type: "text", text: `first\n${doc}` }] },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: [{ type: "text", text: "now" }] },
  ];
  assert.equal(run({ runtime: "cli", requestKind: "turn", payload: { prompt: `User: first\n\nAssistant: Here it is:\n${doc}\n\nUser: now` }, messages: plain }), undefined);
});

test("an omitted earlier copy of the current turn never lets a quote take its place", () => {
  const doc = file("notes.txt", MAX_EARLIER_FILE_CHARS + 1);
  const parts = () => [{ type: "text", text: "again" }, { type: "text", text: doc }];
  const ok = { role: "assistant", content: [{ type: "text", text: "ok" }] };
  const messages: Obj[] = [
    { role: "user", content: parts() },
    ok,
    { role: "user", content: [{ type: "text", text: "second" }] },
    ok,
    { role: "user", content: parts() },
    { role: "user", content: [{ type: "text", text: "OpenClaw runtime context" }], runtimeContextCarrier: true },
  ];
  const turn = { role: "user", content: parts() };
  const quote = { role: "user", content: [{ type: "text", text: `Quoted: again\n${doc}` }] };
  const tail = [turn, { role: "user", content: "OpenClaw runtime context" }, quote];
  const omitted = { ...protectedFields, messages: [{ role: "user", content: [{ type: "text", text: "second" }] }, { role: "assistant", content: "ok" }, ...tail] };
  assert.equal(run({ runtime: "embedded", requestKind: "turn", payload: omitted, messages }), undefined);
  const exactQuote = { ...omitted, messages: [{ role: "user", content: parts() }, ...omitted.messages, { role: "user", content: parts() }] };
  assert.equal(run({ runtime: "embedded", requestKind: "turn", payload: exactQuote, messages }), undefined);

  const sameCount = { ...protectedFields, messages: [{ role: "user", content: [{ type: "text", text: "second" }] }, { role: "assistant", content: "ok" }, turn, { role: "user", content: "OpenClaw runtime context" }, { role: "user", content: parts() }] };
  assert.equal(run({ runtime: "embedded", requestKind: "turn", payload: sameCount, messages }), undefined);

  const full = { ...protectedFields, messages: [{ role: "user", content: parts() }, { role: "assistant", content: "ok" }, ...omitted.messages.slice(0, -1)] };
  const next = run({ runtime: "embedded", requestKind: "turn", payload: full, messages })?.payload as Obj;
  const list = next.messages as Obj[];
  assert.deepEqual(list[0]?.content, [{ type: "text", text: "again" }, { type: "text", text: FILE_STUB("notes.txt") }]);
  assert.equal(list[4], turn);

  const quoted = [...messages, { role: "user", content: [{ type: "text", text: `Quoted: again\n${doc}` }], synthetic: true }];
  const withQuote = { ...full, messages: [...full.messages, quote] };
  const quotedNext = (run({ runtime: "embedded", requestKind: "turn", payload: withQuote, messages: quoted })?.payload as Obj).messages as Obj[];
  assert.deepEqual(quotedNext[0]?.content, [{ type: "text", text: "again" }, { type: "text", text: FILE_STUB("notes.txt") }]);
  assert.equal(quotedNext[4], turn);
  assert.equal(quotedNext.at(-1), quote);

  const copied = [...messages, { role: "user", content: parts(), synthetic: true }];
  const withCopy = { ...full, messages: [...full.messages, { role: "user", content: parts() }] };
  assert.equal(run({ runtime: "embedded", requestKind: "turn", payload: withCopy, messages: copied }), undefined);

  for (const prompt of [
    `User: second\n\nUser: again\n${doc}\n\nQuoted: again\n${doc}`,
    `User: again\n${doc}\n\nUser: second\n\nUser: again\n${doc}\n\nQuoted: again\n${doc}`,
    `User: again\n${doc}\n\nUser: second\n\nUser: again\n${doc}`,
  ]) {
    assert.equal(run({ runtime: "cli", requestKind: "turn", payload: { prompt }, messages }), undefined);
  }
});

test("CLI keeps a standalone earlier file part that the prompt shows only inside other text", () => {
  const doc = file("standalone.txt", MAX_EARLIER_FILE_CHARS + 1);
  const ok = { role: "assistant", content: [{ type: "text", text: "ok" }] };
  const now = { role: "user", content: [{ type: "text", text: "now" }] };
  const split = [{ role: "user", content: [{ type: "text", text: "first" }, { type: "text", text: doc }] }, ok, now];
  const quoted = `User: first\n\nAssistant: Here it is:\n${doc}\n\nUser: now`;
  assert.equal(run({ runtime: "cli", requestKind: "turn", payload: { prompt: quoted }, messages: split }), undefined);
  const bare = [{ role: "user", content: [{ type: "text", text: doc }] }, ok, now];
  assert.equal(run({ runtime: "cli", requestKind: "turn", payload: { prompt: `User: hi\n\nAssistant: ${doc}\n\nUser: now` }, messages: bare }), undefined);
  const next = run({ runtime: "cli", requestKind: "turn", payload: { prompt: `User: first\n${doc}\n\nUser: now` }, messages: split })?.payload as Obj;
  assert.equal(next.prompt, `User: first\n${FILE_STUB("standalone.txt")}\n\nUser: now`);
});

test("a current turn with many text parts is matched in linear time", () => {
  const parts = [{ type: "text", text: "a".repeat(540_000) }, ...Array.from({ length: 3_300 }, () => ({ type: "text", text: "aaaaab" }))];
  const turns = [...earlier];
  const messages: Obj[] = [...history(turns), { role: "assistant", content: [{ type: "text", text: "ok" }] }, { role: "user", content: parts }];
  const base = anthropic(turns);
  const payload = { ...base, messages: [...base.messages, { role: "assistant", content: [{ type: "text", text: "ok" }] }, { role: "user", content: parts }] };
  const doc = file("early.txt", MAX_EARLIER_FILE_CHARS + 1);
  const cliMessages = messages.map((m, i) => (i === 0 ? { ...m, content: [...(m.content as Obj[]), { type: "text", text: doc }] } : m));
  const prompt = `User: turn 1\n${doc}\n\nUser: turn 2\n\nUser: turn 3\n\nUser: ${parts.map((p) => p.text).join("\n")}`;
  const t0 = performance.now();
  const next = run({ runtime: "embedded", requestKind: "turn", payload, messages })?.payload as Obj;
  const cliNext = run({ runtime: "cli", requestKind: "turn", payload: { prompt }, messages: cliMessages })?.payload as Obj;
  const ms = performance.now() - t0;
  assert.ok(ms < 1000, `took ${ms} ms`);
  assert.match(String(userParts(next, "messages")[0]?.[1]?.text), STUB);
  assert.equal(userParts(next, "messages")[3], parts);
  assert.equal(cliNext.prompt, prompt.replace(doc, FILE_STUB("early.txt")));
});

const generatedHistory = (turns: Turn[]) => {
  const base = history(turns);
  const operator = { role: "user", content: "operator update", operatorMessage: { turnScoped: true } };
  const carrier = { role: "user", content: [{ type: "text", text: "OpenClaw runtime context" }, { type: "text", text: "cwd: ~" }], runtimeContextCarrier: true };
  return [...base.slice(0, 2), operator, ...base.slice(2, -1), carrier, base.at(-1)!];
};
const withGenerated = (list: readonly Obj[], operator: Obj, carrier: Obj, tail: Obj[] = []) => [...list.slice(0, 2), operator, ...list.slice(2, -1), carrier, list.at(-1)!, ...tail];

for (const role of ["developer", "system"]) {
  test(`OpenAI Responses: generated context projected as ${role} still lets earlier images be budgeted`, () => {
    const turns = [...earlier, current];
    const messages = generatedHistory(turns);
    const item = (text: string) => ({ type: "message", role, content: [{ type: "input_text", text }] });
    const r = responses(turns);
    const operator = item("operator update");
    const carrier = item("OpenClaw runtime context\ncwd: ~");
    const prompt = item("system prompt");
    const payload = { ...r, input: withGenerated(r.input, operator, carrier, [prompt]) };
    const next = run({ runtime: "embedded", requestKind: "turn", payload, messages })?.payload as Obj;
    const users = userParts(next, "input");
    assert.equal(users.length, 4);
    for (const parts of users.slice(0, 2)) for (const part of parts.slice(1)) assert.match(String(part.text), STUB);
    assert.deepEqual(users[2]?.slice(1).map((p) => String(p.image_url).split(",")[1]), earlier[2]!.images);
    assert.equal(JSON.stringify(users[3]), JSON.stringify(userParts(payload, "input")[3]));
    assert.deepEqual((next.input as Obj[]).filter((i) => i.role === role), [operator, carrier, prompt]);
    assert.ok((next.input as Obj[]).includes(operator) && (next.input as Obj[]).includes(carrier) && (next.input as Obj[]).includes(prompt));

    const wrong = { ...r, input: withGenerated(r.input, operator, item("OpenClaw runtime context"), [prompt]) };
    assert.equal(run({ runtime: "embedded", requestKind: "turn", payload: wrong, messages }), undefined);
    const human = { ...payload, input: (payload.input as Obj[]).map((i, n) => (n === 0 ? { ...i, role } : i)) };
    assert.equal(run({ runtime: "embedded", requestKind: "turn", payload: human, messages }), undefined);
    const extra = { ...payload, input: [...(payload.input as Obj[]), { role: "user", content: [{ type: "input_text", text: "added" }] }] };
    assert.equal(run({ runtime: "embedded", requestKind: "turn", payload: extra, messages }), undefined);
  });
}

test("Chat Completions: generated context projected as developer or joined user text still lets earlier images be budgeted", () => {
  const turns = [...earlier, current];
  const messages = generatedHistory(turns);
  const c = chat(turns);
  for (const [operator, carrier] of [
    [{ role: "developer", content: "operator update" }, { role: "developer", content: "OpenClaw runtime context\ncwd: ~" }],
    [{ role: "user", content: "operator update" }, { role: "user", content: "OpenClaw runtime context\ncwd: ~" }],
  ] as Obj[][]) {
    const payload = { ...c, messages: withGenerated(c.messages, operator!, carrier!) };
    const next = run({ runtime: "embedded", requestKind: "turn", payload, messages })?.payload as Obj;
    const out = next.messages as Obj[];
    assert.ok(out.includes(operator!) && out.includes(carrier!));
    const humans = out.filter((m) => m.role === "user" && Array.isArray(m.content)).map((m) => m.content as Obj[]);
    assert.match(String(humans[0]?.[1]?.text), STUB);
    assert.deepEqual(humans[3]?.slice(1).map((p) => String((p.image_url as Obj).url).split(",")[1]), current.images);
  }
});

test("Anthropic Messages: an operator message projected as system still lets earlier images be budgeted", () => {
  const turns = [...earlier, current];
  const messages = generatedHistory(turns);
  const a = anthropic(turns);
  const operator = { role: "system", content: [{ type: "text", text: "operator update" }], clear_at: "next_user_message" };
  const carrier = { role: "user", content: "OpenClaw runtime context\ncwd: ~" };
  const next = run({ runtime: "embedded", requestKind: "turn", payload: { ...a, messages: withGenerated(a.messages, operator, carrier) }, messages })?.payload as Obj;
  const out = next.messages as Obj[];
  assert.ok(out.includes(operator) && out.includes(carrier));
  assert.match(String(userParts(next, "messages")[0]?.[1]?.text), STUB);
});

test("an image part that is not inline base64 leaves the request unchanged", () => {
  const turns = [...earlier, current];
  const messages = history(turns);
  const addToFirst = (list: readonly Obj[], part: Obj) => list.map((item, i) => (i === 0 ? { ...item, content: [...(item.content as Obj[]), part] } : item));
  const r = responses(turns);
  const c = chat(turns);
  const a = anthropic(turns);
  for (const payload of [
    { ...r, input: addToFirst(r.input, { type: "input_image", detail: "auto", image_url: "https://example.com/a.png" }) },
    { ...r, input: addToFirst(r.input, { type: "input_image", detail: "auto", file_id: "file-1" }) },
    { ...c, messages: addToFirst(c.messages.slice(1), { type: "image_url", image_url: { url: "https://example.com/a.png" } }) },
    { ...c, messages: addToFirst(c.messages.slice(1), { type: "image_url", image_url: { url: "data:image/png,abc" } }) },
    { ...a, messages: addToFirst(a.messages, { type: "image", source: { type: "url", url: "https://example.com/a.png" } }) },
    { ...a, messages: addToFirst(a.messages, { type: "image", source: { type: "file", file_id: "file-1" } }) },
  ]) {
    assert.equal(run({ runtime: "embedded", requestKind: "turn", payload, messages }), undefined);
  }
});

test("CLI returns nothing when the file scan runs out of budget, even with images to trim", () => {
  const turns: Turn[] = [{ text: "old", images: [0, 1, 2, 3, 4].map((n) => image(1, n)) }, current];
  const messages = history(turns);
  const images = turns.flatMap((t) => t.images).map((data) => ({ type: "image", data, mimeType: "image/png" }));
  const blocks = `<file name="a">x</file>`.repeat(50_001);
  const prompt = `User: old\n${blocks}\n\nUser: now`;
  assert.ok(run({ runtime: "cli", requestKind: "turn", payload: { prompt: "User: old\n\nUser: now", images }, messages }));
  assert.equal(run({ runtime: "cli", requestKind: "turn", payload: { prompt, images }, messages }), undefined);
});

test("payloads that mix provider part shapes are left unchanged", () => {
  const turns = [...earlier, current];
  const messages = history(turns);
  const anthropicImage = (data: string) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } });
  const chatImage = (data: string) => ({ type: "image_url", image_url: { url: `data:image/png;base64,${data}` } });
  const swapFirst = (list: readonly Obj[], content: (parts: Obj[]) => unknown[]) =>
    list.map((item, i) => (i === 0 ? { ...item, content: content(item.content as Obj[]) } : item));
  const r = responses(turns);
  const a = anthropic(turns);
  const mixed = [
    { ...r, input: swapFirst(r.input, (c) => [c[0], ...earlier[0]!.images.map(anthropicImage)]) },
    { ...a, messages: swapFirst(a.messages, (c) => [c[0], ...earlier[0]!.images.map(chatImage)]) },
    { ...a, messages: swapFirst(a.messages, (c) => [{ type: "input_text", text: "turn 1" }, ...c.slice(1)]) },
  ];
  assert.ok(run({ runtime: "embedded", requestKind: "turn", payload: r, messages }));
  for (const payload of mixed) assert.equal(run({ runtime: "embedded", requestKind: "turn", payload, messages }), undefined);
});

test("payloads with both messages and input, or non-base64 data URLs, are left unchanged", () => {
  const turns = [...earlier, current];
  const messages = history(turns);
  const a = anthropic(turns);
  assert.equal(run({ runtime: "embedded", requestKind: "turn", payload: { ...a, input: [] }, messages }), undefined);
  const r = responses(turns);
  const plain = r.input.map((item, i) =>
    i === 0 ? { ...item, content: (item.content as Obj[]).map((p) => (p.type === "input_image" ? { ...p, image_url: String(p.image_url).replace(";base64", "") } : p)) } : item);
  assert.equal(run({ runtime: "embedded", requestKind: "turn", payload: { ...r, input: plain }, messages }), undefined);
});

test("CLI leaves images of unknown types in place and keeps the prompt text exact", () => {
  const turns = [...earlier, current];
  const messages = history(turns);
  const images = [...earlier.flatMap((t) => t.images), ...current.images].map((data) => ({ type: "image", data, mimeType: "image/png" }));
  const odd = [{ ...images[0]!, type: "file" }, { ...images[1]!, mimeType: "application/octet-stream" }, ...images.slice(2)];
  const prompt = "User: turn 1\n\nUser: now  \n";
  const next = run({ runtime: "cli", requestKind: "turn", payload: { prompt, images: odd }, messages })?.payload as Obj;
  assert.equal((next.images as Obj[])[0], odd[0]);
  assert.equal((next.images as Obj[])[1], odd[1]);
  assert.deepEqual((next.images as Obj[]).slice(2).map((i) => i.data), [...earlier[2]!.images, ...current.images]);
  assert.ok(String(next.prompt).startsWith(`${prompt}\n\n${IMAGE_STUB("image/png")}`));
});

test("CLI keeps file blocks that a generated message quotes", () => {
  const doc = file("generated.txt", MAX_EARLIER_FILE_CHARS + 1);
  const messages = [
    { role: "user", content: [{ type: "text", text: `first\n${doc}` }] },
    { role: "assistant", content: [{ type: "text", text: "ok" }] },
    { role: "user", content: [{ type: "text", text: "now" }] },
    { role: "user", content: [{ type: "text", text: "summary " }, { type: "text", text: doc }], synthetic: true },
  ];
  assert.equal(run({ runtime: "cli", requestKind: "turn", payload: { prompt: `User: first\n${doc}\n\nUser: now` }, messages }), undefined);
});

test("CLI trims file XML split over two history text parts only when the prompt joins them", () => {
  const body = "x".repeat(MAX_EARLIER_FILE_CHARS);
  const head = `first\n<file name="split.txt" mime="text/plain">\n${body.slice(0, 10)}`;
  const tail = `${body.slice(10)}\n</file>`;
  const ok = { role: "assistant", content: [{ type: "text", text: "ok" }] };
  const now = { role: "user", content: [{ type: "text", text: "now" }] };
  const messages = [{ role: "user", content: [{ type: "text", text: head }, { type: "text", text: tail }] }, ok, now];
  const next = run({ runtime: "cli", requestKind: "turn", payload: { prompt: `User: ${head}\n${tail}\n\nUser: now` }, messages })?.payload as Obj;
  assert.equal(next.prompt, `User: first\n${FILE_STUB("split.txt")}\n\nUser: now`);
  assert.equal(run({ runtime: "cli", requestKind: "turn", payload: { prompt: `User: ${head} -- ${tail}\n\nUser: now` }, messages }), undefined);
  const quoting = [messages[0]!, { role: "assistant", content: [{ type: "text", text: head }, { type: "text", text: tail }] }, now];
  assert.equal(run({ runtime: "cli", requestKind: "turn", payload: { prompt: `User: ${head}\n${tail}\n\nUser: now` }, messages: quoting }), undefined);
});

test("many long images sharing a prefix stay well under a second", () => {
  const prefix = "A".repeat(20_000);
  const build = (count: number, data: (i: number) => string) => {
    const datas = Array.from({ length: count }, (_, i) => data(i));
    const turns: Turn[] = [{ text: "old", images: datas }, current];
    return { turns, datas, messages: history(turns) };
  };
  const cases = [
    build(5_000, (i) => prefix + String(i).padStart(6, "0")),
    build(1_500, (i) => prefix + String(i).padStart(6, "0")),
    build(1_500, (i) => prefix + String(i).padStart(6, "0") + "B".repeat(64)),
  ];
  for (const [n, { turns, datas, messages }] of cases.entries()) {
    const payload = anthropic(turns);
    const images = [...datas, ...current.images].map((data) => ({ type: "image", data, mimeType: "image/png" }));
    const t0 = performance.now();
    const next = run({ runtime: "embedded", requestKind: "turn", payload, messages })?.payload as Obj | undefined;
    const cliNext = run({ runtime: "cli", requestKind: "turn", payload: { prompt: "User: old\n\nUser: now", images }, messages })?.payload as Obj | undefined;
    const ms = performance.now() - t0;
    assert.ok(ms < 1000, `case ${n} took ${ms} ms`);
    if (n === 1) {
      assert.deepEqual(userParts(next!, "messages")[0]?.slice(-4).map((p) => (p.source as Obj).data), datas.slice(-4));
      assert.deepEqual((cliNext!.images as Obj[]).map((i) => i.data), [...datas.slice(-4), ...current.images]);
    }
  }
});
