import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { fakeHost, probe } from "./fake-host.ts";
import type { Event } from "../../../../plugins/openclaw-yorozu/src/envelope.ts";

const { CHUNK_BYTES, encodeEvent, parseEvent } = await import("../../../../plugins/openclaw-yorozu/src/envelope.ts");
const { acceptHandshake, b64u, decodeFrame, ed25519Keypair, Session, signFrame, x25519Keypair } = await import("../../../../plugins/openclaw-yorozu/src/wire.ts");

const FIXTURES_DIR = fileURLToPath(new URL("../../../../packages/YorozuWire/Tests/YorozuWireTests/Fixtures", import.meta.url));
const CONV_ID = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const MSG_ID = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
const FILE_ID = "0b5f2c1e-8d4a-4c3e-9f1a-2b3c4d5e6f70";

function patternBytes(len: number, salt = 31): Buffer {
  const buf = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) buf[i] = (i * salt + (i >> 8)) & 0xff;
  return buf;
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function pollTransfers(p: ReturnType<typeof probe>, until: (state: any) => boolean): Promise<any> {
  const deadline = Date.now() + 8000;
  while (true) {
    const from = p.events.length;
    p.send({ cmd: "transfers" });
    const state = await p.wait(e => e.ev === "transfers", from);
    if (until(state)) return state;
    if (Date.now() >= deadline) throw new Error(`transfers never matched: ${JSON.stringify(state)}`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

test("transfer wire conformance: Rust and TypeScript exchange all transfer envelopes through YorozuWire fixtures", async t => {
  const bin = process.env.YOROZU_PROBE_BIN;
  assert.ok(bin && existsSync(bin), "YOROZU_PROBE_BIN must point to the built probe");

  const classicalVector = JSON.parse(readFileSync(join(FIXTURES_DIR, "unversioned-wire.json"), "utf8"));
  const hostKey = x25519Keypair(Buffer.alloc(32, 1));
  const signingKey = ed25519Keypair(Buffer.alloc(32, 2));
  const initPayload = b64u(Buffer.from(classicalVector.initHex, "hex"));
  const accepted = acceptHandshake({
    host: hostKey,
    room: "wire-test-room",
    payload: initPayload,
    sig: signFrame(signingKey.privateKey, initPayload),
    now: 1_700_000_000_000,
    ephemeral: Buffer.alloc(32, 5),
  });
  assert.ok(accepted);
  assert.equal(Buffer.from(accepted.response, "base64url").toString("hex"), classicalVector.responseHex);

  const pqVector = JSON.parse(readFileSync(join(FIXTURES_DIR, "pq-hybrid-kex.json"), "utf8"));
  const pqSession = new Session(
    Buffer.from(pqVector.sid, "hex"),
    Buffer.alloc(32),
    Buffer.from(pqVector.initiatorReceiveKey, "hex"),
    Buffer.from(pqVector.initiatorSendKey, "hex"),
  );

  const sha = "cd".repeat(32);
  const attachment = { id: FILE_ID, name: "photo.png", mime: "image/png", size: 3 };
  const expectedClient: Event[] = [
    { kind: "upload_status", data: { attachmentId: FILE_ID, size: 3, count: 1, sha256: sha } },
    { kind: "upload", data: { attachmentId: FILE_ID, name: "photo.png", mime: "image/png", size: 3, index: 0, count: 1, data: "YWJj", sha256: sha } },
    { kind: "upload", data: { attachmentId: FILE_ID, name: "photo.png", mime: "image/png", size: 3, index: 0, count: 1, data: "YWJj" } },
    { kind: "download", data: { attachmentId: FILE_ID, index: 0 } },
    { kind: "message", data: { convId: CONV_ID, messageId: MSG_ID, text: "with photo", attachments: [attachment] } },
  ];
  const hostEvents: Event[] = [
    { kind: "upload_state", data: { attachmentId: FILE_ID, done: false, have: [[0, 2], [4, 5]] } },
    { kind: "upload_state", data: { attachmentId: FILE_ID, done: true, have: [] } },
    { kind: "upload_ack", data: { attachmentId: FILE_ID, index: 0, done: false } },
    { kind: "upload_ack", data: { attachmentId: FILE_ID, index: 0, done: true } },
    { kind: "chunk", data: { attachmentId: FILE_ID, index: 0, count: 1, data: "YWJj" } },
    { kind: "reply", data: { convId: CONV_ID, messageId: MSG_ID, text: "back", ts: 42, attachments: [attachment] } },
    { kind: "error", data: { code: "too_large", message: "file too large", attachmentId: FILE_ID } },
    { kind: "error", data: { code: "hash_mismatch", message: "sha256 mismatch", attachmentId: FILE_ID } },
    { kind: "error", data: { code: "not_found", message: "attachment no longer available", attachmentId: FILE_ID } },
  ];

  const child = spawn(bin, ["--transfer-wire", FIXTURES_DIR], { stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => child.kill());
  const exited = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();

  for (const [mode, session] of [["classical", accepted.session], ["pq", pqSession]] as const) {
    const line = JSON.parse((await lines.next()).value);
    assert.equal(line.mode, mode);
    assert.equal(line.frames.length, expectedClient.length);
    for (let i = 0; i < expectedClient.length; i++) {
      const frame = decodeFrame(line.frames[i]);
      assert.ok(frame?.type === "box");
      const plain = session.open(frame);
      assert.ok(plain, `${mode} frame ${i} did not open`);
      assert.deepEqual(parseEvent(plain), expectedClient[i], `${mode} frame ${i}`);
    }
    const sealed = hostEvents.map(event => session.seal(encodeEvent(event)));
    child.stdin.write(JSON.stringify({ frames: sealed }) + "\n");
  }

  const done = JSON.parse((await lines.next()).value);
  assert.deepEqual(done, { ok: true });
  assert.deepEqual(await exited, [0, null]);
});

test("upload and download round-trips match contract over resumable, non-resumable, and PQ sessions", async t => {
  const work = await mkdtemp(join(tmpdir(), "yorozu-xfer-rt-"));
  t.after(() => rm(work, { recursive: true, force: true }));

  const host = await fakeHost({ peer: { capabilities: ["devices", "invite", "unversioned-wire", "attachments", "resume"] } });
  t.after(() => host.stop());
  const dir = join(work, "client");
  const p = probe(dir);
  t.after(() => p.quit());
  p.send({ cmd: "pair", link: await host.link() });
  await p.wait(e => e.ev === "list");
  assert.ok(host.clientPeers[0]!.capabilities.includes("resume"));
  assert.ok(host.clientPeers[0]!.capabilities.includes("attachments"));

  const uploadBytes = patternBytes(3 * CHUNK_BYTES + 1234, 29);
  const uploadPath = join(work, "report.bin");
  await writeFile(uploadPath, uploadBytes);
  const emptyPath = join(work, "empty.txt");
  await writeFile(emptyPath, Buffer.alloc(0));

  p.send({ cmd: "new" });
  const { convId } = await p.wait(e => e.ev === "conv");
  let from = p.events.length;
  p.send({
    cmd: "send_files",
    convId,
    text: "two files",
    files: [
      { name: "report.bin", mime: "application/octet-stream", path: uploadPath },
      { name: "empty.txt", mime: "text/plain", path: emptyPath },
    ],
  });

  const doneReport = await p.wait(e => e.ev === "transfer_done" && e.direction === "upload", from);
  const doneEmpty = await p.wait(
    e => e.ev === "transfer_done" && e.direction === "upload" && e.attachmentId !== doneReport.attachmentId,
    from,
  );
  await p.wait(e => e.ev === "mark" && e.convId === convId && e.mark === "delivered", from);

  assert.equal(host.uploadStatuses.length, 2);
  assert.equal(host.uploadStatuses[0]!.size, uploadBytes.length);
  assert.equal(host.uploadStatuses[0]!.count, 4);
  assert.equal(host.uploadStatuses[0]!.sha256, sha256(uploadBytes));
  assert.equal(host.uploadStatuses[1]!.size, 0);
  assert.equal(host.uploadStatuses[1]!.count, 1);
  assert.equal(host.uploadStatuses[1]!.sha256, sha256(Buffer.alloc(0)));
  assert.ok(host.uploads.every(u => typeof u.sha256 === "string" && u.sha256.length === 64));

  const storedReport = host.storedFiles.get(doneReport.attachmentId);
  assert.ok(storedReport);
  assert.equal(sha256(storedReport.bytes), sha256(uploadBytes));
  assert.equal(storedReport.bytes.length, uploadBytes.length);
  const storedEmpty = host.storedFiles.get(doneEmpty.attachmentId);
  assert.ok(storedEmpty);
  assert.equal(storedEmpty.bytes.length, 0);

  const delivered = host.messages.find(m => m.convId === convId && m.text === "two files");
  assert.ok(delivered);
  assert.deepEqual(
    delivered.attachments?.map(a => ({ id: a.id, name: a.name, size: a.size })),
    [
      { id: doneReport.attachmentId, name: "report.bin", size: uploadBytes.length },
      { id: doneEmpty.attachmentId, name: "empty.txt", size: 0 },
    ],
  );

  const dlBytes = patternBytes(4 * CHUNK_BYTES + 333, 47);
  const dlAtt = host.stageOutbound({ name: "diagram.png", mime: "image/png", bytes: dlBytes });
  const dlEmptyAtt = host.stageOutbound({ name: "zero.dat", mime: "application/octet-stream", bytes: Buffer.alloc(0) });
  const histConv = randomUUID();
  host.seed(histConv, [
    { kind: "agent", id: randomUUID(), seq: 1, ts: 100, text: "files attached", attachments: [dlAtt, dlEmptyAtt] },
  ]);
  from = p.events.length;
  p.send({ cmd: "open", convId: histConv });
  await p.wait(e => e.ev === "history" && e.convId === histConv && e.items === 1, from);
  const opened = await pollTransfers(p, s => s.open?.convId === histConv && s.open?.items?.length === 1);
  assert.deepEqual(opened.open.items[0].attachments.map((a: any) => a.id), [dlAtt.id, dlEmptyAtt.id]);

  from = p.events.length;
  p.send({ cmd: "fetch", attachment: dlAtt });
  const dlDone = await p.wait(e => e.ev === "transfer_done" && e.attachmentId === dlAtt.id && e.direction === "download", from);
  const downloaded = await readFile(dlDone.path);
  assert.equal(sha256(downloaded), sha256(dlBytes));
  assert.equal(downloaded.length, dlBytes.length);
  const dlDir = join(dir, "attachments", dlAtt.id);
  assert.equal(existsSync(join(dlDir, ".download.part")), false);
  assert.equal(existsSync(join(dlDir, ".download.json")), false);

  const beforeCache = host.downloads.length;
  from = p.events.length;
  p.send({ cmd: "fetch", attachment: dlAtt });
  await p.wait(e => e.ev === "transfer_done" && e.attachmentId === dlAtt.id && e.direction === "download", from);
  assert.equal(host.downloads.length, beforeCache);

  from = p.events.length;
  p.send({ cmd: "fetch", attachment: dlEmptyAtt });
  const dlEmptyDone = await p.wait(e => e.ev === "transfer_done" && e.attachmentId === dlEmptyAtt.id && e.direction === "download", from);
  assert.equal((await readFile(dlEmptyDone.path)).length, 0);

  const missingAtt = { id: randomUUID(), name: "gone.bin", mime: "application/octet-stream", size: 64 };
  from = p.events.length;
  p.send({ cmd: "fetch", attachment: missingAtt });
  const notFound = await p.wait(e => e.ev === "transfer_failed" && e.attachmentId === missingAtt.id, from);
  assert.match(notFound.error, /no longer available/i);
  assert.equal(existsSync(join(dir, "attachments", missingAtt.id, ".download.part")), false);

  const noResumeHost = await fakeHost({ peer: { capabilities: ["devices", "invite", "unversioned-wire", "attachments"] } });
  t.after(() => noResumeHost.stop());
  const p2 = probe(join(work, "client-no-resume"));
  t.after(() => p2.quit());
  p2.send({ cmd: "pair", link: await noResumeHost.link() });
  await p2.wait(e => e.ev === "conn" && e.state === "Open");
  const nrBytes = patternBytes(2 * CHUNK_BYTES + 77, 53);
  const nrPath = join(work, "legacy.bin");
  await writeFile(nrPath, nrBytes);
  p2.send({ cmd: "new" });
  const { convId: conv2 } = await p2.wait(e => e.ev === "conv");
  from = p2.events.length;
  p2.send({ cmd: "send_files", convId: conv2, text: "no resume", files: [{ name: "legacy.bin", mime: "application/octet-stream", path: nrPath }] });
  const nrDone = await p2.wait(e => e.ev === "transfer_done" && e.direction === "upload", from);
  assert.equal(noResumeHost.uploadStatuses.length, 0);
  assert.equal(noResumeHost.uploads.length, 3);
  assert.ok(noResumeHost.uploads.every(u => u.sha256 === undefined));
  assert.equal(sha256(noResumeHost.storedFiles.get(nrDone.attachmentId)!.bytes), sha256(nrBytes));

  const pqHost = await fakeHost({ peer: { capabilities: ["devices", "invite", "unversioned-wire", "pq-kex-1", "attachments", "resume"] } });
  t.after(() => pqHost.stop());
  const p3 = probe(join(work, "client-pq"));
  t.after(() => p3.quit());
  p3.send({ cmd: "pair", link: await pqHost.link() });
  await p3.wait(e => e.ev === "conn" && e.state === "Open");
  const pqUpBytes = patternBytes(2 * CHUNK_BYTES + 99, 61);
  const pqUpPath = join(work, "pq.bin");
  await writeFile(pqUpPath, pqUpBytes);
  p3.send({ cmd: "new" });
  const { convId: conv3 } = await p3.wait(e => e.ev === "conv");
  from = p3.events.length;
  p3.send({ cmd: "send_files", convId: conv3, text: "pq transfer", files: [{ name: "pq.bin", mime: "application/octet-stream", path: pqUpPath }] });
  const pqUpDone = await p3.wait(e => e.ev === "transfer_done" && e.direction === "upload", from);
  assert.equal(sha256(pqHost.storedFiles.get(pqUpDone.attachmentId)!.bytes), sha256(pqUpBytes));

  const pqDlBytes = patternBytes(2 * CHUNK_BYTES + 111, 71);
  const pqDlAtt = pqHost.stageOutbound({ name: "pq-dl.bin", mime: "application/octet-stream", bytes: pqDlBytes });
  from = p3.events.length;
  p3.send({ cmd: "fetch", attachment: pqDlAtt });
  const pqDlDone = await p3.wait(e => e.ev === "transfer_done" && e.attachmentId === pqDlAtt.id && e.direction === "download", from);
  assert.equal(sha256(await readFile(pqDlDone.path)), sha256(pqDlBytes));
});

test("limit rejection: oversize and too many attachments on both upload and download directions", async t => {
  const work = await mkdtemp(join(tmpdir(), "yorozu-xfer-limits-"));
  t.after(() => rm(work, { recursive: true, force: true }));

  const cap = 2 * CHUNK_BYTES;
  const host = await fakeHost({
    peer: { capabilities: ["devices", "invite", "unversioned-wire", "attachments", "resume"], mediaMaxBytes: cap },
  });
  t.after(() => host.stop());
  const dir = join(work, "client");
  const p = probe(dir);
  t.after(() => p.quit());
  p.send({ cmd: "pair", link: await host.link() });
  await p.wait(e => e.ev === "list");
  assert.ok(host.clientPeers[0]!.capabilities.includes("resume"));
  assert.ok(host.clientPeers[0]!.capabilities.includes("attachments"));
  const initial = await pollTransfers(p, s => s.mediaMaxBytes === cap);
  assert.equal(initial.attachmentsAvailable, true);

  p.send({ cmd: "new" });
  const { convId } = await p.wait(e => e.ev === "conv");

  const tooBigPath = join(work, "oversize.bin");
  await writeFile(tooBigPath, patternBytes(cap + 1, 13));
  let from = p.events.length;
  p.send({ cmd: "send_files", convId, text: "", files: [{ name: "oversize.bin", mime: "application/octet-stream", path: tooBigPath }] });
  const bigErr = await p.wait(e => e.ev === "transfer_failed", from);
  assert.match(bigErr.error, /limit is/i);
  assert.equal(host.uploadStatuses.length, 0);
  assert.equal(host.uploads.length, 0);
  assert.equal(host.messages.length, 0);

  const tinyPath = join(work, "tiny.txt");
  await writeFile(tinyPath, "x");
  const thirtyThree = Array.from({ length: 33 }, (_, i) => ({ name: `f${i}.txt`, mime: "text/plain", path: tinyPath }));
  from = p.events.length;
  p.send({ cmd: "send_files", convId, text: "", files: thirtyThree });
  const manyErr = await p.wait(e => e.ev === "transfer_failed", from);
  assert.match(manyErr.error, /Too many attachments/i);
  assert.equal(host.uploadStatuses.length, 0);
  assert.equal(host.uploads.length, 0);
  assert.equal(host.messages.length, 0);

  const oversizeMeta = { id: randomUUID(), name: "huge.bin", mime: "application/octet-stream", size: cap + 1 };
  from = p.events.length;
  p.send({ cmd: "fetch", attachment: oversizeMeta });
  const dlBigErr = await p.wait(e => e.ev === "transfer_failed" && e.attachmentId === oversizeMeta.id, from);
  assert.match(dlBigErr.error, /limit is/i);
  assert.equal(host.downloads.length, 0);

  const lyingAtt = { id: randomUUID(), name: "lie.bin", mime: "application/octet-stream", size: 0 };
  host.transferHooks.onDownload = (req, reply, next) => {
    if (req.attachmentId !== lyingAtt.id) return next();
    reply([{ kind: "chunk", data: { attachmentId: lyingAtt.id, index: 0, count: 3, data: Buffer.alloc(CHUNK_BYTES, 7).toString("base64") } }]);
  };
  from = p.events.length;
  p.send({ cmd: "fetch", attachment: lyingAtt });
  const lieErr = await p.wait(e => e.ev === "transfer_failed" && e.attachmentId === lyingAtt.id, from);
  assert.match(lieErr.error, /Chunk count/i);
  assert.equal(existsSync(join(dir, "attachments", lyingAtt.id, ".download.part")), false);
  assert.equal(existsSync(join(dir, "attachments", lyingAtt.id, "lie.bin")), false);
  host.transferHooks.onDownload = undefined;

  const thirtyThreeAtts = Array.from({ length: 33 }, (_, i) => ({
    id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
    name: `a${i}.txt`,
    mime: "text/plain",
    size: 1,
  }));
  const histConv = randomUUID();
  host.seed(histConv, [{ kind: "agent", id: randomUUID(), seq: 1, ts: 10, text: "capped history", attachments: thirtyThreeAtts }]);
  from = p.events.length;
  p.send({ cmd: "open", convId: histConv });
  await p.wait(e => e.ev === "history" && e.convId === histConv && e.items === 1, from);
  const histState = await pollTransfers(p, s => s.open?.convId === histConv && s.open?.items?.length === 1);
  assert.equal(histState.open.items[0].text, "capped history");
  assert.equal(histState.open.items[0].attachments.length, 32);
  assert.equal(histState.open.items[0].attachments[31].name, "a31.txt");
  assert.equal(histState.open.items[0].attachments.some((a: { name: string }) => a.name === "a32.txt"), false);

  const badReplyId = randomUUID();
  const fenceReplyId = randomUUID();
  from = p.events.length;
  host.sendRaw({ kind: "reply", data: { convId: histConv, messageId: badReplyId, text: "too many", ts: 20, attachments: thirtyThreeAtts } });
  host.sendRaw({ kind: "reply", data: { convId: histConv, messageId: fenceReplyId, text: "fence ok", ts: 21 } });
  await p.wait(e => e.ev === "reply" && e.messageId === fenceReplyId, from);
  assert.equal(p.events.slice(from).some(e => e.ev === "reply" && e.messageId === badReplyId), false);

  const tinyCapHost = await fakeHost({
    peer: { capabilities: ["devices", "invite", "unversioned-wire", "attachments", "resume"], mediaMaxBytes: 1024 },
  });
  t.after(() => tinyCapHost.stop());
  const pTiny = probe(join(work, "client-tiny"));
  t.after(() => pTiny.quit());
  pTiny.send({ cmd: "pair", link: await tinyCapHost.link() });
  await pTiny.wait(e => e.ev === "conn" && e.state === "Open");
  const overChunkAtt = { id: randomUUID(), name: "sneaky.bin", mime: "application/octet-stream", size: 0 };
  tinyCapHost.transferHooks.onDownload = (req, reply, next) => {
    if (req.attachmentId !== overChunkAtt.id) return next();
    reply([{ kind: "chunk", data: { attachmentId: overChunkAtt.id, index: 0, count: 1, data: Buffer.alloc(1025, 9).toString("base64") } }]);
  };
  from = pTiny.events.length;
  pTiny.send({ cmd: "fetch", attachment: overChunkAtt });
  const sneakyErr = await pTiny.wait(e => e.ev === "transfer_failed" && e.attachmentId === overChunkAtt.id, from);
  assert.match(sneakyErr.error, /limit is/i);
  assert.equal(existsSync(join(work, "client-tiny", "attachments", overChunkAtt.id, "sneaky.bin")), false);

  const strictHost = await fakeHost({
    peer: { capabilities: ["devices", "invite", "unversioned-wire", "attachments", "resume"] },
    transfers: { maxBytes: 1024 },
  });
  t.after(() => strictHost.stop());
  const pStrict = probe(join(work, "client-strict"));
  t.after(() => pStrict.quit());
  pStrict.send({ cmd: "pair", link: await strictHost.link() });
  await pStrict.wait(e => e.ev === "conn" && e.state === "Open");
  pStrict.send({ cmd: "new" });
  const { convId: strictConv } = await pStrict.wait(e => e.ev === "conv");
  const overHostPath = join(work, "over-host.bin");
  await writeFile(overHostPath, patternBytes(2048, 19));

  from = pStrict.events.length;
  pStrict.send({ cmd: "send_files", convId: strictConv, text: "keep text", files: [{ name: "over-host.bin", mime: "application/octet-stream", path: overHostPath }] });
  await pStrict.wait(e => e.ev === "transfer_failed", from);
  await pStrict.wait(e => e.ev === "mark" && e.convId === strictConv && e.mark === "delivered", from);
  assert.equal(strictHost.uploadStatuses.length, 1);
  assert.equal(strictHost.uploads.length, 0);
  assert.equal(strictHost.messages.length, 1);
  assert.equal(strictHost.messages[0]!.text, "keep text");
  assert.equal(strictHost.messages[0]!.attachments, undefined);

  from = pStrict.events.length;
  pStrict.send({ cmd: "send_files", convId: strictConv, text: "", files: [{ name: "over-host.bin", mime: "application/octet-stream", path: overHostPath }] });
  await pStrict.wait(e => e.ev === "transfer_failed", from);
  pStrict.send({ cmd: "send", convId: strictConv, text: "fence" });
  await pStrict.wait(e => e.ev === "mark" && e.convId === strictConv && e.mark === "delivered", from);
  assert.equal(strictHost.uploads.length, 0);
  assert.deepEqual(strictHost.messages.map(m => m.text), ["keep text", "fence"]);
});

async function setupUpload(t: TestContext, resume = true) {
  const work = await mkdtemp(join(tmpdir(), "yorozu-xfer-resume-up-"));
  const dir = join(work, "client");
  let host: Awaited<ReturnType<typeof fakeHost>> | undefined;
  let p: ReturnType<typeof probe> | undefined;
  t.after(async () => {
    try { await p?.quit(); }
    finally {
      try { await host?.stop(); }
      finally { await rm(work, { recursive: true, force: true }); }
    }
  });

  const capabilities = ["devices", "invite", "unversioned-wire", "attachments"];
  if (resume) capabilities.push("resume");
  host = await fakeHost({ peer: { capabilities } });
  p = probe(dir);
  p.send({ cmd: "pair", link: await host.link() });
  await p.wait(e => e.ev === "list");
  assert.ok(host.clientPeers[0]!.capabilities.includes("resume"));
  assert.ok(host.clientPeers[0]!.capabilities.includes("attachments"));
  p.send({ cmd: "new" });
  const { convId } = await p.wait(e => e.ev === "conv");
  return { work, dir, host, p, convId };
}

test("upload resume skips chunks already acknowledged before a drop", async t => {
  const { work, dir, host, p, convId } = await setupUpload(t);
  const payload = patternBytes(5 * CHUNK_BYTES + 4321, 37);
  const expectedHash = sha256(payload);
  const filePath = join(work, "resume-up.bin");
  await writeFile(filePath, payload);

  let statusCount = 0;
  let session2Start = 0;
  host.transferHooks.onUploadStatus = async (_query, _reply, next) => {
    statusCount++;
    if (statusCount === 2) {
      host.resetSpool();
      session2Start = host.uploads.length;
    }
    await next();
  };
  host.transferHooks.onUpload = async (upload, _reply, next) => {
    if (statusCount === 1 && upload.index >= 2) return;
    await next();
  };

  const from = p.events.length;
  p.send({ cmd: "send_files", convId, text: "resumed upload", files: [{ name: "resume-up.bin", mime: "application/octet-stream", path: filePath }] });

  const mid = await pollTransfers(p, s => s.transfers.length === 1 && s.transfers[0].doneChunks === 2);
  const attId = mid.transfers[0].attachmentId as string;

  const dropFrom = p.events.length;
  p.send({ cmd: "drop" });
  await p.wait(e => e.ev === "conn" && e.state === "Backoff", dropFrom);
  assert.equal(existsSync(join(dir, "attachments", attId, ".upload.json")), true);

  await p.wait(e => e.ev === "conn" && e.state === "Open", dropFrom);
  await p.wait(e => e.ev === "transfer_done" && e.attachmentId === attId && e.direction === "upload", from);
  await p.wait(e => e.ev === "mark" && e.convId === convId && e.mark === "delivered", from);

  const statusesForAtt = host.uploadStatuses.filter(s => s.attachmentId === attId);
  assert.equal(statusesForAtt.length, 2);
  const session2Indices = host.uploads.slice(session2Start).filter(u => u.attachmentId === attId).map(u => u.index);
  assert.deepEqual(session2Indices, [2, 3, 4, 5]);
  assert.equal(existsSync(join(dir, "attachments", attId, ".upload.json")), false);
  const stored = host.storedFiles.get(attId);
  assert.ok(stored);
  assert.equal(stored.bytes.length, payload.length);
  assert.equal(sha256(stored.bytes), expectedHash);
});

test("upload resume sends no chunks when the host already stored the file", async t => {
  const { work, host, p, convId } = await setupUpload(t);
  const doneShortBytes = patternBytes(CHUNK_BYTES + 55, 41);
  const doneShortPath = join(work, "short.bin");
  await writeFile(doneShortPath, doneShortBytes);
  let swallowFinalAck = true;
  let storedShortId: string | undefined;
  let dropAfterStore: Promise<void> | undefined;
  host.transferHooks.onUpload = async (upload, _reply, next) => {
    if (swallowFinalAck && upload.index === 1) {
      swallowFinalAck = false;
      storedShortId = upload.attachmentId;
      await next(() => {});
      dropAfterStore = host.close();
      return;
    }
    await next();
  };

  const from = p.events.length;
  p.send({ cmd: "send_files", convId, text: "done short circuit", files: [{ name: "short.bin", mime: "application/octet-stream", path: doneShortPath }] });
  await p.wait(e => e.ev === "conn" && e.state === "Joined", from);
  await dropAfterStore;
  assert.ok(storedShortId);
  assert.equal(sha256(host.storedFiles.get(storedShortId)!.bytes), sha256(doneShortBytes));
  const shortResumeStart = host.uploads.length;
  host.transferHooks.onUpload = undefined;
  await host.reconnect();
  await p.wait(e => e.ev === "transfer_done" && e.attachmentId === storedShortId && e.direction === "upload", from);
  await p.wait(e => e.ev === "mark" && e.convId === convId && e.mark === "delivered", from);
  assert.equal(host.uploads.slice(shortResumeStart).filter(u => u.attachmentId === storedShortId).length, 0);
});

test("upload retries from the start after a hash mismatch", async t => {
  const { work, host, p, convId } = await setupUpload(t);
  const mismatchBytes = patternBytes(CHUNK_BYTES + 88, 43);
  const mismatchPath = join(work, "mismatch.bin");
  await writeFile(mismatchPath, mismatchBytes);
  let injectMismatch = true;
  host.transferHooks.onUpload = async (upload, reply, next) => {
    if (injectMismatch && upload.index === 1) {
      injectMismatch = false;
      await host.dropSpool(upload.attachmentId);
      reply([{ kind: "error", data: { code: "hash_mismatch", message: "corrupted", attachmentId: upload.attachmentId } }]);
      return;
    }
    await next();
  };
  const from = p.events.length;
  p.send({ cmd: "send_files", convId, text: "retry hash", files: [{ name: "mismatch.bin", mime: "application/octet-stream", path: mismatchPath }] });
  const mismatchDone = await p.wait(e => e.ev === "transfer_done" && e.direction === "upload", from);
  await p.wait(e => e.ev === "mark" && e.convId === convId && e.mark === "delivered", from);
  const mismatchStored = host.storedFiles.get(mismatchDone.attachmentId);
  assert.ok(mismatchStored);
  assert.equal(sha256(mismatchStored.bytes), sha256(mismatchBytes));
  assert.equal(host.uploads.filter(u => u.attachmentId === mismatchDone.attachmentId).length, 4);
});

test("upload resume sends only the missing chunks across a gap", async t => {
  const { work, host, p, convId } = await setupUpload(t);
  const gapBytes = patternBytes(5 * CHUNK_BYTES + 2222, 73);
  const gapPath = join(work, "gap-up.bin");
  await writeFile(gapPath, gapBytes);
  let gapStatusCount = 0;
  let gapResumeStart = 0;
  let gapId: string | undefined;
  host.transferHooks.onUploadStatus = async (query, _reply, next) => {
    gapId = query.attachmentId;
    gapStatusCount++;
    if (gapStatusCount === 2) {
      host.resetSpool();
      gapResumeStart = host.uploads.length;
    }
    await next();
  };
  host.transferHooks.onUpload = async (upload, _reply, next) => {
    if (gapStatusCount === 1 && upload.index !== 0 && upload.index !== 2) return;
    await next();
  };
  const from = p.events.length;
  p.send({ cmd: "send_files", convId, text: "gap resume", files: [{ name: "gap-up.bin", mime: "application/octet-stream", path: gapPath }] });
  await pollTransfers(p, s => gapId !== undefined && s.transfers.some((v: any) => v.attachmentId === gapId && v.doneChunks === 2));
  const gapDropFrom = p.events.length;
  p.send({ cmd: "drop" });
  await p.wait(e => e.ev === "conn" && e.state === "Open", gapDropFrom);
  await p.wait(e => e.ev === "transfer_done" && e.attachmentId === gapId && e.direction === "upload", from);
  await p.wait(e => e.ev === "mark" && e.convId === convId && e.mark === "delivered", gapDropFrom);
  assert.deepEqual(
    host.uploads.slice(gapResumeStart).filter(u => u.attachmentId === gapId).map(u => u.index),
    [1, 3, 4, 5],
  );
  assert.equal(sha256(host.storedFiles.get(gapId!)!.bytes), sha256(gapBytes));
});

test("upload resume resends the last chunk when the host holds every index", async t => {
  const { work, host, p, convId } = await setupUpload(t);
  const allHeldBytes = patternBytes(2 * CHUNK_BYTES + 17, 79);
  const allHeldPath = join(work, "all-held.bin");
  await writeFile(allHeldPath, allHeldBytes);
  let allHeldId: string | undefined;
  let allHeldStart = 0;
  host.transferHooks.onUploadStatus = async (query, reply) => {
    allHeldId = query.attachmentId;
    allHeldStart = host.uploads.length;
    reply([{ kind: "upload_state", data: { attachmentId: query.attachmentId, done: false, have: [[0, 3]] } }]);
  };
  host.transferHooks.onUpload = async (upload, reply) => {
    reply([{ kind: "upload_ack", data: { attachmentId: upload.attachmentId, index: upload.index, done: true } }]);
  };
  const from = p.events.length;
  p.send({ cmd: "send_files", convId, text: "all held", files: [{ name: "all-held.bin", mime: "application/octet-stream", path: allHeldPath }] });
  await p.wait(e => e.ev === "transfer_done" && e.attachmentId === allHeldId && e.direction === "upload", from);
  await p.wait(e => e.ev === "mark" && e.convId === convId && e.mark === "delivered", from);
  assert.deepEqual(
    host.uploads.slice(allHeldStart).filter(u => u.attachmentId === allHeldId).map(u => u.index),
    [2],
  );
});

test("upload resume preserves the completed file while finishing the second one", async t => {
  const { work, host, p, convId } = await setupUpload(t);
  const batchA = patternBytes(CHUNK_BYTES + 11, 89);
  const batchB = patternBytes(3 * CHUNK_BYTES + 29, 97);
  const batchAPath = join(work, "batch-a.bin");
  const batchBPath = join(work, "batch-b.bin");
  await writeFile(batchAPath, batchA);
  await writeFile(batchBPath, batchB);
  const batchStatusCounts = new Map<string, number>();
  let batchBId: string | undefined;
  let batchResumeStart = 0;
  host.transferHooks.onUploadStatus = async (query, _reply, next) => {
    const seen = (batchStatusCounts.get(query.attachmentId) ?? 0) + 1;
    batchStatusCounts.set(query.attachmentId, seen);
    if (query.size === batchB.length) batchBId = query.attachmentId;
    if (query.attachmentId === batchBId && seen === 2) {
      host.resetSpool();
      batchResumeStart = host.uploads.length;
    }
    await next();
  };
  host.transferHooks.onUpload = async (upload, _reply, next) => {
    if (upload.attachmentId === batchBId && (batchStatusCounts.get(batchBId) ?? 0) === 1 && upload.index >= 2) return;
    await next();
  };
  const from = p.events.length;
  p.send({
    cmd: "send_files",
    convId,
    text: "two-file resume",
    files: [
      { name: "batch-a.bin", mime: "application/octet-stream", path: batchAPath },
      { name: "batch-b.bin", mime: "application/octet-stream", path: batchBPath },
    ],
  });
  const doneA = await p.wait(e => e.ev === "transfer_done" && e.direction === "upload", from);
  await pollTransfers(p, s => batchBId !== undefined && s.transfers.some((v: any) => v.attachmentId === batchBId && v.doneChunks === 2));
  const hostCloseFrom = p.events.length;
  await host.close();
  await p.wait(e => e.ev === "conn" && e.state === "Joined", hostCloseFrom);
  await host.reconnect();
  await p.wait(e => e.ev === "transfer_done" && e.attachmentId === batchBId && e.direction === "upload", hostCloseFrom);
  await p.wait(e => e.ev === "mark" && e.convId === convId && e.mark === "delivered", hostCloseFrom);
  assert.equal(host.uploads.slice(batchResumeStart).filter(u => u.attachmentId === doneA.attachmentId).length, 0);
  assert.deepEqual(
    host.uploads.slice(batchResumeStart).filter(u => u.attachmentId === batchBId).map(u => u.index),
    [2, 3],
  );
  const batchMsg = host.messages.find(m => m.convId === convId && m.text === "two-file resume");
  assert.ok(batchMsg);
  assert.deepEqual(batchMsg.attachments?.map(a => a.id), [doneA.attachmentId, batchBId]);
  assert.equal(sha256(host.storedFiles.get(doneA.attachmentId)!.bytes), sha256(batchA));
  assert.equal(sha256(host.storedFiles.get(batchBId!)!.bytes), sha256(batchB));
});

test("upload restarts from chunk zero when the host does not support resume", async t => {
  const { work, host, p, convId } = await setupUpload(t, false);
  const legacyBytes = patternBytes(3 * CHUNK_BYTES + 19, 101);
  const legacyPath = join(work, "legacy-drop.bin");
  await writeFile(legacyPath, legacyBytes);
  let legacyDropActive = true;
  let legacyId: string | undefined;
  host.transferHooks.onUpload = async (upload, _reply, next) => {
    legacyId = upload.attachmentId;
    if (legacyDropActive && upload.index >= 2) return;
    await next();
  };
  const legacyFrom = p.events.length;
  p.send({ cmd: "send_files", convId, text: "restart from zero", files: [{ name: "legacy-drop.bin", mime: "application/octet-stream", path: legacyPath }] });
  await pollTransfers(p, s => legacyId !== undefined && s.transfers.some((v: any) => v.attachmentId === legacyId && v.doneChunks === 2));
  const legacyCloseFrom = p.events.length;
  await host.close();
  await p.wait(e => e.ev === "conn" && e.state === "Joined", legacyCloseFrom);
  legacyDropActive = false;
  const legacyResumeStart = host.uploads.length;
  await host.reconnect();
  await p.wait(e => e.ev === "transfer_done" && e.attachmentId === legacyId && e.direction === "upload", legacyFrom);
  assert.equal(host.uploadStatuses.length, 0);
  assert.deepEqual(
    host.uploads.slice(legacyResumeStart).filter(u => u.attachmentId === legacyId).map(u => u.index),
    [0, 1, 2, 3],
  );
  assert.ok(host.uploads.every(u => u.sha256 === undefined));
  assert.equal(sha256(host.storedFiles.get(legacyId!)!.bytes), sha256(legacyBytes));
});

test("interrupted download resume: connection drop and process relaunch skip received chunks and match original hash", async t => {
  const work = await mkdtemp(join(tmpdir(), "yorozu-xfer-resume-dl-"));
  t.after(() => rm(work, { recursive: true, force: true }));

  const host = await fakeHost({ peer: { capabilities: ["devices", "invite", "unversioned-wire", "attachments", "resume"] } });
  t.after(() => host.stop());
  const dir = join(work, "client");
  const p = probe(dir);
  t.after(() => p.quit());
  p.send({ cmd: "pair", link: await host.link() });
  await p.wait(e => e.ev === "list");
  assert.ok(host.clientPeers[0]!.capabilities.includes("resume"));
  assert.ok(host.clientPeers[0]!.capabilities.includes("attachments"));

  const payload = patternBytes(5 * CHUNK_BYTES + 4321, 59);
  const expectedHash = sha256(payload);
  const att = host.stageOutbound({ name: "resume-dl.bin", mime: "application/octet-stream", bytes: payload });

  let holdTail = true;
  host.transferHooks.onDownload = async (req, _reply, next) => {
    if (holdTail && req.attachmentId === att.id && req.index >= 2) return;
    await next();
  };

  let from = p.events.length;
  p.send({ cmd: "fetch", attachment: att });
  await pollTransfers(p, s => s.transfers.some((v: any) => v.attachmentId === att.id && v.doneChunks === 2));

  const dropFrom = p.events.length;
  await host.close();
  await p.wait(e => e.ev === "conn" && e.state === "Joined", dropFrom);
  await pollTransfers(p, s => s.transfers.some((v: any) => v.attachmentId === att.id && v.status.state === "paused"));
  assert.equal(existsSync(join(dir, "attachments", att.id, ".download.json")), true);
  assert.equal(existsSync(join(dir, "attachments", att.id, ".download.part")), true);

  holdTail = false;
  const session2Start = host.downloads.length;
  await host.reconnect();
  const dlDone = await p.wait(e => e.ev === "transfer_done" && e.attachmentId === att.id && e.direction === "download", from);

  const session2Indices = host.downloads.slice(session2Start).filter(d => d.attachmentId === att.id).map(d => d.index);
  assert.deepEqual(session2Indices, [2, 3, 4, 5]);
  assert.equal(existsSync(join(dir, "attachments", att.id, ".download.json")), false);
  assert.equal(existsSync(join(dir, "attachments", att.id, ".download.part")), false);
  const received = await readFile(dlDone.path);
  assert.equal(received.length, payload.length);
  assert.equal(sha256(received), expectedHash);

  const relaunchBytes = patternBytes(4 * CHUNK_BYTES + 123, 67);
  const relaunchAtt = host.stageOutbound({ name: "relaunch-dl.bin", mime: "application/octet-stream", bytes: relaunchBytes });
  let holdRelaunch = true;
  host.transferHooks.onDownload = async (req, _reply, next) => {
    if (holdRelaunch && req.attachmentId === relaunchAtt.id && req.index >= 2) return;
    await next();
  };
  p.send({ cmd: "fetch", attachment: relaunchAtt });
  await pollTransfers(p, s => s.transfers.some((v: any) => v.attachmentId === relaunchAtt.id && v.doneChunks === 2));
  const closeFrom = p.events.length;
  await host.close();
  await p.wait(e => e.ev === "conn" && e.state === "Joined", closeFrom);
  await pollTransfers(p, s => s.transfers.some((v: any) => v.attachmentId === relaunchAtt.id && v.status.state === "paused"));
  await p.quit();

  holdRelaunch = false;
  const relaunchStart = host.downloads.length;
  await host.reconnect();
  const p2 = probe(dir);
  t.after(() => p2.quit());
  await p2.wait(e => e.ev === "conn" && e.state === "Open");
  p2.send({ cmd: "fetch", attachment: relaunchAtt });
  const relaunchDone = await p2.wait(e => e.ev === "transfer_done" && e.attachmentId === relaunchAtt.id && e.direction === "download");
  const relaunchIndices = host.downloads.slice(relaunchStart).filter(d => d.attachmentId === relaunchAtt.id).map(d => d.index);
  assert.deepEqual(relaunchIndices, [2, 3, 4]);
  const relaunchReceived = await readFile(relaunchDone.path);
  assert.equal(relaunchReceived.length, relaunchBytes.length);
  assert.equal(sha256(relaunchReceived), sha256(relaunchBytes));

  const oooBytes = patternBytes(5 * CHUNK_BYTES + 321, 83);
  const oooAtt = host.stageOutbound({ name: "ooo-dl.bin", mime: "application/octet-stream", bytes: oooBytes });
  let holdOoo = true;
  host.transferHooks.onDownload = async (req, _reply, next) => {
    if (holdOoo && req.attachmentId === oooAtt.id && (req.index === 1 || req.index >= 3)) return;
    await next();
  };
  const oooFrom = p2.events.length;
  p2.send({ cmd: "fetch", attachment: oooAtt });
  await pollTransfers(p2, s => s.transfers.some((v: any) => v.attachmentId === oooAtt.id && v.doneChunks === 2));
  const oooCloseFrom = p2.events.length;
  await host.close();
  await p2.wait(e => e.ev === "conn" && e.state === "Joined", oooCloseFrom);
  await pollTransfers(p2, s => s.transfers.some((v: any) => v.attachmentId === oooAtt.id && v.status.state === "paused"));
  const oooLedger = JSON.parse(await readFile(join(dir, "attachments", oooAtt.id, ".download.json"), "utf8"));
  assert.deepEqual(oooLedger.have, [[0, 1], [2, 3]]);

  holdOoo = false;
  const oooResumeStart = host.downloads.length;
  await host.reconnect();
  const oooDone = await p2.wait(e => e.ev === "transfer_done" && e.attachmentId === oooAtt.id && e.direction === "download", oooFrom);
  assert.deepEqual(
    host.downloads.slice(oooResumeStart).filter(d => d.attachmentId === oooAtt.id).map(d => d.index),
    [1, 3, 4, 5],
  );
  const oooReceived = await readFile(oooDone.path);
  assert.equal(oooReceived.length, oooBytes.length);
  assert.equal(sha256(oooReceived), sha256(oooBytes));
});

test("old host without attachments capability sees no transfer traffic", async t => {
  const work = await mkdtemp(join(tmpdir(), "yorozu-xfer-old-"));
  t.after(() => rm(work, { recursive: true, force: true }));

  const host = await fakeHost({ peer: { capabilities: ["devices", "invite", "unversioned-wire"] } });
  t.after(() => host.stop());
  const dir = join(work, "client");
  const p = probe(dir);
  t.after(() => p.quit());
  p.send({ cmd: "pair", link: await host.link() });
  await p.wait(e => e.ev === "list");
  assert.ok(host.clientPeers[0]!.capabilities.includes("resume"));
  assert.ok(host.clientPeers[0]!.capabilities.includes("attachments"));
  const state = await pollTransfers(p, s => s.attachmentsAvailable === false);
  assert.equal(state.attachmentsAvailable, false);

  const filePath = join(work, "note.txt");
  await writeFile(filePath, "hello");
  p.send({ cmd: "new" });
  const { convId } = await p.wait(e => e.ev === "conv");

  let from = p.events.length;
  p.send({ cmd: "send_files", convId, text: "with attachment", files: [{ name: "note.txt", mime: "text/plain", path: filePath }] });
  const upErr = await p.wait(e => e.ev === "transfer_failed", from);
  assert.match(upErr.error, /not supported/i);

  const fakeAtt = { id: randomUUID(), name: "old.bin", mime: "application/octet-stream", size: 10 };
  from = p.events.length;
  p.send({ cmd: "fetch", attachment: fakeAtt });
  const dlErr = await p.wait(e => e.ev === "transfer_failed" && e.attachmentId === fakeAtt.id, from);
  assert.match(dlErr.error, /not supported/i);

  from = p.events.length;
  p.send({ cmd: "send", convId, text: "plain fence" });
  await p.wait(e => e.ev === "mark" && e.convId === convId && e.mark === "delivered", from);
  assert.equal(host.uploadStatuses.length, 0);
  assert.equal(host.uploads.length, 0);
  assert.equal(host.downloads.length, 0);

  const closeFrom = p.events.length;
  await host.close();
  await p.wait(e => e.ev === "conn" && e.state === "Joined", closeFrom);
  await p.quit();

  const restarted = probe(dir);
  t.after(() => restarted.quit());
  await restarted.wait(e => e.ev === "conn" && e.state === "Joined");
  restarted.send({ cmd: "send_files", convId, text: "offline text fallback", files: [{ name: "note.txt", mime: "text/plain", path: filePath }] });
  await pollTransfers(restarted, s => s.transfers.length === 1 && s.transfers[0].status.state === "queued");

  const reopenFrom = restarted.events.length;
  await host.reconnect();
  await restarted.wait(e => e.ev === "conn" && e.state === "Open", reopenFrom);
  await restarted.wait(e => e.ev === "transfer_failed", reopenFrom);
  await restarted.wait(e => e.ev === "mark" && e.convId === convId && e.mark === "delivered", reopenFrom);

  assert.equal(host.uploadStatuses.length, 0);
  assert.equal(host.uploads.length, 0);
  assert.equal(host.downloads.length, 0);
  assert.deepEqual(host.messages.map(m => ({ text: m.text, attachments: m.attachments })), [
    { text: "plain fence", attachments: undefined },
    { text: "offline text fallback", attachments: undefined },
  ]);
});
