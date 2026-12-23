import assert from "node:assert/strict";
import test from "node:test";
import { MESSAGE_LIMIT } from "../src/screens/automation.ts";
import { createTranslator } from "../src/i18n/core.ts";
import {
  DEFAULT_MAX_BYTES,
  MAX_ATTACHMENTS,
  activeUploadTransfers,
  attachmentDisplayState,
  attachmentLabels,
  bytesToBase64,
  composerAttachmentState,
  extractPastedFiles,
  formatBytes,
  formatTooLarge,
  formatTooMany,
  formatUnreadable,
  mergeStagedAttachments,
  pastedImageLabel,
  pastedFileName,
  removeStagedAttachment,
  submitComposerMessage,
  updateComposerDraft,
  uploadChipStatus,
  type ComposerDraftMemory,
} from "../src/components/attachmentsModel.ts";

const en = createTranslator("en");
const enLabels = attachmentLabels(en);

const staged = (id: string, overrides: Partial<{ name: string; mime: string; size: number; isImage: boolean }> = {}) => ({
  id,
  name: overrides.name ?? `${id}.txt`,
  mime: overrides.mime ?? "text/plain",
  size: overrides.size ?? 128,
  isImage: overrides.isImage ?? false,
});

test("formatBytes uses binary units matching the contract", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(-5), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1024), "1 KB");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(1024 * 1024), "1 MB");
  assert.equal(formatBytes(DEFAULT_MAX_BYTES), "128 MB");
  assert.equal(formatBytes(1024 * 1024 * 1024), "1 GB");
});

test("mergeStagedAttachments enforces size limits, count caps, deduplication and keeps valid files", () => {
  const existing = [staged("a", { size: 50 })];
  const incoming = [
    staged("a", { size: 50 }),
    staged("b", { name: "ok.png", mime: "image/png", size: 80, isImage: true }),
    staged("big", { name: "movie.mov", size: 500 }),
    staged("c", { size: 10 }),
  ];
  const res = mergeStagedAttachments(existing, incoming, ["Couldn’t read “folder”."], 200, 2);
  assert.deepEqual(res.attachments.map(a => a.id), ["a", "b"]);
  assert.deepEqual(res.droppedIds, ["big", "c"]);
  assert.equal(
    res.error,
    [
      "Couldn’t read “folder”.",
      formatTooLarge("movie.mov", 500, 200),
      formatTooMany(2),
    ].join("\n"),
  );
  assert.deepEqual(removeStagedAttachment(res.attachments, "a").map(a => a.id), ["b"]);
});

test("composerAttachmentState enforces text, count, size and host-capability limits", () => {
  const emptyState = composerAttachmentState("   ", undefined, [], DEFAULT_MAX_BYTES, true, enLabels);
  assert.equal(emptyState.empty, true);
  assert.equal(emptyState.canSend, false);
  assert.equal(emptyState.limitMessage, undefined);

  const fileOnly = composerAttachmentState("   ", undefined, [staged("f1")], DEFAULT_MAX_BYTES, true, enLabels);
  assert.equal(fileOnly.empty, false);
  assert.equal(fileOnly.canSend, true);
  assert.equal(fileOnly.limitMessage, undefined);

  const unsupported = composerAttachmentState("", undefined, [staged("f1")], DEFAULT_MAX_BYTES, false, enLabels);
  assert.equal(unsupported.unsupported, true);
  assert.equal(unsupported.canSend, false);
  assert.equal(unsupported.limitMessage, enLabels.attachmentsUnsupported);

  const many = Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, i) => staged(`f${i}`));
  const tooMany = composerAttachmentState("", undefined, many, DEFAULT_MAX_BYTES, true, enLabels);
  assert.equal(tooMany.tooMany, true);
  assert.equal(tooMany.canSend, false);
  assert.equal(tooMany.limitMessage, enLabels.tooManyAttachments);

  const shrunkLimit = composerAttachmentState("", undefined, [staged("big", { name: "pack.zip", size: 2048 })], 1024, true, enLabels);
  assert.equal(shrunkLimit.oversized.length, 1);
  assert.equal(shrunkLimit.canSend, false);
  assert.equal(shrunkLimit.limitMessage, "“pack.zip” is 2 KB. Yorozu sends files up to 1 KB.");

  const tooLong = composerAttachmentState("a".repeat(MESSAGE_LIMIT + 1), undefined, [staged("f1")], DEFAULT_MAX_BYTES, true, enLabels);
  assert.equal(tooLong.tooLong, true);
  assert.equal(tooLong.canSend, false);
  assert.equal(tooLong.limitMessage, enLabels.tooLong);
});

