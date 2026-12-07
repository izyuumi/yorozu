import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakeHost, probe } from "./fake-host.ts";
const until = async (ok: () => boolean, what: string) => {
  const deadline = Date.now() + 8000;
  while (!ok()) { assert.ok(Date.now() < deadline, what); await new Promise(r => setTimeout(r, 20)); }
};

test("conv_patch rename and search round trip through the plugin hub", async t => {
  const host = await fakeHost(); t.after(() => host.stop());
  const convId = randomUUID();
  host.seed(convId, [{kind:"user", id:randomUUID(), seq:1, ts:1000, text:"Pack the blue tent"}, {kind:"agent", id:randomUUID(), seq:2, ts:1001, text:"The **blue** tent is in the garage"}]);
  const dir = await mkdtemp(join(tmpdir(), "yorozu-patch-")); t.after(() => rm(dir, {recursive:true,force:true}));
  const p = probe(dir); t.after(() => p.quit()); p.send({cmd:"pair", link:await host.link()});
  await p.wait(e => e.ev === "list" && e.convIds.includes(convId));
  const snapshot = async (ok: (s: any) => boolean) => {
    for (const deadline = Date.now() + 8000; Date.now() < deadline; await new Promise(r => setTimeout(r, 50))) {
      const from = p.events.length; p.send({cmd:"snapshot"});
      const s = await p.wait(e => e.ev === "snapshot", from);
      if (ok(s)) return s;
    }
    assert.fail("snapshot never matched");
  };
  await snapshot(s => s.canPatch);
  p.send({cmd:"open", convId});
  await p.wait(e => e.ev === "history" && e.convId === convId && e.items === 2);

  p.send({cmd:"rename", convId, title:"﻿  Trip plan  "});
  await until(() => host.patches.length === 1, "rename never reached the host");
  assert.deepEqual(host.patches[0], {convId, title:"Trip plan"});
  assert.equal(host.store.get(convId)?.title, "Trip plan");
  await snapshot(s => s.list.some((c: any) => c.convId === convId && c.title === "Trip plan" && c.name === "Trip plan"));

  const from = p.events.length; p.send({cmd:"new"});
  const fresh = (await p.wait(e => e.ev === "conv", from)).convId;
  p.send({cmd:"rename", convId:fresh, title:"Fresh"});
  p.send({cmd:"rename", convId, title:""});
  await until(() => host.patches.length === 2, "clearing never reached the host");
  assert.deepEqual(host.patches.slice(1), [{convId, title:""}]);
  await new Promise(r => setTimeout(r, 300));
  assert.equal(host.patches.length, 2);
  await snapshot(s => s.list.some((c: any) => c.convId === convId && c.name === undefined && c.title === "Pack the blue tent"));

  p.send({cmd:"search", query:"\"BLUE tent\""});
  const found = await snapshot(s => s.search?.groups.length === 1 && s.search.groups[0].hits.length === 2);
  assert.equal(found.search.groups[0].convId, convId);
  assert.equal(found.search.groups[0].hits[0].snippet, "The blue tent is in the garage");
  assert.deepEqual(found.search.groups[0].hits[0].highlights, [[4, 13]]);
  p.send({cmd:"search", query:""});
  await snapshot(s => s.search === undefined);
});
