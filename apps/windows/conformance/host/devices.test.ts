import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakeHost, probe } from "./fake-host.ts";

test("devices: list, add by invite, push, revoke another, revoke this device", { timeout: 60000 }, async t => {
  const host = await fakeHost(); t.after(() => host.stop());
  const dirA = await mkdtemp(join(tmpdir(), "yorozu-devices-a-")); t.after(() => rm(dirA, { recursive: true, force: true }));
  const a = probe(dirA); t.after(() => a.quit()); a.send({ cmd: "pair", link: await host.link() });
  await a.wait(e => e.ev === "conn" && e.state === "Open");
  let from = a.events.length; a.send({ cmd: "devices" });
  const first = await a.wait(e => e.ev === "devices" && e.devices?.length === 1, from);
  assert.equal(first.devices[0].current, true); assert.equal(first.error, null);
  const me = first.devices[0].id;

  host.held.add("pair_invite");
  from = a.events.length; a.send({ cmd: "invite" });
  await a.wait(e => e.ev === "devices" && e.invitePending, from);
  await host.parkedRequest();
  from = a.events.length; a.send({ cmd: "drop" });
  const lost = await a.wait(e => e.ev === "devices" && e.invite?.error, from);
  assert.equal(lost.invitePending, false); assert.equal(lost.invite.hasLink, false);
  await a.wait(e => e.ev === "conn" && e.state === "Open", from);
  await a.wait(e => e.ev === "devices" && e.roster > lost.roster, from);
  from = a.events.length; await host.release();
  const invite = (await a.wait(e => e.ev === "devices" && e.invite?.hasLink, from)).invite;
  assert.equal(invite.error, null);
  assert.equal(invite.fingerprint, "conformance"); assert.ok(invite.expiresAt > Date.now());
  assert.ok(!JSON.stringify(a.events).includes("pair?") && !JSON.stringify(a.events).includes("pair#"));
  const minted = host.invites.at(-1)!;
  assert.ok(minted.webLink.startsWith("https://yorozu.yumi.to/pair#"));
  const dirB = await mkdtemp(join(tmpdir(), "yorozu-devices-b-")); t.after(() => rm(dirB, { recursive: true, force: true }));
  const b = probe(dirB); t.after(() => b.quit()); b.send({ cmd: "pair", link: minted.webLink });
  await b.wait(e => e.ev === "conn" && e.state === "Open");

  from = a.events.length; a.send({ cmd: "devices" });
  const two = await a.wait(e => e.ev === "devices" && e.devices?.length === 2, from);
  const other = two.devices.find((d: any) => !d.current).id; assert.notEqual(other, me);
  from = a.events.length; a.send({ cmd: "push", id: other, on: false });
  await a.wait(e => e.ev === "devices" && e.devices?.some((d: any) => d.id === other && d.push === false), from);

  from = a.events.length; a.send({ cmd: "drop" }); a.send({ cmd: "remove", id: other });
  await a.wait(e => e.ev === "devices" && e.unconfirmed?.includes(other), from);
  await a.wait(e => e.ev === "conn" && e.state === "Open", from);
  await a.wait(e => e.ev === "devices" && e.devices?.length === 2, from);
  assert.ok(host.devices.has(other));

  from = a.events.length; a.send({ cmd: "remove", id: me }); a.send({ cmd: "remove", id: other });
  assert.deepEqual(await b.wait(e => e.ev === "close"), { ev: "close", code: 4001, reason: "revoked" });
  await b.wait(e => e.ev === "pairing" && e.state === "Removed");
  const one = await a.wait(e => e.ev === "devices" && e.devices?.length === 1, from);
  assert.equal(one.devices[0].id, me); assert.deepEqual(one.unconfirmed, []); assert.ok(!host.devices.has(other));

  from = a.events.length; a.send({ cmd: "drop" }); a.send({ cmd: "revoke_self" });
  await a.wait(e => e.ev === "devices" && e.revoke === "failed", from);
  await a.wait(e => e.ev === "conn" && e.state === "Open", from);
  assert.ok(host.devices.has(me));
  assert.ok(!a.events.slice(from).some(e => e.ev === "pairing"));

  host.held.add("device_patch");
  from = a.events.length; a.send({ cmd: "revoke_self" });
  await a.wait(e => e.ev === "devices" && e.revoke === "pending", from);
  a.send({ cmd: "drop" });
  await a.wait(e => e.ev === "devices" && e.revoke === "failed", from);
  await a.wait(e => e.ev === "conn" && e.state === "Open", from);
  assert.ok(host.devices.has(me));
  assert.ok(!a.events.slice(from).some(e => e.ev === "pairing"));
  host.held.delete("device_patch");

  from = a.events.length; a.send({ cmd: "revoke_self" });
  await a.wait(e => e.ev === "devices" && e.revoke === "pending", from);
  assert.deepEqual(await a.wait(e => e.ev === "close", from), { ev: "close", code: 4001, reason: "revoked" });
  await a.wait(e => e.ev === "pairing" && e.state === "Unpaired" && !e.notice, from);
  assert.equal(host.devices.size, 0);
});
