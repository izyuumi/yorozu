import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakeHost, probe } from "./fake-host.ts";

test("devices: list, add by invite, push, revoke another, revoke this device", { timeout: 40000 }, async t => {
  const host = await fakeHost(); t.after(() => host.stop());
  const dirA = await mkdtemp(join(tmpdir(), "yorozu-devices-a-")); t.after(() => rm(dirA, { recursive: true, force: true }));
  const a = probe(dirA); t.after(() => a.quit()); a.send({ cmd: "pair", link: await host.link() });
  await a.wait(e => e.ev === "conn" && e.state === "Open");
  let from = a.events.length; a.send({ cmd: "devices" });
  const first = await a.wait(e => e.ev === "devices" && e.devices?.length === 1, from);
  assert.equal(first.devices[0].current, true); assert.equal(first.error, null);
  const me = first.devices[0].id;

  from = a.events.length; a.send({ cmd: "invite" });
  const invite = (await a.wait(e => e.ev === "devices" && e.invite?.link, from)).invite;
  assert.match(invite.link, /^yorozu:\/\/pair\?/); assert.equal(invite.fingerprint, "conformance"); assert.ok(invite.expiresAt > Date.now());
  const dirB = await mkdtemp(join(tmpdir(), "yorozu-devices-b-")); t.after(() => rm(dirB, { recursive: true, force: true }));
  const b = probe(dirB); t.after(() => b.quit()); b.send({ cmd: "pair", link: invite.link });
  await b.wait(e => e.ev === "conn" && e.state === "Open");

  from = a.events.length; a.send({ cmd: "devices" });
  const two = await a.wait(e => e.ev === "devices" && e.devices?.length === 2, from);
  const other = two.devices.find((d: any) => !d.current).id; assert.notEqual(other, me);
  from = a.events.length; a.send({ cmd: "push", id: other, on: false });
  await a.wait(e => e.ev === "devices" && e.devices?.some((d: any) => d.id === other && d.push === false), from);

  from = a.events.length; a.send({ cmd: "remove", id: me }); a.send({ cmd: "remove", id: other });
  assert.deepEqual(await b.wait(e => e.ev === "close"), { ev: "close", code: 4001, reason: "revoked" });
  await b.wait(e => e.ev === "pairing" && e.state === "Removed");
  const one = await a.wait(e => e.ev === "devices" && e.devices?.length === 1, from);
  assert.equal(one.devices[0].id, me); assert.ok(!host.devices.has(other));

  from = a.events.length; a.send({ cmd: "revoke_self" });
  assert.deepEqual(await a.wait(e => e.ev === "close", from), { ev: "close", code: 4001, reason: "revoked" });
  await a.wait(e => e.ev === "pairing" && e.state === "Unpaired" && !e.notice, from);
  assert.equal(host.devices.size, 0);
});
