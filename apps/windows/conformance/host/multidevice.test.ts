import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fakeHost, probe } from "./fake-host.ts";

type Client = ReturnType<typeof probe>;

async function devices(t: TestContext) {
  const host = await fakeHost(["reactions"]);
  const root = await mkdtemp(join(tmpdir(), "yorozu-multidevice-"));
  const clients: Client[] = [];
  t.after(async () => {
    try {
      await Promise.all(clients.map(client => client.quit()));
    } finally {
      await host.stop();
      await rm(root, { recursive: true, force: true });
    }
  });
  function launch(name: string) {
    const client = probe(join(root, name));
    clients.push(client);
    return client;
  }
  async function pair(name: string) {
    const client = launch(name);
    client.send({ cmd: "pair", link: await host.link() });
    await client.wait(e => e.ev === "list");
    return client;
  }
  const a = await pair("a");
  const b = await pair("b");
  return { a, b, host, launch };
}

type View = {
  unread: number;
  list: { convId: string; renamable?: boolean }[];
  open: { convId: string; items: { id: string; kind: string; text: string; reactions?: { user?: string } }[] } | null;
};

async function expectView(client: Client, description: string, matches: (view: View) => boolean) {
  const deadline = Date.now() + 8000;
  let view: View;
  do {
    const from = client.events.length;
    client.send({ cmd: "snapshot" });
    view = await client.wait(e => e.ev === "snapshot", from);
    if (matches(view)) return view;
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail(`${description}. Last snapshot: ${JSON.stringify(view)}`);
}

async function sendTurn(a: Client, b: Client, text: string) {
  a.send({ cmd: "new" });
  const { convId } = await a.wait(e => e.ev === "conv");
  await a.wait(e => e.ev === "history" && e.convId === convId && e.items === 0);
  a.send({ cmd: "send", convId, text });
  const { messageId } = await a.wait(e => e.ev === "mark" && e.mark === "queued");
  const echo = await b.wait(e => e.ev === "reply" && e.convId === convId);
  return { convId, messageId, replyId: echo.messageId };
}

test("B sees A’s message and A sees B’s reaction", async t => {
  const { a, b } = await devices(t);
  const text = "Meet at the west entrance";
  const { convId, messageId, replyId } = await sendTurn(a, b, text);
  await expectView(b, "B should list A’s conversation", s => s.list.some(c => c.convId === convId));
  b.send({ cmd: "open", convId });
  await expectView(b, "B should show A’s original message and the reply", s =>
    s.open?.convId === convId && s.open.items.some(i => i.kind === "user" && i.id === messageId && i.text === text)
      && s.open.items.some(i => i.kind === "agent" && i.id === replyId && i.text === "echo: " + text));
  b.send({ cmd: "react", convId, messageId: replyId, emoji: "👍" });
  await expectView(a, "A should show B’s reaction on the reply", s =>
    s.open?.convId === convId && s.open.items.some(i => i.id === replyId && i.reactions?.user === "👍"));
});

test("reading on A clears B’s unread badge while B stays outside the chat", async t => {
  const { a, b, host } = await devices(t);
  const { convId, replyId } = await sendTurn(a, b, "Read on A");
  await expectView(b, "B should have one unread reply", s => s.open === null && s.unread === 1);
  await expectView(a, "A should have the unread reply open", s =>
    s.unread === 1 && s.open?.convId === convId && s.open.items.some(i => i.id === replyId));
  const reply = host.store.get(convId)?.items.find(i => i.kind === "agent" && i.id === replyId);
  assert.ok(reply);
  const from = b.events.length;
  host.held.add("read_cursor");
  a.send({ cmd: "focus", focused: true });
  await host.parkedRequest();
  await host.release();
  assert.deepEqual(host.cursors.get(convId), { convId, messageId: replyId, ts: reply.ts, unread: false });
  await b.wait(e => e.ev === "read" && e.convId === convId && e.readUpTo === reply.ts, from);
  await expectView(b, "B should clear the badge while staying outside the chat", s =>
    s.open === null && s.unread === 0 && s.list.some(c => c.convId === convId));
  await expectView(a, "A should clear the badge", s => s.unread === 0);
});

async function prepareErase(t: TestContext) {
  const { a, b, host, launch } = await devices(t);
  const { convId, messageId } = await sendTurn(a, b, "Erase this conversation");
  const survivor = randomUUID();
  host.update({ convId: survivor, title: "Keep this conversation" });
  b.send({ cmd: "open", convId });
  await expectView(b, "B should show the conversation before erase", s =>
    s.list.some(c => c.convId === survivor) && s.list.some(c => c.convId === convId)
      && s.open?.convId === convId && s.open.items.some(i => i.id === messageId));

  async function verifyErased() {
    const erased = (s: View) => s.open === null && s.list.some(c => c.convId === survivor)
      && !s.list.some(c => c.convId === convId);
    await expectView(b, "B should close the chat and remove its list entry", erased);
    await b.quit();
    const relaunched = launch("b");
    await relaunched.wait(e => e.ev === "list" && e.convIds.includes(survivor));
    await expectView(relaunched, "B should still exclude the erased conversation after sync", erased);
  }
  return { a, host, convId, verifyErased };
}

test("B closes a host-erased chat and keeps it out of the list after relaunch", async t => {
  const { host, convId, verifyErased } = await prepareErase(t);
  host.update({ convId, deleted: true });
  await verifyErased();
});

test("A erases a chat and B keeps it out of the list after relaunch", async t => {
  const { a, host, convId, verifyErased } = await prepareErase(t);
  host.update({ convId, title: "Erase this conversation" });
  await expectView(a, "A should see the host-confirmed conversation", s =>
    s.list.some(c => c.convId === convId && c.renamable));
  host.held.add("conv_patch");
  a.send({ cmd: "erase", convId });
  await host.parkedRequest();
  await expectView(a, "A should keep the chat until the host applies the erase", s => s.open?.convId === convId);
  await host.release();
  assert.deepEqual(host.patches, [{ convId, deleted: true }]);
  assert.equal(host.store.has(convId), false);
  await expectView(a, "A should apply the host erase", s => s.open === null && !s.list.some(c => c.convId === convId));
  await verifyErased();
});
