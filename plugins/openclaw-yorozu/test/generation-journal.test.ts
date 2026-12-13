import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import "./genui-hooks.ts";
import type { Materialized } from "../src/generation.ts";
const { GenerationJournal } = await import("../src/generation.ts");

const directory = (t: TestContext) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "yorozu-generation-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const item = (n: number): Materialized => ({
  sessionId: String(n), sizeBytes: 12,
  summary: { convId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, updatedAt: n, rev: 1 },
});

test("rejected bindings leave the journal unchanged and a subsequent valid binding survives reload", t => {
  const dir = directory(t);
  const live = item(1);
  const binding = { convId: live.summary.convId, messageId: item(2).summary.convId, generation: 1 };
  let journal = new GenerationJournal(dir, [live]);
  t.after(() => journal.close());
  const file = path.join(dir, "journal.jsonl");
  const before = readFileSync(file);
  for (const invalid of [{ convId: "" }, { messageId: "" }, { generation: -1 }, { turnId: 42 as unknown as string }]) {
    assert.equal(journal.bind({ ...binding, ...invalid }), false);
  }
  assert.deepEqual(readFileSync(file), before);
  assert.equal(journal.bind(binding), true);
  journal.close([live]);
  journal = new GenerationJournal(dir, [live]);
  assert.equal(journal.bind({ ...binding, turnId: "different" }), false);
  assert.equal(journal.bind(binding), true);
});

test("a list and all journal pages share the initial bound across erase and recreation", t => {
  const rows = Array.from({ length: 2001 }, (_, n) => item(n));
  const journal = new GenerationJournal(directory(t), rows);
  t.after(() => journal.close());
  const first = journal.page(0);
  assert.equal(first.conversations.length, 2000);
  assert.equal(first.journalThrough, 2001);
  const oldest = rows[0]!;
  const newest = rows.at(-1)!;
  const id = newest.summary.convId;
  journal.observe(id, undefined);
  journal.observe(id, { ...newest, summary: { ...newest.summary, title: "recreated" } });
  const changes = [...first.journal];
  let cursor = first.journalNext;
  while (cursor < first.journalThrough) {
    const p = journal.page(cursor, first.journalThrough);
    assert.deepEqual(p.conversations[0], first.conversations[0]);
    assert.ok(p.journalNext > cursor);
    changes.push(...p.journal);
    cursor = p.journalNext;
  }
  assert.deepEqual(changes.map(r => r.convId), rows.map(i => i.summary.convId));
  assert.equal(first.conversations.some(r => r.convId === oldest.summary.convId), false);
  assert.deepEqual(journal.page(cursor).journal.map(r => [r.state, r.generation]), [["erased", 2], ["live", 3]]);
  assert.equal(journal.page(cursor, cursor).journalNext, cursor);
});

test("clean restart retains generations, legacy byte edit and dirty restart advance all, including erased", t => {
  const dir = directory(t);
  const transcript = path.join(dir, "materialized.jsonl");
  const live = [item(1), item(2)];
  const erased = item(3);
  const materialized = () => live.map((row, i) => i === 0 ? { ...row, sizeBytes: readFileSync(transcript).length } : row);
  writeFileSync(transcript, '{"seq":1,"text":"abc"}\n');
  let j = new GenerationJournal(dir, [...materialized(), erased]);
  const ids = [...live, erased].map(i => i.summary.convId);
  const generations = () => ids.map(id => j.state(id)!.generation);
  j.observe(ids[2]!, undefined);
  j.close(materialized());
  const open = () => new GenerationJournal(dir, materialized());
  j = open();
  assert.deepEqual(generations(), [1, 1, 2]);
  j.close(materialized());
  const original = Buffer.from('{"seq":1,"text":"longer"}\n');
  writeFileSync(transcript, original);
  j = open();
  assert.deepEqual(generations(), [2, 2, 3]);
  assert.equal(j.state(ids[2]!)!.state, "erased");
  j.close();
  j = open();
  assert.deepEqual(generations(), [3, 3, 4]);
  assert.deepEqual(readFileSync(transcript), original);
  j.close(materialized());
});

test("missing, unreadable, and length-mismatched clean markers advance without changing transcript revisions", t => {
  const dir = directory(t);
  const live = item(10);
  const file = path.join(dir, "writer.json");
  let j = new GenerationJournal(dir, [live]);
  for (const mismatch of ["missing", "unreadable", "length"]) {
    const before = j.state(live.summary.convId)!;
    j.close([live]);
    if (mismatch === "missing") rmSync(file);
    else if (mismatch === "unreadable") writeFileSync(file, "{");
    else {
      const marker = JSON.parse(readFileSync(file, "utf8"));
      marker.fingerprint.bytes++;
      writeFileSync(file, JSON.stringify(marker));
    }
    j = new GenerationJournal(dir, [live]);
    const after = j.state(live.summary.convId)!;
    assert.deepEqual(after, { ...before, seq: before.seq + 1, generation: before.generation + 1 });
  }
  j.close([live]);
});
