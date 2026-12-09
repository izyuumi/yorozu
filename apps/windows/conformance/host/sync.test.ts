import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakeHost, probe } from "./fake-host.ts";
for (const capabilities of [[], ["history-request-id"]]) {
  test(`list, history paging, host update, open new conversation survives reconnect (${capabilities.join() || "legacy"})`, async t => {
    const host=await fakeHost(capabilities);t.after(()=>host.stop());
    const convId=randomUUID();host.seed(convId,Array.from({length:61},(_,seq)=>({kind:"agent" as const,id:randomUUID(),seq,ts:seq,text:`row ${seq}`})));
    const dir=await mkdtemp(join(tmpdir(),"yorozu-sync-"));t.after(()=>rm(dir,{recursive:true,force:true}));
    const p=probe(dir);t.after(()=>p.quit());p.send({cmd:"pair",link:await host.link()});
    assert.deepEqual((await p.wait(e=>e.ev==="list")).convIds,[convId]);
    p.send({cmd:"open",convId});await p.wait(e=>e.ev==="history" && e.convId===convId && e.items===60 && e.more);
    p.send({cmd:"older",convId});await p.wait(e=>e.ev==="history" && e.items===1 && !e.more);
    const updated=randomUUID();const from=p.events.length;host.update({convId:updated,title:"Host title"});
    await p.wait(e=>e.ev==="list" && e.convIds.includes(updated),from);
    p.send({cmd:"new"});const fresh=await p.wait(e=>e.ev==="conv");assert.match(fresh.convId,/^[a-f0-9-]{36}$/);
    const reconnect=p.events.length;p.send({cmd:"drop"});
    await p.wait(e=>e.ev==="conn" && e.state==="Open",reconnect);
    await p.wait(e=>e.ev==="list" && e.convIds.includes(fresh.convId),reconnect);
    await p.wait(e=>e.ev==="history" && e.convId===fresh.convId && e.items===0,reconnect);
  });
}

type Query = { convId: string; requestId?: string; before?: number };
const cases = [
  "duplicate empty then replacement error",
  "old page during list then replacement error",
  "superseded older page",
  "overlap above a cached gap",
  "nine obsolete empties",
  "obsolete empty then replacement error",
  "obsolete empty after populated page",
  "legacy owed empty",
] as const;

for (const ordering of cases) {
  test(`history ownership: ${ordering}`, async t => {
    const matched = ordering !== "legacy owed empty";
    const queries: Query[] = [];
    const ids = new Set<string>();
    const host = await fakeHost({
      peer: { capabilities: matched ? ["history-request-id"] : [] },
      onHistory: query => queries.push(query),
    });
    t.after(() => host.stop());
    const dir = await mkdtemp(join(tmpdir(), "yorozu-history-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const p = probe(dir);
    t.after(() => p.quit());
    const convId = randomUUID();
    async function request(before?: number) {
      const deadline = Date.now() + 8000;
      while (!queries.length) {
        assert.ok(Date.now() < deadline, "missing history request");
        await new Promise(r => setTimeout(r, 10));
      }
      const q = queries.shift()!;
      assert.equal(q.convId, convId);
      assert.equal(q.before, before);
      if (matched) {
        assert.match(q.requestId ?? "", /^[A-Za-z0-9_-]{22}$/);
        assert.ok(!ids.has(q.requestId!));
        ids.add(q.requestId!);
      } else assert.equal(q.requestId, undefined);
      return q;
    }
    function page(q: Query, seqs: number[], more = false) {
      const items = seqs.map(seq => ({
        kind: "agent" as const, seq, ts: seq, text: String(seq),
        id: `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
      }));
      host.broadcast([{ kind: "history", data: { ...q, items, more, rev: items.length } }]);
    }
    async function accepted(q: Query, seqs: number[], more = false) {
      const start = p.events.length;
      page(q, seqs, more);
      await p.wait(e => e.ev === "history" && e.items === seqs.length && e.more === more, start);
    }
    function fail(q: Query) {
      host.broadcast([{ kind: "error", data: { ...q, code: "internal", message: "history failed" } }]);
    }
    async function reconnect(duringList?: () => void) {
      host.held.add("conv_list");
      p.send({ cmd: "drop" });
      await host.parkedRequest();
      duringList?.();
      await host.release();
      return request();
    }
    async function older(before: number) {
      p.send({ cmd: "older", convId });
      return request(before);
    }
    p.send({ cmd: "pair", link: await host.link() });
    await p.wait(e => e.ev === "list");
    assert.ok(host.clientPeers.some(peer => peer.capabilities.includes("history-request-id")));
    p.send({ cmd: "open", convId });
    const a = await request();
    switch (ordering) {
      case "duplicate empty then replacement error": {
        await accepted(a, []);
        const b = await reconnect();
        page(a, []);
        fail(b);
        await accepted(await request(), [1]);
        break;
      }
      case "old page during list then replacement error": {
        await accepted(a, [1]);
        const old = await reconnect();
        const b = await reconnect(() => page(old, [99]));
        fail(b);
        await accepted(await request(), [1, 2]);
        const start = p.events.length;
        p.send({ cmd: "snapshot" });
        const snap = await p.wait(e => e.ev === "snapshot", start);
        assert.deepEqual(snap.open.items.map((i: { text: string }) => i.text), ["1", "2"]);
        break;
      }
      case "superseded older page": {
        const b = await reconnect();
        const start = p.events.length;
        page(a, [3, 62], true);
        host.update({ convId, title: "Updated" });
        await p.wait(e => e.ev === "list" && e.convIds.includes(convId), start);
        p.send({ cmd: "older", convId });
        await accepted(b, [64, 123], true);
        await accepted(await older(64), [63]);
        break;
      }
      case "overlap above a cached gap": {
        await accepted(a, [1]);
        const b = await reconnect();
        await accepted(b, [3, 62], true);
        await accepted(await reconnect(), [63, 122], true);
        page(b, [3, 62], true);
        page(a, [1]);
        await accepted(await older(63), [3, 62], true);
        await accepted(await older(3), [1, 2]);
        break;
      }
      case "nine obsolete empties": {
        let b = a;
        const obsolete = [];
        for (let n = 0; n < 9; n++) {
          obsolete.push(b);
          p.send({ cmd: "open" });
          p.send({ cmd: "open", convId });
          b = await request();
        }
        const start = p.events.length;
        for (const old of obsolete) page(old, []);
        await accepted(b, [1]);
        assert.equal(p.events.slice(start).filter(e => e.ev === "history").length, 1);
        break;
      }
      case "obsolete empty then replacement error": {
        const start = p.events.length;
        const b = await reconnect(() => page(a, []));
        fail(b);
        await accepted(await request(), [1]);
        assert.equal(p.events.slice(start).filter(e => e.ev === "history").length, 1);
        break;
      }
      case "obsolete empty after populated page": {
        await accepted(await reconnect(), [70], true);
        page(a, []);
        await accepted(await older(70), [69]);
        break;
      }
      case "legacy owed empty": {
        const b = await reconnect();
        await accepted(a, []);
        const start = p.events.length;
        p.send({ cmd: "snapshot" });
        assert.equal((await p.wait(e => e.ev === "snapshot", start)).open.fresh, true);
        await accepted(b, [1]);
        break;
      }
    }
  });
}
