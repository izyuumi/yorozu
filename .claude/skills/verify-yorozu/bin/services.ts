import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { Server } from "node:net";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

import { attachmentMissing, reactionBothWays, readTrace, replay, replyWithAttachment } from "./replay.ts";
import type { HubOptions } from "../../../../plugins/openclaw-yorozu/src/hub.ts";
import type { Message, PeerInfo, Reply } from "../../../../plugins/openclaw-yorozu/src/envelope.ts";

export const loopback = "127.0.0.1";
export const model = "yorozu-fixed/reply";
export const fixedReply = "Yorozu verification reply.";
export const defaultTrace = "final-reply-typing-stop-dropped";

const traces = join(import.meta.dirname, "../../../../testdata/chat-turn");
const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

type TraceStep = {
  op: string; ms?: number; note?: string; state?: { typing?: boolean };
  message?: { convId: string; messageId: string; text: string };
  event?: { kind: string; data: { convId: string; messageId?: string; text?: string; ts?: number } };
};

export function turnPlan(id: string) {
  if (!/^[a-z0-9-]+$/.test(id)) throw new Error("Unknown trace " + id);
  const trace = JSON.parse(readFileSync(join(traces, id + ".json"), "utf8")) as {
    version: number; start: { convId: string }; steps: TraceStep[]; end: { state: { typing: boolean } };
  };
  const [send, ...rest] = trace.steps;
  const last = rest.findLastIndex((step) => step.op === "wire" && step.event?.kind === "reply");
  const after = rest.slice(last + 1);
  const expects = (steps: TraceStep[], typing: boolean) =>
    steps.some((step) => step.op === "expect" && step.state?.typing === typing);
  const playable = trace.version === 1 && send?.op === "send" && last >= 0
    && rest.every((step) => ["wire", "advance", "expect"].includes(step.op))
    && rest.every((step) => step.op !== "wire" || (!step.note?.startsWith("injected decoded event")
      && ["delivered", "run_started", "typing", "tool", "reply", "error"].includes(step.event!.kind)))
    && expects(rest.slice(0, last), true) && expects(after, false) && !expects(after, true)
    && trace.end.state.typing === false;
  if (!playable) throw new Error("Trace " + id + " has steps the fake-host drive cannot play in real time");
  return {
    convId: trace.start.convId, message: send.message!, steps: rest, text: send.message!.text,
    reply: rest[last].event!.data.text!,
    holdSeconds: after.reduce((sum, step) => sum + (step.op === "advance" ? step.ms! : 0), 0) / 1000,
  };
}

if (import.meta.main) {
  const [, , service, receipt, arg] = process.argv;
  const endpoint = service === "host" ? await host()
    : { port: service === "relay" ? await relay(Number(arg)) : await replyServer() };
  writeFileSync(receipt + ".tmp", JSON.stringify({ pid: process.pid, ...endpoint }));
  renameSync(receipt + ".tmp", receipt);
}

async function relay(port: number): Promise<number> {
  const server = await startRelayServer(port);
  process.once("SIGTERM", () => void server.close());
  return server.port;
}

async function startRelayServer(port: number) {
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith("./") && specifier.endsWith(".js") && context.parentURL?.includes("/apps/relay/src/")) {
        return next(specifier.replace(/\.js$/, ".ts"), context);
      }
      return next(specifier, context);
    },
  });
  const { startRelay } = await import("../../../../apps/relay/src/index.ts");
  return onLoopback(port, () => startRelay(port));
}

function onLoopback<T>(port: number, start: () => Promise<T>): Promise<T> {
  const listen = Server.prototype.listen;
  Server.prototype.listen = function (this: Server, ...args: unknown[]) {
    const first = args[0];
    const requested = typeof first === "number" ? first
      : typeof first === "object" && first !== null && "port" in first ? Number((first as { port: unknown }).port)
      : undefined;
    if (requested !== port) {
      throw new Error("Unexpected relay listen options");
    }
    this.once("error", (error) => { throw error; });
    const callback = args.find((arg) => typeof arg === "function");
    return callback
      ? Reflect.apply(listen, this, [port, loopback, callback])
      : Reflect.apply(listen, this, [port, loopback]);
  };
  try {
    return start();
  } finally {
    Server.prototype.listen = listen;
  }
}

