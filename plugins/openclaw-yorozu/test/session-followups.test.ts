import assert from "node:assert/strict";
import test from "node:test";
import "./genui-hooks.ts";
import { host } from "./genui-host.js";

const { listConversations } = await import("../src/history.ts");
const { watchSessions } = await import("../src/sessions.ts");
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const key = (agent: string, n: number) => `agent:${agent}:yorozu:direct:owner:thread:${uuid(n)}`;
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test("conversation history bounds concurrent SDK reads and preserves the list's original order on ties", async (t) => {
  const agent = "list-fixture";
  for (let i = 0; i < 19; i++) {
    host.sessions.set(key(agent, i + 1), { sessionId: "session-" + i, label: "Title " + i, updatedAt: i % 2 ? 500 : 1000,
      ...(i === 3 && { archivedAt: 0 }), ...(i === 4 && { pinnedAt: 23 }) });
  }
  host.sessions.set(key("different-agent", 55), { sessionId: "foreign", updatedAt: 2000 });
  let active = 0;
  let peak = 0;
  const queued: (() => void)[] = [];
  host.beforeRevision = async () => {
    peak = Math.max(peak, ++active);
    await new Promise<void>(resolve => queued.push(resolve));
    active--;
  };
  t.after(() => { delete host.beforeRevision; });
  const result = listConversations(agent);
  let initial = 0;
  for (let wave = 0; wave < 20; wave++) {
    await flush();
    if (!wave) initial = queued.length;
    for (const release of queued.splice(0).reverse()) release();
  }
  const { conversations } = await result;
  assert.equal(peak, 8);
  assert.equal(initial, 8);
  assert.equal(conversations.length, 19);
  assert.deepEqual(conversations.map(row => row.convId), [
    ...Array.from({ length: 10 }, (_, n) => uuid(n * 2 + 1)),
    ...Array.from({ length: 9 }, (_, n) => uuid(n * 2 + 2)),
  ]);
  assert.equal(conversations.find(row => row.convId === uuid(4))?.archived, true);
  assert.equal(conversations.find(row => row.convId === uuid(5))?.pinnedAt, 23);
});

test("session watches preserve per-conversation update order without blocking other conversations", async t => {
  const agent = "watch-fixture";
  const stop = new AbortController();
  t.after(() => { stop.abort(); delete host.beforeSessionRead; });
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  let reads = 0;
  host.beforeSessionRead = async (sessionKey: string) => {
    if (sessionKey === key(agent, 1) && ++reads === 1) await slow;
  };
  host.sessions.set(key(agent, 1), { sessionId: "one", label: "Old" });
  host.sessions.set(key(agent, 2), { sessionId: "two", label: "Independent" });
  host.sent.length = 0;
  watchSessions(agent, stop.signal);
  const change = (n: number) => host.sessionChange({ agentId: agent, sessionKey: key(agent, n) });
  change(1);
  await flush();
  host.sessions.set(key(agent, 1), { sessionId: "one", label: "New" });
  change(1);
  change(2);
  await flush();
  const titles = () => host.sent.map((event: { data: { title?: string } }) => event.data.title);
  const beforeRelease = titles();
  release();
  await flush();
  assert.deepEqual(beforeRelease, ["Independent"]);
  assert.deepEqual(titles(), ["Independent", "Old", "New"]);
});
