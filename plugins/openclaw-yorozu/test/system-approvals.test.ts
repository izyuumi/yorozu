import assert from "node:assert/strict";
import { test } from "node:test";
import "./genui-hooks.ts";
import type { ApprovalCard } from "../src/system-approvals.ts";
const { SystemApprovalCards } = await import("../src/system-approvals.ts");

const convId = "11111111-2222-3333-4444-555555555555";
const other = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const input = { approvalId: "host-only-reference", convId, summary: "Change default model to a test model", expiresAtMs: 120 };

test("only the matching pending card can decide, and approval is not application", async () => {
  const sent: ApprovalCard[] = [];
  const cards = new SystemApprovalCards(card => sent.push(card), () => 100);
  const card = cards.offer(input)!;
  assert.ok(!JSON.stringify(card).includes(input.approvalId));
  let finish!: (status: "applying") => void;
  let decisions = 0;
  const resolve = async (id: string, decision: string) => {
    decisions++;
    assert.equal(id, input.approvalId);
    assert.equal(decision, "allow-once");
    return new Promise<"applying">(r => { finish = r; });
  };
  assert.equal(await cards.decide(other, card.cardId, "allow-once", resolve), undefined);
  const first = cards.decide(convId, card.cardId, "allow-once", resolve);
  await cards.decide(convId, card.cardId, "deny", resolve);
  assert.equal(decisions, 1);
  finish("applying");
  assert.equal((await first)?.status, "applying");
  cards.finish(input.approvalId, "not-applied");
  cards.finish(input.approvalId, "applied");
  assert.deepEqual(sent.map(c => c.status), ["pending", "applying", "not-applied"]);
  assert.equal(cards.sync(convId)[0].status, "not-applied");
  assert.deepEqual(cards.sync(other), []);
});

test("expired and already answered requests never call the resolver", async () => {
  let now = 100;
  const cards = new SystemApprovalCards(() => {}, () => now);
  const expired = cards.offer(input)!;
  const denied = cards.offer({ ...input, approvalId: "other-reference", expiresAtMs: 130 })!;
  cards.finish("other-reference", "denied");
  now = 125;
  const unexpected = async () => { throw Error("unexpected decision"); };
  assert.equal((await cards.decide(convId, expired.cardId, "deny", unexpected))?.status, "expired");
  assert.equal((await cards.decide(convId, denied.cardId, "allow-once", unexpected))?.status, "denied");
});