test("activeUploadTransfers filters snapshot transfers by conversation and formats upload progress", () => {
  const transfers = [
    { attachmentId: "u1", convId: "current-chat", name: "a.pdf", mime: "application/pdf", size: 2048, direction: "upload" as const, status: { state: "queued" as const }, doneChunks: 0, totalChunks: 2, progress: 0 },
    { attachmentId: "u2", convId: "current-chat", name: "b.png", mime: "image/png", size: 4096, direction: "upload" as const, status: { state: "transferring" as const }, doneChunks: 1, totalChunks: 2, progress: 0.5 },
    { attachmentId: "u3", convId: "current-chat", name: "c.bin", mime: "application/octet-stream", size: 1024, direction: "upload" as const, status: { state: "paused" as const }, doneChunks: 1, totalChunks: 4, progress: 0.25 },
    { attachmentId: "u4", convId: "current-chat", name: "d.txt", mime: "text/plain", size: 10, direction: "upload" as const, status: { state: "completed" as const }, doneChunks: 1, totalChunks: 1, progress: 1 },
    { attachmentId: "u5", convId: "current-chat", name: "e.zip", mime: "application/zip", size: 999, direction: "upload" as const, status: { state: "failed" as const, reason: "Too large" }, doneChunks: 0, totalChunks: 1, progress: 0 },
    { attachmentId: "u6", convId: "current-chat", name: "f.zip", mime: "application/zip", size: 999, direction: "upload" as const, status: { state: "failed" as const, reason: "Gone" }, doneChunks: 0, totalChunks: 1, progress: 0 },
    { attachmentId: "d1", name: "in.pdf", mime: "application/pdf", size: 500, direction: "download" as const, status: { state: "transferring" as const }, doneChunks: 0, totalChunks: 1, progress: 0.2 },
  ];
  transfers.push(
    { ...transfers[0], attachmentId: "other", convId: "other-chat" },
    { ...transfers[0], attachmentId: "unscoped", convId: undefined },
  );
  const active = activeUploadTransfers(transfers, new Set(["u6"]), "current-chat");
  assert.deepEqual(active.map(t => t.attachmentId), ["u1", "u2", "u3", "u5"]);
  assert.equal(uploadChipStatus(active[0], enLabels), "2 KB · Queued");
  assert.equal(uploadChipStatus(active[1], enLabels), "4 KB · Transferring… 50%");
  assert.equal(uploadChipStatus(active[2], enLabels), "1 KB · Paused 25%");
  assert.equal(uploadChipStatus(active[3], enLabels), "Not sent: Too large");
});

test("attachmentDisplayState covers remote, transferring, failed, unsupported and local attachments", () => {
  const att = { id: "11111111-1111-4111-8111-111111111111", name: "report.pdf", mime: "application/pdf", size: 3072 };

  const remote = attachmentDisplayState(att, undefined, false, true, enLabels);
  assert.equal(remote.kind, "remote");
  assert.equal(remote.detail, "3 KB · Click to download");
  assert.equal(remote.canDownload, true);
  assert.equal(remote.canSaveAs, true);
  assert.equal(remote.canOpen, false);

  const unsupported = attachmentDisplayState(att, undefined, false, false, enLabels);
  assert.equal(unsupported.detail, `3 KB · ${enLabels.attachmentsUnsupported}`);
  assert.equal(unsupported.canDownload, false);
  assert.equal(unsupported.canSaveAs, false);

  const local = attachmentDisplayState(att, undefined, true, false, enLabels);
  assert.equal(local.kind, "local");
  assert.equal(local.detail, "3 KB");
  assert.equal(local.canOpen, true);
  assert.equal(local.canSaveAs, true);

  const moving = attachmentDisplayState(
    att,
    { attachmentId: att.id, name: att.name, mime: att.mime, size: att.size, direction: "download", status: { state: "transferring" }, doneChunks: 1, totalChunks: 2, progress: 0.5 },
    false,
    true,
    enLabels,
  );
  assert.equal(moving.kind, "transferring");
  assert.equal(moving.detail, "3 KB · Transferring… 50%");
  assert.equal(moving.canOpen, false);

  const failed = attachmentDisplayState(
    att,
    { attachmentId: att.id, name: att.name, mime: att.mime, size: att.size, direction: "download", status: { state: "failed", reason: "Not found." }, doneChunks: 0, totalChunks: 1, progress: 0 },
    false,
    true,
    enLabels,
  );
  assert.equal(failed.kind, "failed");
  assert.equal(failed.detail, "3 KB · Not found. Click to try again.");
  assert.equal(failed.canDownload, true);
});

