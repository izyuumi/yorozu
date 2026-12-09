import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fakeHost, probe } from "./fake-host.ts";
const fixture = JSON.parse(await readFile(new URL("../../core/tests/fixtures/cron-list.json", import.meta.url), "utf8"));
const until = async (ok: () => boolean, what: string) => {
  const deadline = Date.now() + 8000;
  while (!ok()) { assert.ok(Date.now() < deadline, what); await new Promise(r => setTimeout(r, 20)); }
};
async function paired(t: TestContext, answer?: unknown) {
  const host = await fakeHost(); t.after(() => host.stop());
  host.crons.answer = answer as typeof host.crons.answer;
  const dir = await mkdtemp(join(tmpdir(), "yorozu-crons-")); t.after(() => rm(dir, {recursive:true,force:true}));
  const p = probe(dir); t.after(() => p.quit()); p.send({cmd:"pair",link:await host.link()});
  await p.wait(e => e.ev === "conn" && e.state === "Open");
  return { host, p };
}

test("cron_list: probed on session open; a silent host leaves no automations", async t => {
  const { host, p } = await paired(t);
  await until(() => host.crons.asked === 1, "session open never asked cron_list");
  p.send({cmd:"crons"});
  await until(() => host.crons.asked === 2, "refresh never asked cron_list");
  await new Promise(r => setTimeout(r, 300));
  assert.equal(p.events.filter(e => e.ev === "crons").length, 0);
});

test("cron_list: an explicit empty answer shows support with no jobs", async t => {
  const { p } = await paired(t, { jobs: [] });
  const listed = await p.wait(e => e.ev === "crons");
  assert.deepEqual(listed.view, { jobs: [], error: null });
});

test("cron_list: a first error shows support without a list", async t => {
  const { p } = await paired(t, fixture.error.data);
  const failed = await p.wait(e => e.ev === "crons");
  assert.deepEqual(failed.view, { jobs: null, error: "cron store unreadable" });
});

test("cron_list: the answer, then an error that keeps the list", async t => {
  const { host, p } = await paired(t, fixture.answer.data);
  const listed = await p.wait(e => e.ev === "crons");
  assert.equal(host.crons.asked, 1);
  assert.equal(listed.view.error, null);
  assert.deepEqual(listed.view.jobs.map((j: any) => j.id), ["job-brief", "job-backup", "job-webhook"]);
  assert.deepEqual(listed.view.jobs[0].schedule, {kind:"daily",hour:9,minute:0,timeZone:"Asia/Tokyo"});
  assert.equal(listed.view.jobs[0].convId, "00000000-0000-4000-8000-0000000000c1");
  assert.equal(listed.view.jobs[1].lastError, "disk full");
  assert.equal(listed.view.jobs[2].schedule, null);

  host.crons.answer = fixture.error.data;
  const from = p.events.length;
  p.send({cmd:"crons"});
  const failed = await p.wait(e => e.ev === "crons", from);
  assert.equal(failed.view.error, "cron store unreadable");
  assert.equal(failed.view.jobs.length, 3);
});

test("automations: closing the chat keeps a reply from moving its read cursor; a new draft sends nothing", async t => {
  const { host, p } = await paired(t, { jobs: [] });
  await until(() => host.crons.asked === 1, "session open never asked cron_list");
  // Both commands and relay writes are FIFO; a later request reaching the host fences earlier effects.
  const roundTrip = async () => {
    const asked = host.crons.asked;
    p.send({cmd:"crons"});
    await until(() => host.crons.asked === asked + 1, "cron_list barrier never reached the host");
  };

  const convId = randomUUID();
  host.seed(convId, [{kind:"agent", id:randomUUID(), seq:1, ts:1000, text:"hello"}]);
  p.send({cmd:"focus", focused:true});
  p.send({cmd:"open", convId});
  await until(() => host.cursors.get(convId)?.ts === 1000, "opening never sent a read cursor");

  p.send({cmd:"open", convId:null});
  await roundTrip();
  let from = p.events.length;
  host.broadcast([{kind:"reply", data:{convId, messageId:randomUUID(), text:"hidden", ts:2000}}]);
  await p.wait(e => e.ev === "reply" && e.convId === convId, from);
  await roundTrip();
  assert.equal(host.cursors.get(convId)?.ts, 1000);

  from = p.events.length;
  p.send({cmd:"open", convId});
  await p.wait(e => e.ev === "history" && e.convId === convId, from);
  from = p.events.length;
  host.broadcast([{kind:"reply", data:{convId, messageId:randomUUID(), text:"shown", ts:3000}}]);
  await p.wait(e => e.ev === "reply" && e.convId === convId, from);
  await until(() => host.cursors.get(convId)?.ts === 3000, "a reply in the open chat never moved the cursor");

  const sent = host.messages.length;
  from = p.events.length;
  p.send({cmd:"new"});
  const fresh = await p.wait(e => e.ev === "conv", from);
  await p.wait(e => e.ev === "history" && e.convId === fresh.convId, from);
  await roundTrip();
  assert.equal(host.messages.length, sent);
});
