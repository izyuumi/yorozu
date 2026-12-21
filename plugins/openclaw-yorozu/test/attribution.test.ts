import assert from "node:assert/strict";
import { test } from "node:test";
import "./genui-hooks.ts";
import { host } from "./genui-host.js";
import { convId, messageId } from "./hub-host.ts";
import type { Event } from "../src/envelope.ts";

const { GenerationHost } = await import("../src/generation-host.ts");
const { parseEvent } = await import("../src/envelope.ts");
const { getDevice, putDevice, removeDevice, updateDevice } = await import("../src/devices.ts");
const { historyPage, listConversations } = await import("../src/history.ts");
const { applyPatch, prefix } = await import("../src/sessions.ts");
const agent = "main";
const next = "33333333-3333-4333-8333-333333333333";
const decode = (kind: string, data: object) => parseEvent(Buffer.from(JSON.stringify({ kind, data })));

test("device patches trim, validate, and preserve the original sender across host restarts", async () => {
  await putDevice({ signingPub: "a", staticPub: "one", name: "Phone", pairedAt: 1 });
  await putDevice({ signingPub: "b", staticPub: "two", name: "Tablet", pairedAt: 2 });
  let h = await GenerationHost.open(agent);
  try {
    const first = { convId, messageId, text: "first" };
    const second = { convId, messageId: next, text: "second" };
    assert.deepEqual(await Promise.all([h.bind(first, "a"), h.bind(second, "b")]), [true, true]);
    assert.equal(await h.bind(first, "b"), true);
    host.sessions.set(prefix(agent) + convId, { sessionId: "thread" });
    host.transcripts.set("thread", [first, second, { messageId: undefined, text: "legacy" }].map((m, i) => ({
      type: "message", seq: i + 1,
      message: { role: "user", content: m.text, __openclaw: { transport: { messageId: m.messageId } } },
    })));
    await h.close();
    h = await GenerationHost.open(agent);
    const summary = () => h.journal.state(convId)!;
    assert.equal(summary().originDeviceId, "a");
    assert.equal(summary().originDeviceName, "Phone");
    const history = async () => (await historyPage({}, agent, { convId })).items.filter(i => i.kind === "user");
    const items = await history();
    assert.deepEqual(items.map(i => [i.senderDeviceId, i.senderDeviceName]), [["a", "Phone"], ["b", "Tablet"], [undefined, undefined]]);
    assert.ok(!("senderDeviceId" in items[2]!));
    for (const name of [" ", "x".repeat(65), 42]) assert.equal(decode("device_patch", { id: "a", name })?.kind, "invalid");
    const rename = decode("device_patch", { id: "a", name: "  Desk  " });
    assert.ok(rename?.kind === "device_patch");
    await updateDevice(rename.data);
    assert.equal((await getDevice("a"))?.name, "Desk");
    assert.equal((await history())[0]?.senderDeviceName, "Desk");
    await h.refresh(convId);
    assert.equal(summary().originDeviceName, "Desk");
    await removeDevice("a");
    assert.equal((await history())[0]?.senderDeviceName, "Phone");
    await h.refresh(convId);
    assert.equal(summary().originDeviceName, "Phone");
    for (const section of ["  Work  ", null, "Home", "  "]) {
      const patch = decode("conv_patch", { convId, section });
      assert.ok(patch?.kind === "conv_patch");
      const before = summary();
      assert.equal(await applyPatch(agent, patch.data), undefined);
      const expected = section?.trim() || undefined;
      const update = host.sent.at(-1) as Event;
      assert.ok(update.kind === "conv_update");
      assert.equal(update.data.section, expected);
      assert.equal(update.data.originDeviceId, "a");
      assert.equal(summary().metadataRev, before.metadataRev + 1);
      assert.equal(summary().transcriptRev, before.transcriptRev);
      assert.equal(h.journal.page(0).conversations[0]?.section, expected);
      assert.equal((await listConversations(agent)).conversations[0]?.section, expected);
    }
  } finally {
    await h.close();
  }
});

test("a follow-up in a pre-existing host thread has a sender but cannot claim its origin", async () => {
  const id = "44444444-4444-4444-8444-444444444444";
  host.sessions.set(prefix(agent) + id, { sessionId: "legacy" });
  const h = await GenerationHost.open(agent);
  try {
    await h.bind({ convId: id, messageId: id, text: "later" }, "b");
    assert.equal((await h.refresh(id))?.originDeviceId, undefined);
  } finally {
    await h.close();
  }
});
