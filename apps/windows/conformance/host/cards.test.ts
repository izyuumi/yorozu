import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakeHost, probe } from "./fake-host.ts";
const presentation = {
  title: "Trip costs", tone: "info" as const,
  blocks: [
    { type: "text" as const, text: "Totals per traveler.", alt: "Totals per traveler." },
    { type: "divider" as const, alt: "" },
    { type: "table" as const, caption: "Costs", headers: ["Traveler", "Paid"], rows: [["Traveler A", 120], ["Traveler B", 80]], rowHeaderColumnIndex: 0, alt: "Costs" },
    { type: "chart" as const, chartType: "bar" as const, title: "Paid", categories: ["Traveler A", "Traveler B"], series: [{ name: "Paid", values: [120, 80] }], alt: "Paid" },
    { type: "buttons", alt: "Yes / No" },
    { type: "select" },
    { type: "context" as const, text: "As of today.", alt: "As of today." },
  ],
};
test("cards: a client listing presentation gets reply and history cards; plain replies stay as before", async t => {
  const host = await fakeHost(); t.after(() => host.stop());
  const dir = await mkdtemp(join(tmpdir(), "yorozu-cards-")); t.after(() => rm(dir, { recursive: true, force: true }));
  const p = probe(dir); t.after(() => p.quit()); p.send({ cmd: "pair", link: await host.link() });
  await p.wait(e => e.ev === "list");
  const convId = randomUUID();
  const plain = randomUUID(), withCard = randomUUID(), cardOnly = randomUUID();
  host.broadcast([{ kind: "reply", data: { convId, messageId: plain, text: "plain", ts: 1 } }]);
  assert.equal((await p.wait(e => e.ev === "reply" && e.messageId === plain)).card, null);
  host.broadcast([{ kind: "reply", data: { convId, messageId: withCard, text: "Here are the costs.", ts: 2, presentation: presentation as any } }]);
  const reply = await p.wait(e => e.ev === "reply" && e.messageId === withCard);
  assert.deepEqual(reply.card, { blocks: ["text", "divider", "table", "chart", "unknown", "context"], cardOnly: false });
  host.broadcast([{ kind: "reply", data: { convId, messageId: cardOnly, text: "", ts: 3, presentation: presentation as any } }]);
  assert.equal((await p.wait(e => e.ev === "reply" && e.messageId === cardOnly)).card.cardOnly, true);
  const seeded = randomUUID();
  host.seed(seeded, [
    { kind: "user", id: randomUUID(), seq: 1, ts: 1, text: "Show me the costs" },
    { kind: "agent", id: randomUUID(), seq: 2, ts: 2, text: "Here are the costs.", presentation: presentation as any },
    { kind: "agent", id: randomUUID(), seq: 3, ts: 3, text: "No card" },
  ]);
  p.send({ cmd: "open", convId: seeded });
  await p.wait(e => e.ev === "history" && e.convId === seeded && e.items === 3 && e.cards === 1);
});