async function host(): Promise<{ port: number; control: number }> {
  const { fakeHost } = await import("../../../../apps/windows/conformance/host/fake-host.ts");
  const { fingerprint } = await import("../../../../plugins/openclaw-yorozu/src/wire.ts");
  const say = (entry: object) => console.log(JSON.stringify({ at: new Date().toISOString(), ...entry }));
  const peer: Partial<PeerInfo> = {};
  const fake = await onLoopback(0, () => fakeHost({ peer }));
  const options = (fake.hub as unknown as { opts?: HubOptions }).opts;
  if (typeof options?.onMessage !== "function") throw new Error("The conformance fake host no longer exposes its Hub options");
  const line = (text: string) => say({ ev: "hub", line: text });
  options.log = { info: line, warn: line };
  let active: ReturnType<typeof replay> | undefined;
  let completedReports: ReturnType<typeof replay> | undefined;
  let completedUpload: ReturnType<typeof replay> | undefined;
  const dispatch = options.dispatch;
  const archived = new Set<string>();
  options.dispatch = async request => {
    if (active?.query(request)) return true;
    const event = request.event;
    if (event.kind === "conv_patch" && active?.patch(event.data)) {
      say({ ev: "conv_patch", trace: active.id, patch: event.data });
      return true;
    }
    if (event.kind === "reaction" && active?.react(event.data)) {
      say({ ev: "reaction-command", trace: active.id, command: event.data });
      return true;
    }
    if (event.kind === "conv_patch" && event.data.archived === true) {
      const { convId } = event.data;
      const row = fake.store.get(convId);
      if (!row) throw new Error("Archive for missing conversation");
      archived.add(convId);
      say({ ev: "archive", convId });
      fake.broadcast([{ kind: "conv_update", data: { convId, title: row.title, archived: true } }]);
      return true;
    }
    if (event.kind === "conv_list" && archived.size) {
      return dispatch({ ...request, reply: events => request.reply(events.map(answer => {
        if (answer.kind !== "conv_list" || !answer.data.conversations) return answer;
        const conversations = answer.data.conversations.map(row => {
          if (!archived.has(row.convId)) return row;
          say({ ev: "archived-list", convId: row.convId, title: row.title });
          return { ...row, archived: true as const };
        });
        return { ...answer, data: { ...answer.data, conversations } };
      })) });
    }
    const historyReplay = active ?? (completedReports?.id === replyWithAttachment ? completedReports : undefined);
    return dispatch(historyReplay?.history(request) ?? request);
  };
  let resend = false;
  let pending: { message: Message; reply: Reply } | undefined;
  const installReceipts = () => {
    const send = fake.hub.broadcast.bind(fake.hub);
    fake.hub.broadcast = (events, generationOnly) => {
      const ack = events.find(event => event.kind === "delivered");
      if (ack?.kind === "delivered") {
        say({ ev: "receipt", ...ack.data });
        if (active) {
          active.receipts.add(ack.data.messageId);
          return 0;
        }
        if (resend) {
          if (!pending) return 0;
          const { message, reply } = pending;
          if (message.messageId !== ack.data.messageId) throw new Error("Resend changed message ID");
          const count = send(events);
          fake.seed(message.convId, [
            { kind: "user", id: message.messageId, seq: 1, ts: reply.ts - 1, text: message.text },
            { kind: "agent", id: reply.messageId, seq: 2, ts: reply.ts, text: reply.text },
          ]);
          say({ ev: "resend-reply", sessions: send([{ kind: "reply", data: reply }]) });
          resend = false;
          return count;
        }
      }
      return send(events, generationOnly);
    };
    return send;
  };
  let original: typeof fake.broadcast | undefined;
  let armed = defaultTrace;
  options.onMessage = message => void (async () => {
    if (active || resend) {
      say({ ev: "message", ...message });
      if (active) active.messages.push(message);
      else {
        pending = { message, reply: { convId: message.convId, messageId: randomUUID(), text: fixedReply, ts: Date.now() } };
        await fake.close();
      }
      return;
    }
    const trace = armed;
    const plan = turnPlan(trace);
    const ids = new Map([[plan.convId, message.convId], [plan.message.messageId, message.messageId]]);
    const steps = JSON.parse(JSON.stringify(plan.steps)
      .replace(uuid, (id) => ids.get(id) ?? ids.set(id, randomUUID()).get(id)!)) as TraceStep[];
    const row = fake.store.get(message.convId) ?? { updatedAt: Date.now(), items: [] };
    const record = (kind: "user" | "agent", id: string, text: string) => {
      row.updatedAt = Date.now();
      row.items.push({ kind, id, seq: (row.items.at(-1)?.seq ?? 0) + 1, ts: row.updatedAt, text });
      fake.store.set(message.convId, row);
    };
    record("user", message.messageId, message.text);
    say({ ev: "message", trace, convId: message.convId, messageId: message.messageId, text: message.text });
    for (const step of steps) {
      if (step.op === "advance") await setTimeout(step.ms);
      if (step.op !== "wire" || step.event!.kind === "delivered") continue;
      const { kind, data } = step.event!;
      if (kind === "reply") {
        data.ts = Date.now();
        record("agent", data.messageId!, data.text!);
      }
      say({ ev: "wire", kind, sessions: fake.broadcast([step.event as never]), ...data });
    }
    say({ ev: "turn-done", trace, messageId: message.messageId });
  })().catch((error) => say({ ev: "turn-failed", error: String(error) }));

  const control = createServer(async (request, response) => {
    try {
      const body = Buffer.concat(await Array.fromAsync(request)).toString();
      let answer: object;
      if (request.method === "POST" && request.url === "/pair") {
        const info = fake.hostInfo();
        answer = { link: await fake.link(), fingerprint: fingerprint(Buffer.from(info.hostKey, "base64url")) };
        say({ ev: "pair-link" });
      } else if (request.method === "POST" && request.url === "/replay") {
        if (active) throw new Error("Unfinished replay " + active.id + "; start a fresh fake-host run to retry");
        const { trace, dropReply, dropRenameConfirmation, dropAgentReaction, dropReplyAttachment } = JSON.parse(body);
        if (dropReplyAttachment === true && (completedReports || fake.store.size)) {
          throw new Error("--drop-reply-attachment requires a fresh paired fake-host run");
        }
        original ??= installReceipts();
        const next = replay(fake, readTrace(trace), original, dropReply === true, peer, archived, dropRenameConfirmation === true,
          dropAgentReaction === true, dropReplyAttachment === true);
        const restoredUpload = completedUpload?.restoreUploadTitle();
        if (restoredUpload) say({ ev: "upload-title-restored", ...restoredUpload });
        completedUpload = undefined;
        const retiredTitle = completedReports?.retire();
        if (completedReports) say({ ev: completedReports.id === reactionBothWays ? "reaction-retired" : "attachment-retired",
          convId: completedReports.convId, title: retiredTitle });
        completedReports = undefined;
        active = next;
        answer = { title: active.title, retiredTitle, restoredUpload };
      } else if (request.method === "POST" && request.url === "/open" && active) {
        await active.open();
        answer = {};
      } else if (request.method === "POST" && request.url === "/step" && active) {
        const { index } = JSON.parse(body);
        try {
          const outcome = await active.step(index);
          say({ ev: "step", index, trace: active.id, convId: active.convId, ...outcome });
        } catch (error) {
          say({ ev: "step-failed", index, trace: active.id, convId: active.convId, error: String(error) });
          throw error;
        }
        answer = {};
      } else if (request.method === "POST" && request.url === "/finish" && active) {
        try {
          const outcome = active.finish();
          if (outcome) say({ ev: "trace-done", trace: active.id, convId: active.convId, ...outcome });
          if (active.id === reactionBothWays || active.id === replyWithAttachment) completedReports = active;
          if (active.id === attachmentMissing) completedUpload = active;
          answer = outcome ?? {};
        } catch (error) {
          say({ ev: "finish-failed", trace: active.id, convId: active.convId, error: String(error) });
          throw error;
        }
        active = undefined;
      } else if (request.method === "POST" && request.url === "/resend") {
        original ??= installReceipts();
        pending = undefined;
        resend = true;
        answer = {};
      } else if (request.method === "POST" && request.url === "/relay-down") {
        await fake.relay.close();
        say({ ev: "relay-down", port: fake.relay.port });
        answer = {};
      } else if (request.method === "POST" && request.url === "/relay-up") {
        const restarted = await startRelayServer(fake.relay.port);
        fake.relay.close = restarted.close;
        say({ ev: "relay-up", port: restarted.port });
        await fake.reconnect();
        answer = {};
      } else if (request.method === "POST" && request.url === "/disconnect") {
        await fake.close();
        answer = {};
      } else if (request.method === "POST" && request.url === "/connect") {
        await fake.reconnect();
        answer = {};
      } else if (request.method === "POST" && request.url === "/conversation") {
        const { text } = JSON.parse(body);
        const [convId, row] = [...fake.store].find(([, row]) => row.items.some(item => item.kind === "user" && item.text === text)) ?? [];
        answer = { convId, title: row?.title, archived: archived.has(convId ?? "") };
      } else if (request.method === "POST" && request.url === "/turn") {
        const { trace } = JSON.parse(body);
        turnPlan(trace);
        armed = trace;
        answer = { trace };
        say({ ev: "armed", trace });
      } else {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(answer));
    } catch (error) {
      response.writeHead(400).end(String(error));
    }
  });
  await new Promise<void>((resolve, reject) => {
    control.once("error", reject).listen(0, loopback, resolve);
  });
  const address = control.address();
  if (!address || typeof address === "string") throw new Error("Fake host control has no TCP port");
  process.once("SIGTERM", () => {
    control.close();
    control.closeAllConnections();
    void fake.stop().finally(() => process.exit(0));
  });
  say({ ev: "listening", relay: fake.relay.port, control: address.port });
  return { port: fake.relay.port, control: address.port };
}

async function replyServer(): Promise<number> {
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }

    try {
      const body = await Array.fromAsync(request);
      const { stream } = JSON.parse(Buffer.concat(body).toString());
      const id = "chatcmpl-" + randomUUID();
      const common = { id, created: Math.floor(Date.now() / 1000), model: "reply" };
      const usage = { prompt_tokens: 1, completion_tokens: 5, total_tokens: 6 };
      if (!stream) {
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          ...common, object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: fixedReply }, finish_reason: "stop" }],
          usage,
        }));
        return;
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta: object, finish_reason: string | null) => {
        response.write("data: " + JSON.stringify({
          ...common, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }],
          ...(finish_reason && { usage }),
        }) + "\n\n");
      };
      chunk({ role: "assistant", content: "" }, null);
      await setTimeout(4_000);
      chunk({ content: fixedReply }, null);
      chunk({}, "stop");
      response.end("data: [DONE]\n\n");
    } catch {
      response.writeHead(400).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject).listen(0, loopback, resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Reply server has no TCP port");
  process.once("SIGTERM", () => {
    server.close();
    server.closeAllConnections();
  });
  return address.port;
}
