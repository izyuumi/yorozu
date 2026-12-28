import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { Event, Message } from "../src/envelope.ts";
import type { HubOptions } from "../src/hub.ts";
import "./genui-hooks.ts";
import { host } from "./genui-host.js";
import { host as makeHub, newDevice } from "./hub-host.ts";
import { deferred } from "./conversation-owner-fixture.ts";

const outbound = new URL("./genui-host.js", import.meta.url).href;
const typingSdk = `
  import { createTypingCallbacks as callbacks } from ${JSON.stringify(outbound)};
  export function createTypingCallbacks(options) {
    const sdk = callbacks(options);
    let timer;
    return {
      onReplyStart() {
        timer = setInterval(sdk.onReplyStart, options.keepaliveIntervalMs);
        return sdk.onReplyStart();
      },
      onCleanup() { clearInterval(timer); return sdk.onCleanup(); }
    };
  }
`;
const hook = registerHooks({ resolve(specifier, context, next) {
  if (specifier === "./activity.js" && context.parentURL?.endsWith("/history.ts")) {
    return { url: new URL("../src/activity.ts", import.meta.url).href, shortCircuit: true };
  }
  if (specifier === "openclaw/plugin-sdk/channel-outbound" && context.parentURL?.endsWith("/conversation.ts")) {
    return { url: "data:text/javascript," + encodeURIComponent(typingSdk), shortCircuit: true };
  }
  return next(specifier, context);
} });
const { handleMessage } = await import("../src/conversation.ts");
hook.deregister();
const { answerRequest } = await import("../src/history.ts");

type Step = { op: "wire"; event: Event; note?: string } | { op: "send"; message: Message }
  | { op: "advance"; ms: number } | { op: "expect" | "background" | "foreground" };
function trace(id: string) {
  const url = new URL(`../../../testdata/chat-turn/${id}.json`, import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")) as {
    start: { clockMs: number; convId: string; peerInfo: Extract<Event, { kind: "peer_info" }> };
    steps: Step[];
    end: { state: { transcript: { kind: string; id: string; text: string }[] } };
  };
}

type Dispatch = {
  dispatcherOptions: { typingCallbacks: { onReplyStart(): Promise<void>; onCleanup(): Promise<void> } };
  replyOptions: {
    onToolStart(info: { toolCallId: string; name: string; phase: "start" }): void;
    onItemEvent(info: { toolCallId: string; name: string; phase: "end"; status: "completed" }): void;
    onAgentRunTerminalOutcome(outcome: "completed"): void;
  };
};
type Delivery = (payload: { text: string }, info: { kind: "block" | "final" }) => Promise<void>;