test("a paused download offers a retry only when attachment transfers are supported", () => {
  const att = { id: "file", name: "report.txt", mime: "text/plain", size: 3072 };
  const paused = {
    attachmentId: att.id, name: att.name, mime: att.mime, size: att.size,
    direction: "download", status: { state: "paused" }, doneChunks: 1, totalChunks: 2, progress: 0.5,
  } as const;
  const ready = attachmentDisplayState(att, paused, false, true, enLabels);
  assert.equal(ready.canDownload, true);
  assert.equal(ready.canOpen, false);
  assert.equal(ready.detail, "3 KB · Paused 50% · Click to try again.");
  const unsupported = attachmentDisplayState(att, paused, false, false, enLabels);
  assert.equal(unsupported.canDownload, false);
  assert.equal(unsupported.canSaveAs, false);
});

test("a completed download with known missing local bytes offers download again, not Open", () => {
  const att = { id: "file", name: "report.pdf", mime: "application/pdf", size: 3072 };
  const completed = {
    attachmentId: att.id, name: att.name, mime: att.mime, size: att.size,
    direction: "download", status: { state: "completed" }, doneChunks: 1, totalChunks: 1, progress: 1,
  } as const;
  for (const local of [undefined, true]) {
    assert.equal(attachmentDisplayState(att, completed, local, false).canOpen, true);
  }
  const missing = attachmentDisplayState(att, completed, false, true);
  assert.equal(missing.canOpen, false);
  assert.equal(missing.canDownload, true);
  assert.equal(missing.canSaveAs, true);
  const unsupported = attachmentDisplayState(att, completed, false, false);
  assert.equal(unsupported.canOpen, false);
  assert.equal(unsupported.canSaveAs, false);
});

test("extractPastedFiles accepts files from either clipboard list and keeps styled text as text", () => {
  const pdf = { name: "report.pdf", type: "application/pdf", size: 42 };
  assert.deepEqual(extractPastedFiles({ files: [pdf] }), [pdf]);
  assert.deepEqual(extractPastedFiles({ items: [{ kind: "file", getAsFile: () => pdf }] }), [pdf]);
  const png = { name: "image.png", type: "image/png", size: 120 };
  const screenshot = extractPastedFiles({
    items: [{ kind: "file", type: "image/png", getAsFile: () => png }],
    types: ["Files"],
    getData: () => "",
  });
  assert.deepEqual(screenshot, [png]);

  const browserImg = extractPastedFiles({
    items: [{ kind: "file", type: "image/png", getAsFile: () => png }],
    types: ["text/html", "Files"],
    getData: fmt => (fmt === "text/html" ? "<img src=x>" : ""),
  });
  assert.deepEqual(browserImg, [png]);

  const finderImg = { name: "cat.png", type: "image/png", size: 400 };
  const finderCopy = extractPastedFiles({
    items: [{ kind: "file", type: "image/png", getAsFile: () => finderImg }],
    types: ["text/plain", "Files"],
    getData: fmt => (fmt === "text/plain" ? "cat.png" : ""),
  });
  assert.deepEqual(finderCopy, [finderImg]);

  const styledText = extractPastedFiles({
    items: [
      { kind: "string", type: "text/plain", getAsFile: () => null },
      { kind: "file", type: "image/png", getAsFile: () => png },
    ],
    types: ["text/plain", "text/html", "Files"],
    getData: fmt => (fmt === "text/plain" ? "Hello styled world" : "<b>Hello styled world</b>"),
  });
  assert.deepEqual(styledText, []);
});

test("pastedFileName and bytesToBase64 handle anonymous and large binary payloads", () => {
  assert.equal(pastedFileName({ name: "image.png", type: "image/png" }, 0, 1), "Pasted image.png");
  assert.equal(pastedFileName({ name: "", type: "image/jpeg" }, 1, 2), "Pasted image 2.jpg");
  assert.equal(pastedFileName({ name: "diagram.webp", type: "image/webp" }, 0, 1), "diagram.webp");

  const payload = new Uint8Array(70_000);
  for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
  const encoded = bytesToBase64(payload);
  assert.equal(Buffer.from(encoded, "base64").length, payload.length);
  assert.equal(Buffer.from(encoded, "base64")[69_999], payload[69_999]);
});

