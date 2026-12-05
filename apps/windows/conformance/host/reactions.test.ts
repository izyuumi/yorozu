import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakeHost, probe } from "./fake-host.ts";

async function open(capabilities: string[], t: { after(fn: () => unknown): void }) {
  const host = await fakeHost(capabilities); t.after(() => host.stop());
  const convId = randomUUID(), agentId = randomUUID();
  host.seed(convId, [{ kind: "agent", id: agentId, seq: 1, ts: 1, text: "hello", reactions: { agent: "🎉" } }]);
  const dir = await mkdtemp(join(tmpdir(), "yorozu-react-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const p = probe(dir); t.after(() => p.quit()); p.send({ cmd: "pair", link: await host.link() });
  await p.wait(e => e.ev === "list" && e.convIds.includes(convId));
  p.send({ cmd: "open", convId }); await p.wait(e => e.ev === "history" && e.convId === convId && e.items === 1);
  return { host, p, convId, agentId };
}

test("reactions: pick, replace, take back, agent reaction, all through the host", async t => {
  const { host, p, convId, agentId } = await open(["reactions"], t);
  let from = p.events.length;
  p.send({ cmd: "react", convId, messageId: agentId, emoji: "👍" });
  const picked = await p.wait(e => e.ev === "reaction" && e.reactions.user === "👍", from);
  assert.deepEqual(picked.reactions, { user: "👍", agent: "🎉" });
  await p.wait(e => e.ev === "reaction" && e !== picked && e.reactions.user === "👍", from);
  from = p.events.length;
  p.send({ cmd: "react", convId, messageId: agentId, emoji: "👍" });
  const back = await p.wait(e => e.ev === "reaction" && e.reactions.user === undefined, from);
  assert.deepEqual(back.reactions, { agent: "🎉" });
  from = p.events.length;
  host.broadcast([{ kind: "reaction", data: { convId, messageId: agentId, emoji: "🎉", remove: true, by: "agent" } }]);
  assert.deepEqual((await p.wait(e => e.ev === "reaction", from)).reactions, {});
  from = p.events.length;
  host.broadcast([{ kind: "reaction", data: { convId, messageId: agentId, emoji: "😮", by: "agent" } }]);
  assert.deepEqual((await p.wait(e => e.ev === "reaction", from)).reactions, { agent: "😮" });
});

test("reactions: a host without the capability never gets one", async t => {
  const { host, p, convId, agentId } = await open([], t);
  const from = p.events.length;
  p.send({ cmd: "react", convId, messageId: agentId, emoji: "👍" });
  p.send({ cmd: "send", convId, text: "after" });
  await p.wait(e => e.ev === "reply" && e.convId === convId, from);
  assert.equal(p.events.slice(from).filter(e => e.ev === "reaction").length, 0);
  assert.deepEqual(host.messages.map(m => m.text), ["after"]);
});
