import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fakeHost, probe } from "./fake-host.ts";
test("cron_list: a request, the answer, an error that keeps the list, and a host that never answers", async t => {
  const fixture = JSON.parse(await readFile(new URL("../../core/tests/fixtures/cron-list.json", import.meta.url), "utf8"));
  const host = await fakeHost(); t.after(() => host.stop());
  const dir = await mkdtemp(join(tmpdir(), "yorozu-crons-")); t.after(() => rm(dir, {recursive:true,force:true}));
  const p = probe(dir); t.after(() => p.quit()); p.send({cmd:"pair",link:await host.link()});
  await p.wait(e => e.ev === "conn" && e.state === "Open");

  p.send({cmd:"crons"});
  const deadline = Date.now() + 8000;
  while (host.crons.asked < 1) { assert.ok(Date.now() < deadline, "host never got cron_list"); await new Promise(r => setTimeout(r, 20)); }
  await new Promise(r => setTimeout(r, 300));
  assert.equal(p.events.filter(e => e.ev === "crons").length, 0);

  host.crons.answer = fixture.answer.data;
  let from = p.events.length;
  p.send({cmd:"crons"});
  const listed = await p.wait(e => e.ev === "crons", from);
  assert.equal(host.crons.asked, 2);
  assert.equal(listed.view.error, null);
  assert.deepEqual(listed.view.jobs.map((j: any) => j.id), ["job-brief", "job-backup", "job-webhook"]);
  assert.deepEqual(listed.view.jobs[0].schedule, {kind:"daily",hour:9,minute:0,timeZone:"Asia/Tokyo"});
  assert.equal(listed.view.jobs[0].convId, "00000000-0000-4000-8000-0000000000c1");
  assert.equal(listed.view.jobs[1].lastError, "disk full");
  assert.equal(listed.view.jobs[2].schedule, null);

  host.crons.answer = fixture.error.data;
  from = p.events.length;
  p.send({cmd:"crons"});
  const failed = await p.wait(e => e.ev === "crons", from);
  assert.equal(failed.view.error, "cron store unreadable");
  assert.equal(failed.view.jobs.length, 3);
});