for (const id of ["plain-turn-host-stop", "tool-turn-done-reply-stop", "interim-reply-more-tools-final-reply",
  "follow-up-while-turn-runs", "error-ends-turn"]) {
  test(id, async (t) => {
    const { start, steps, end } = trace(id);
    t.mock.timers.enable({ apis: ["Date", "setInterval"], now: start.clockMs });
    const { convId } = start;
    const ctx = { cfg: {}, accountId: "default", agent: "main", mediaMaxBytes: 1 };
    const transcript: unknown[] = [];
    host.sessions.set(`agent:main:yorozu:direct:owner:thread:${convId}`, { sessionId: id });
    host.transcripts.set(id, transcript);
    host.queued = true;
    t.after(() => {
      host.run = undefined;
      host.queued = false;
      host.sessions.clear();
      host.transcripts.clear();
    });

    let dispatchDone: Promise<void> | undefined;
    const routes: Pick<HubOptions, "onMessage" | "dispatch"> = {
      onMessage(message, reply) { dispatchDone = handleMessage(ctx as never, message, 0, reply); },
      async dispatch({ event, reply }) {
        const answer = await answerRequest(ctx.cfg, ctx.agent, event);
        if (!answer) return false;
        reply([answer]);
        return true;
      },
    };
    const h = makeHub(routes);
    t.mock.property(host, "broadcast", (events: Event[], generationOnly?: boolean, interim?: boolean) => h.hub.broadcast(events, generationOnly, interim));
    const peer = await h.connect();
    await peer.send(start.peerInfo);
    const observed: { at: number; event: unknown }[] = [];
    function record() {
      for (const event of peer.wire()) observed.push({ at: Date.now(), event });
    }
    function advance(ms: number) {
      for (let i = 0; i < ms; ++i) {
        t.mock.timers.tick(1);
        if (peer.sent.length) record();
      }
    }
    function append(message: object, eventId?: string) {
      transcript.push({ type: "message", id: eventId ?? `event-${transcript.length + 1}`, seq: transcript.length + 1, message: { timestamp: Date.now(), ...message } });
    }

    const sends = steps.flatMap(step => step.op === "send" ? [step.message] : []);
    const replies = end.state.transcript.filter(row => row.kind === "agent");
    async function submit(queued = false) {
      const message = sends.shift()!;
      const sentAt = Date.now();
      const entered = deferred<{ start: () => void; turn: Dispatch; deliver: Delivery }>();
      const exit = deferred<void>();
      let failure: string | undefined;
      host.run = async (deliver: Delivery, start: () => void, _ctx: unknown, turn: Dispatch) => {
        entered.resolve({ start, turn, deliver });
        if (queued) return { deferredToActiveRun: "followup" };
        await exit.promise;
        if (failure) throw failure;
      };
      dispatchDone = undefined;
      advance(50);
      await peer.send({ kind: "message", data: message });
      record();
      const done = dispatchDone as Promise<void> | undefined;
      assert.ok(done, "Hub must dispatch the message");
      const run = await Promise.race([entered.promise, done.then(() => assert.fail("turn never reached dispatch"))]);
      if (queued) await done;
      return {
        async start() {
          append({ role: "user", content: message.text, timestamp: sentAt, __openclaw: { transport: { messageId: message.messageId } } });
          run.start();
          await run.turn.dispatcherOptions.typingCallbacks.onReplyStart();
          record();
        },
        tool(call: string, name: string, finished = false) {
          if (finished) {
            append({ role: "toolResult", toolCallId: call });
            run.turn.replyOptions.onItemEvent({ toolCallId: call, name, phase: "end", status: "completed" });
          } else {
            append({ role: "assistant", content: [{ type: "toolCall", id: call, name }] });
            run.turn.replyOptions.onToolStart({ toolCallId: call, name, phase: "start" });
          }
          record();
        },
        async reply(kind: "block" | "final") {
          const row = replies.shift()!;
          append({ role: "assistant", content: row.text }, row.id);
          await run.deliver({ text: row.text }, { kind });
          record();
        },
        async finish(error?: string) {
          failure = error;
          exit.resolve();
          if (queued) run.turn.replyOptions.onAgentRunTerminalOutcome("completed");
          await done;
          await run.turn.dispatcherOptions.typingCallbacks.onCleanup();
          record();
        },
      };
    }

    const first = await submit();
    advance(200);
    await first.start();
    let checkRecovery: (() => Promise<void>) | undefined;
    switch (id) {
      case "plain-turn-host-stop":
        advance(3000);
        break;
      case "tool-turn-done-reply-stop":
        advance(1000);
        first.tool("call-1", "search");
        advance(4000);
        first.tool("call-1", "search", true);
        advance(4000);
        break;
      case "interim-reply-more-tools-final-reply": {
        const device = newDevice();
        const other = await h.connect(device);
        await other.send(start.peerInfo);
        const typing = (active: boolean): Event => ({ kind: "typing", data: { convId, active } });
        assert.deepEqual(other.drain(), [typing(true)], "a device joining mid-turn does not wait for the next keepalive");
        await other.send({ kind: "history", data: { convId } });
        const [initial, ...following] = other.drain();
        assert.deepEqual(following, [typing(true)], "a page that ends in an agent row does not hide a running turn");
        assert.ok(initial?.kind === "history" && "items" in initial.data);
        assert.deepEqual(initial.data.items.map(row => row.id), [end.state.transcript[0]!.id]);
        const after = initial.data.items[0]!.seq;
        const agents = end.state.transcript.filter(row => row.kind === "agent");
        advance(1000);
        first.tool("call-1", "search");
        advance(2000);
        first.tool("call-1", "search", true);
        advance(1000);
        await first.reply("block");
        const live = other.drain().filter(event => event.kind === "reply");
        assert.deepEqual(live.map(event => event.data.messageId), [agents[0]!.id]);
        advance(1000);
        first.tool("call-2", "read");
        advance(5000);
        first.tool("call-2", "read", true);
        assert.ok(other.drain().some(event => event.kind === "typing" && event.data.active && event.data.convId === convId));
        h.hub.detach(other.link);
        advance(1000);
        checkRecovery = async () => {
          assert.deepEqual(other.drain(), []);
          const back = await h.connect(device);
          await back.send(start.peerInfo);
          assert.deepEqual(back.drain(), [typing(false)], "a device that missed the stop gets it on return");
          await back.send({ kind: "history", data: { convId, after } });
          const [page, ...extra] = back.drain();
          assert.deepEqual(extra, []);
          assert.ok(page?.kind === "history" && "items" in page.data);
          assert.equal(page.data.after, after);
          assert.equal(page.data.more, false);
          const recovered = page.data.items.flatMap(row => row.kind === "agent" ? [{ id: row.id, text: row.text }] : []);
          assert.deepEqual(recovered, agents.map(({ id, text }) => ({ id, text })));
        };
        break;
      }
      case "follow-up-while-turn-runs": {
        advance(2000);
        const second = await submit(true);
        advance(3000);
        await first.reply("final");
        await first.finish();
        advance(500);
        await second.start();
        advance(3000);
        await second.reply("final");
        await second.finish();
        break;
      }
      case "error-ends-turn":
        advance(1000);
        first.tool("call-1", "search");
        advance(2000);
        await first.finish("the model did not answer");
        break;
    }
    if (id !== "follow-up-while-turn-runs" && id !== "error-ends-turn") {
      await first.reply("final");
      await first.finish();
    }
    advance(10_000);
    let at = start.clockMs;
    const expected = steps.flatMap(step => {
      if (step.op === "advance") at += step.ms;
      if (step.op !== "wire") return [];
      if (id === "error-ends-turn" && step.event.kind === "tool" &&
          (step.note === "injected decoded event: late duplicate" ||
           step.note === "injected decoded event: late and never seen before")) return [];
      return [{ at, event: step.event }];
    });
    assert.deepEqual(observed, expected);
    await checkRecovery?.();

    const reference = id === "plain-turn-host-stop" ? "background-foreground-answer-meanwhile"
      : id === "tool-turn-done-reply-stop" ? "final-reply-via-history-catch-up" : undefined;
    if (reference) {
      await peer.send({ kind: "history", data: { convId } });
      const actual = peer.drain();
      const pages = trace(reference).steps.flatMap(step => step.op === "wire" && step.event.kind === "history" ? [step.event] : []);
      assert.equal(pages.length, 1);
      assert.equal(actual.length, 1);
      const numbering = (event?: Event) => {
        assert.ok(event?.kind === "history" && "items" in event.data);
        return { rev: event.data.rev, items: event.data.items.map(({ kind, id, seq }) => ({ kind, id, seq })) };
      };
      assert.deepEqual(numbering(actual[0]), numbering(pages[0]));
    }
  });
}
