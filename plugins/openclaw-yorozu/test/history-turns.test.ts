import assert from "node:assert/strict";
import { test } from "node:test";
import "./genui-hooks.ts";
import { host } from "./genui-host.js";

const { findUserMessage, turnStatus } = await import("../src/history.ts");

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const convId = uuid(900);
const sent = uuid(901);
const sessionId = "session-turns";
const user = (messageId: string) => ({ type: "message", message: { role: "user", content: "hi", __openclaw: { transport: { messageId } } } });
const reply = (timestamp: number) => ({ type: "message", message: { role: "assistant", content: "hello", timestamp } });

test("the transcript is loaded once per rev for message lookups and turn status", async () => {
  host.sessions.set(`agent:main:yorozu:direct:owner:thread:${convId}`, { sessionId });
  host.transcripts.set(sessionId, [user(sent)]);
  host.loads = [];
  try {
    assert.equal(await findUserMessage({} as never, "main", convId, sent), "found");
    assert.equal(await findUserMessage({} as never, "main", convId, uuid(902)), "missing");
    assert.equal(await turnStatus("main", convId, sent, 0), "open");
    assert.deepEqual(host.loads, [sessionId], "one load for the same rev");

    host.transcripts.set(sessionId, [user(sent), reply(1_000)]);
    assert.equal(await turnStatus("main", convId, sent, 1_000), "replied");
    assert.equal(await turnStatus("main", convId, sent, 1_001), "open", "a reply before the sweep does not count");
    assert.equal(await findUserMessage({} as never, "main", convId, sent), "found");
    assert.deepEqual(host.loads, [sessionId, sessionId], "a new rev loads once more");
  } finally {
    host.loads = undefined;
    host.transcripts.delete(sessionId);
  }
});