test("attachment labels and formatters translate in Japanese and fall back to English for desktop-only strings", () => {
  const ja = createTranslator("ja");
  const jaLabels = attachmentLabels(ja);
  assert.notEqual(jaLabels.pastedImage, enLabels.pastedImage);
  const wireName = pastedFileName({ name: "", type: "image/png" }, 0, 1);
  assert.equal(wireName, "Pasted image.png");
  assert.equal(pastedImageLabel(wireName, jaLabels.pastedImage), `${ja("Pasted image")}.png`);
  assert.equal(pastedImageLabel("Pasted image 2.jpg", jaLabels.pastedImage), `${ja("Pasted image")} 2.jpg`);
  assert.equal(pastedImageLabel("Pasted image notes.txt", jaLabels.pastedImage), "Pasted image notes.txt");
  assert.equal(pastedImageLabel("diagram.webp", jaLabels.pastedImage), "diagram.webp");
  assert.equal(pastedImageLabel(wireName, enLabels.pastedImage), wireName);
  assert.equal(formatTooLarge("pack.zip", 2048, 1024, ja), ja("“%@” is %@. Yorozu sends files up to %@.", "pack.zip", "2 KB", "1 KB"));
  assert.notEqual(formatTooLarge("pack.zip", 2048, 1024, ja), formatTooLarge("pack.zip", 2048, 1024, en));
  assert.equal(formatTooMany(32, ja), ja("A message can carry up to %lld attachments.", 32));
  assert.equal(formatUnreadable("note.txt", ja), ja("Couldn’t read “%@”.", "note.txt"));
  assert.equal(
    uploadChipStatus(
      { attachmentId: "u", name: "a.pdf", mime: "application/pdf", size: 2048, direction: "upload", status: { state: "transferring" }, doneChunks: 0, totalChunks: 2, progress: 0 },
      jaLabels,
    ),
    ja("%@ · Transferring…", "2 KB"),
  );
  assert.equal(
    uploadChipStatus(
      { attachmentId: "u", name: "a.pdf", mime: "application/pdf", size: 2048, direction: "upload", status: { state: "failed", reason: "Too large" }, doneChunks: 0, totalChunks: 1, progress: 0 },
      jaLabels,
    ),
    ja("Not sent: %@", "Too large"),
  );
  assert.equal(
    uploadChipStatus(
      { attachmentId: "u", name: "a.pdf", mime: "application/pdf", size: 2048, direction: "upload", status: { state: "queued" }, doneChunks: 0, totalChunks: 1, progress: 0 },
      jaLabels,
    ),
    "2 KB · Queued",
  );
  assert.equal(jaLabels.attachmentsUnsupported, "Attachments are not supported by this host.");
});

test("submitComposerMessage sends attachments, keeps mid-send additions and recovers on failure", async () => {
  const memory: ComposerDraftMemory = { draft: "", attachments: [staged("one")] };
  const sent: Array<{ text: string; ids: string[] }> = [];
  let finish!: () => void;
  const task = submitComposerMessage(
    memory,
    DEFAULT_MAX_BYTES,
    true,
    async () => { throw new Error("should not call text-only"); },
    (text, ids) => {
      sent.push({ text, ids });
      return new Promise<void>(resolve => { finish = resolve; });
    },
  );
  assert.ok(task);
  assert.equal(memory.sending, true);
  assert.equal(
    submitComposerMessage(memory, DEFAULT_MAX_BYTES, true, async () => {}, async () => {}),
    undefined,
  );

  updateComposerDraft(memory, { attachments: [...(memory.attachments ?? []), staged("two")] });
  finish();
  await task;
  assert.deepEqual(sent, [{ text: "", ids: ["one"] }]);
  assert.equal(memory.sending, false);
  assert.deepEqual(memory.attachments?.map(a => a.id), ["two"]);

  await assert.rejects(
    submitComposerMessage(
      memory,
      DEFAULT_MAX_BYTES,
      true,
      async () => {},
      async () => { throw new Error("quitting"); },
    )!,
  );
  assert.equal(memory.sending, false);
  assert.deepEqual(memory.attachments?.map(a => a.id), ["two"]);
});
