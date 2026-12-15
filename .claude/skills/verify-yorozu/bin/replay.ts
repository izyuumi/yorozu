import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { fakeHost } from "../../../../apps/windows/conformance/host/fake-host.ts";
import type { Request } from "../../../../plugins/openclaw-yorozu/src/hub.ts";
import type { ConvPatch, Event, Message, PeerInfo, Reaction, Reactions, Reply } from "../../../../plugins/openclaw-yorozu/src/envelope.ts";

const directory = join(import.meta.dirname, "../../../../testdata/chat-turn");
const sessionReopen = "session-reopens-without-host-frames";
const typingTargets = new Map([[27, 28_000], [29, 29_000]]);
export const renameArchive = "rename-archive-round-trip";
export const reactionBothWays = "reaction-both-ways";
export const replyWithAttachment = "reply-with-attachment";
export const attachmentMissing = "attachment-missing";
export const reportBytes = Buffer.from("Synthetic report for the Yorozu uploader.\n");
const v2Runnable = [attachmentMissing, renameArchive, reactionBothWays, replyWithAttachment];

const v2Skips = ["delete-survives-stale-list-and-reply"];

export function traceIds(dir = directory) {
  const runnable: string[] = [];
  const skipped: string[] = [];
  for (const name of readdirSync(dir).filter(name => name.endsWith(".json")).sort()) {
    const id = name.slice(0, -5);
    const trace = JSON.parse(readFileSync(join(dir, name), "utf8"));
    assert.equal(trace.id, id, "Invalid trace " + id);
    assert(trace.version === 1 || trace.version === 2, "Unknown trace version " + trace.version + " for " + id);
    if (trace.version === 2 && !v2Runnable.includes(id)) {
      assert(v2Skips.includes(id), "Unlisted v2 trace " + id);
      skipped.push(id);
    } else {
      assert(!v2Runnable.includes(id) || trace.version === 2, "Expected v2 trace " + id);
      runnable.push(id);
    }
  }
  for (const id of v2Skips) assert(skipped.includes(id), "Stale v2 skip " + id);
  assert(runnable.some(id => !v2Runnable.includes(id)), "No runnable v1 chat-turn traces");
  for (const id of v2Runnable) assert(runnable.includes(id), "Missing v2 trace " + id);
  return { runnable, skipped };
}

type Row = { kind: "user" | "agent"; text?: string; id?: string; reactions?: Reactions; attachments?: unknown[] }
  | { kind: "error"; messageId: string };
type Conversation = { id: string; title: string; archived: boolean; deleted: false };
type State = { typing?: boolean; stalled?: boolean; transcript?: Row[]; conversations?: Conversation[] };
type Peer = { kind: "peer_info"; data: PeerInfo };
type Step = { peerInfo?: Peer; op: string; ms?: number; message?: Message; event?: Event; state?: State; title?: string; archived?: boolean;
  messageId?: string; emoji?: string };

export function readTrace(id: string) {
  assert(/^[a-z0-9-]+$/.test(id), "Invalid trace id");
  const trace = JSON.parse(readFileSync(join(directory, id + ".json"), "utf8")) as {
    version: number; id: string; optionalSteps: string[]; start: { convId: string; clockMs: number; peerInfo: Peer }; steps: Step[]; end: { state: State };
  };
  const v2 = v2Runnable.includes(id);
  assert(trace.id === id && trace.version === (v2 ? 2 : 1), "Invalid trace " + id);
  return trace;
}

export type DriveStep = { action: string; target?: string; text?: string; seconds?: number; index?: number; afterAdvance?: boolean; labels?: string[]; resendButtons?: number; typing?: boolean; stalled?: boolean; archived?: boolean; chips?: string[]; fileName?: string; fileLabel?: string; dropReplyAttachment?: boolean; typingAnchor?: boolean; typingAtMs?: number };

function conversation(state: State, id: string, end = false, trace = renameArchive) {
  const unsupported = "Unsupported screen expectation in " + trace;
  assert(state && typeof state === "object", unsupported);
  assert.deepEqual(Object.keys(state).sort(), end ? ["conversations", "stalled", "transcript", "typing"] : ["conversations"], unsupported);
  assert(Array.isArray(state.conversations) && state.conversations.length === 1, unsupported);
  const row = state.conversations[0];
  assert(row && typeof row === "object", unsupported);
  assert.deepEqual(Object.keys(row).sort(), ["archived", "deleted", "id", "title"], unsupported);
  assert(row.id === id && typeof row.title === "string" && row.title.length > 0
    && typeof row.archived === "boolean" && row.deleted === false, unsupported);
  if (end) assert(state.typing === false && state.stalled === false && Array.isArray(state.transcript)
    && (trace !== renameArchive || state.transcript.length === 0) && !row.archived, unsupported);
  return row;
}

function conversationSteps(fixture: ReturnType<typeof readTrace>, title: string, target: string) {
  const id = fixture.start.convId;
  assert.deepEqual(fixture.steps.map(step => step.op),
    ["wire", "rename", "wire", "expect", "archive", "wire", "expect", "archive", "wire"], "Unsupported rename/archive sequence");
  assert(fixture.steps[4].archived === true && fixture.steps[7].archived === false, "Expected archive and restore");
  const steps: DriveStep[] = [{ action: "open-trace", text: title, target }];
  let wireTitle = "";
  for (const [index, step] of fixture.steps.entries()) {
    if (step.op === "wire") {
      const event = step.event;
      assert(event?.kind === "conv_update" && event.data.convId === id
        && typeof event.data.title === "string" && event.data.title.length > 0
        && Object.keys(event.data).every(key => ["convId", "title", "archived"].includes(key))
        && (event.data.archived === undefined || event.data.archived === true), "Unsupported conversation update at step " + index);
      wireTitle = event.data.title;
    } else if (step.op === "rename") {
      assert(typeof step.title === "string" && step.title.length > 0, "Missing rename title");
      steps.push({ action: "trace-rename", target: wireTitle, text: step.title, index });
    } else if (step.op === "archive") {
      steps.push({ action: "trace-archive", target: wireTitle, archived: step.archived, index });
    } else {
      const row = conversation(step.state!, id);
      steps.push({ action: "trace-conversation", text: row.title, archived: row.archived, index });
    }
    steps.push({ action: "host-step", index, target });
  }
  const row = conversation(fixture.end.state, id, true);
  steps.push({ action: "trace-conversation", text: row.title, archived: row.archived });
  steps.push({ action: "trace-reopen", text: row.title });
  steps.push({ action: "trace-state", typing: false, stalled: false, labels: [], resendButtons: 0 });
  return steps;
}

function reactionRow(state: State) {
  const unsupported = "Unsupported reaction transcript";
  assert(state?.transcript?.length === 1, unsupported);
  const [row] = state.transcript;
  assert(row.kind === "agent" && typeof row.id === "string" && typeof row.text === "string"
    && row.text.length > 0 && row.reactions && Array.isArray(row.attachments) && row.attachments.length === 0, unsupported);
  assert.deepEqual(Object.keys(row).sort(), ["attachments", "id", "kind", "reactions", "text"], unsupported);
  assert(Object.entries(row.reactions).every(([actor, emoji]) =>
    ["user", "agent"].includes(actor) && typeof emoji === "string" && emoji.length > 0), unsupported);
  return { kind: row.kind, id: row.id, text: row.text, reactions: row.reactions, attachments: row.attachments };
}

function reactionSteps(fixture: ReturnType<typeof readTrace>, title: string, target: string) {
  assert.deepEqual(fixture.steps.map(step => step.op),
    ["wire", "wire", "expect", "react", "wire", "expect", "wire"], "Unsupported reaction sequence");
  const checkpoint = (state: State, index?: number): DriveStep => {
    const { text, reactions } = reactionRow(state);
    const chips: string[] = [];
    if (reactions.user) chips.push("You reacted " + reactions.user);
    if (reactions.agent) chips.push("Agent reacted " + reactions.agent);
    return { action: "trace-reaction-state", text, chips, index };
  };
  const steps: DriveStep[] = [{ action: "open-trace", text: title, target }];
  for (const [index, step] of fixture.steps.entries()) {
    if (step.op === "expect") steps.push(checkpoint(step.state!, index));
    if (step.op === "react") steps.push({ action: "trace-react", text: step.emoji, target: reactionRow(fixture.steps[2].state!).text });
    steps.push({ action: "host-step", index, target });
  }
  const state = fixture.end.state;
  const row = conversation(state, fixture.start.convId, true, reactionBothWays);
  steps.push({ ...checkpoint(state), target: row.title, typing: state.typing, stalled: state.stalled });
  return steps;
}

function attachmentFixture(fixture: ReturnType<typeof readTrace>) {
  const convId = fixture.start.convId;
  const state = fixture.end.state;
  const row = state.transcript?.[0];
  assert(row?.kind === "agent", "Expected an agent attachment transcript");
  const file = row.attachments?.[0] as { id?: string } | undefined;
  const ids = [convId, row.id, file?.id];
  assert(ids.every(id => typeof id === "string" && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))
    && new Set(ids).size === 3, "Expected distinct fixture conversation, message and attachment UUIDs");
  const clockMs = 1800000000000;
  const title = "Reports";
  const text = "See attached.";
  const ts = clockMs + 1;
  const attachment = { id: file!.id!, name: "report.txt", mime: "text/plain", size: 42 };
  const transcript = [{ kind: "agent" as const, id: row.id!, text, reactions: {}, attachments: [attachment] }];
  assert.deepEqual(fixture, {
    version: 2, id: replyWithAttachment, title: "Reply with an attachment",
    proves: "The reply exposes the file identity, name, media type and byte count.", optionalSteps: [],
    start: { convId, clockMs, peerInfo: { kind: "peer_info", data: {
      protocolMin: 3, protocolMax: 3, app: "0.1.0", name: "test-host",
      capabilities: ["attachments", "devices", "invite", "replies", "reactions", "resume", "unversioned-wire",
        "presentation", "failure-reasons", "session-report", "pq-kex-1", "pq-push-1"],
    } } },
    steps: [
      { op: "wire", event: { kind: "conv_update", data: { convId, title } } },
      { op: "wire", event: { kind: "reply", data: { convId, messageId: row.id, text, ts, attachments: [attachment] } } },
    ],
    end: { state: { typing: false, stalled: false, conversations: [{ id: convId, title, archived: false, deleted: false }],
      transcript }, thenAdvanceMs: 900000 },
  }, "Unsupported reply-with-attachment fixture");
  return { title, ts, row: transcript[0] };
}

function missingFixture(fixture: ReturnType<typeof readTrace>) {
  const { convId, clockMs } = fixture.start;
  assert.equal(fixture.version, 2);
  assert.deepEqual(Object.keys(fixture).sort(), ["end", "id", "optionalSteps", "proves", "start", "steps", "title", "version"]);
  assert.deepEqual(fixture.optionalSteps, []);
  assert.deepEqual(Object.keys(fixture.start).sort(), ["clockMs", "convId", "peerInfo"]);
  assert(fixture.start.peerInfo.kind === "peer_info" && fixture.start.peerInfo.data.capabilities.includes("attachments"));
  const message = fixture.steps[1]?.message;
  const file = message?.attachments?.[0];
  const error = fixture.steps[4]?.event;
  const reply = fixture.steps[7]?.event;
  assert(message && file && error?.kind === "error" && reply?.kind === "reply");
  const { messageId, text } = message;
  const ids = [convId, messageId, file.id, reply.data.messageId];
  assert(new Set(ids).size === 4 && ids.every(id => /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)));
  assert.deepEqual(file, { id: file.id, name: "report.txt", mime: "text/plain", size: reportBytes.length });
  assert.deepEqual(message, { convId, messageId, text: "Read the report.", attachments: [file] });
  assert.deepEqual(error, { kind: "error", data: { convId, messageId, code: "attachment_missing",
    message: "not on the host, so the agent did not get them: " + file.name } });
  assert.deepEqual(reply, { kind: "reply", data: { convId, messageId: reply.data.messageId, text: "Please attach the report again.", ts: clockMs + 2 } });
  const title = "Reports";
  const transcript = [
    { kind: "user", id: messageId, text, reactions: {}, attachments: [file] },
    { kind: "error", messageId, errorCode: error.data.code, offersResend: false, reactions: {}, attachments: [] },
  ];
  assert.deepEqual(fixture.steps, [
    { op: "wire", event: { kind: "conv_update", data: { convId, title } } },
    { op: "send", message },
    { op: "wire", event: { kind: "delivered", data: { convId, messageId } } },
    { op: "advance", ms: 1 }, { op: "wire", event: error },
    { op: "expect", invariant: true, state: { transcript }, why: "The missing-file warning belongs to the original message." },
    { op: "advance", ms: 1 }, { op: "wire", event: reply },
  ]);
  assert.deepEqual(fixture.end, { thenAdvanceMs: 900000, state: { typing: false, stalled: false,
    conversations: [{ id: convId, title, archived: false, deleted: false }],
    transcript: [...transcript, { kind: "agent", id: reply.data.messageId, text: reply.data.text, reactions: {}, attachments: [] }],
  } });
  return { title, message, file, warning: "The host couldn’t handle this: " + error.data.message, reply: reply.data };
}

export function replaySteps(fixture: ReturnType<typeof readTrace>, title: string, target: string, dropReplyAttachment = false): DriveStep[] {
  assert(!dropReplyAttachment || fixture.id === replyWithAttachment, "--drop-reply-attachment requires " + replyWithAttachment);
  if (fixture.id === attachmentMissing) {
    const expected = missingFixture(fixture);
    const { message, file, warning, reply } = expected;
    const labels = ["You: " + message.text, warning];
    const check = { action: "trace-state", target: expected.title, fileLabel: file.name + ", " + file.size + " bytes", resendButtons: 0 };
    const steps: DriveStep[] = [{ action: "open-trace", text: title, target }];
    for (const [index, step] of fixture.steps.entries()) {
      if (step.op === "send") steps.push({ action: "trace-upload", text: message.text, fileName: file.name });
      if (step.op === "expect") steps.push({ ...check, labels, index });
      steps.push({ action: "host-step", index, target });
      if (step.event?.kind === "delivered") steps.push({ action: "delivery", index: 1 });
    }
    steps.push({ ...check, labels: [...labels, reply.text], typing: false, stalled: false });
    return steps;
  }
  if (fixture.id === replyWithAttachment) {
    const expected = attachmentFixture(fixture);
    const [file] = expected.row.attachments;
    return [
      { action: "open-trace", text: title, target },
      ...fixture.steps.map((_, index) => ({ action: "host-step", index, target })),
      { action: "trace-attachment-state", target: expected.title, text: expected.row.text,
        fileName: file.name, fileLabel: `${file.name}, ${file.size} bytes · Tap to download`, dropReplyAttachment },
    ];
  }
  if (fixture.id === reactionBothWays) return reactionSteps(fixture, title, target);
  if (fixture.version === 2) return conversationSteps(fixture, title, target);
  const failures = new Map<string, string>();
  const stateStep = (state: State): DriveStep => {
    assert(state && Object.keys(state).length && Object.keys(state).every(key => ["typing", "stalled", "transcript"].includes(key)),
      "Unsupported screen expectation in " + fixture.id);
    for (const flag of [state.typing, state.stalled]) assert(flag === undefined || typeof flag === "boolean");
    return {
      action: "trace-state", typing: state.typing, stalled: state.stalled,
      resendButtons: state.transcript?.filter(row => row.kind === "error").length,
      labels: state.transcript?.map(row => {
        if (row.kind === "error") {
          const message = failures.get(row.messageId);
          assert(message !== undefined, "Missing run failure for expected error row");
          return "The agent run failed: " + message;
        }
        assert(["agent", "user"].includes(row.kind) && typeof row.text === "string", "Unsupported transcript row");
        return row.kind === "user" ? "You: " + row.text : row.text;
      }),
    };
  };
  const steps: DriveStep[] = [{ action: "open-trace", text: title, target }];
  let typing: boolean | undefined;
  let deliveries = 0;
  for (const [index, step] of fixture.steps.entries()) {
    if (step.event?.kind === "error" && step.event.data.code === "run_failed" && step.event.data.messageId) {
      failures.set(step.event.data.messageId, step.event.data.message);
    }
    if (step.op === "send") steps.push({ action: "trace-send", text: step.message!.text });
    if (step.op === "background" || step.op === "foreground") steps.push({ action: step.op });
    const nextState = index === fixture.steps.length - 1 ? fixture.end.state : fixture.steps[index + 1]?.state;
    const quiet = step.op === "advance" && typing === false && nextState?.typing === false;
    if (step.op === "expect") steps.push({
      ...stateStep(step.state!), index, afterAdvance: fixture.steps[index - 1]?.op === "advance",
      ...(fixture.id === sessionReopen && typingTargets.has(index) ? { typingAtMs: typingTargets.get(index) } : {}),
    });
    const host: DriveStep = { action: "host-step", index, target, seconds: quiet ? step.ms! / 1000 : undefined };
    if (fixture.id === sessionReopen && step.event?.kind === "typing" && step.event.data.active) host.typingAnchor = true;
    steps.push(host);
    if (step.state?.typing !== undefined) typing = step.state.typing;
    if (step.event?.kind === "typing") typing = step.event.data.active;
    if (step.event?.kind === "reply" && step.event.data.convId === fixture.start.convId) typing = false;
    if (step.op === "relaunch") steps.push({ action: "trace-relaunch", text: title });
    if (step.event?.kind === "delivered") steps.push({ action: "delivery", index: ++deliveries });
  }
  assert(typeof fixture.end.state.typing === "boolean" && typeof fixture.end.state.stalled === "boolean"
    && Array.isArray(fixture.end.state.transcript), "Incomplete trace end state");
  steps.push(stateStep(fixture.end.state));
  return steps;
}

async function until(check: () => boolean, reason: string) {
  const end = Date.now() + 25_000;
  while (!check()) {
    assert(Date.now() < end, reason);
    await delay(50);
  }
}

export function replay(fake: Awaited<ReturnType<typeof fakeHost>>, trace: ReturnType<typeof readTrace>, broadcast: typeof fake.broadcast,
  dropReply: boolean, peer: Partial<PeerInfo>, archived = new Set<string>(), dropRenameConfirmation = false, dropAgentReaction = false,
  dropReplyAttachment = false) {
  const id = trace.id;
  const reactions = id === reactionBothWays;
  assert(!dropAgentReaction || reactions, "--drop-agent-reaction requires " + reactionBothWays);
  assert(!dropReplyAttachment || id === replyWithAttachment, "--drop-reply-attachment requires " + replyWithAttachment);
  const attachment = id === replyWithAttachment ? attachmentFixture(trace) : undefined;
  const missing = id === attachmentMissing ? missingFixture(trace) : undefined;
  if (missing) assert(!fake.store.size && !fake.uploads.length && !fake.storedFiles.size, "Use a fresh host for attachment-missing");
  assert(!(attachment || missing) || !dropReply, "Attachment replay requires delivering the reply");
  const convId = randomUUID();
  const title = "Replay " + id;
  const ids = new Map<string, string>([[trace.start.convId, convId]]);
  const mappedAttachment = attachment && {
    messageId: randomUUID(),
    file: { ...attachment.row.attachments[0], id: randomUUID() },
  };
  if (attachment && mappedAttachment) {
    ids.set(attachment.row.id, mappedAttachment.messageId);
    ids.set(attachment.row.attachments[0].id, mappedAttachment.file.id);
    assert.equal(new Set([...ids.keys(), ...ids.values()]).size, 6, "Overlapping attachment replay UUIDs");
  }
  const messages: Message[] = [];
  let uploaded: Message | undefined;
  let answer: Reply | undefined;
  const receipts = new Set<string>();
  const queries: Request[] = [];
  const patches: ConvPatch[] = [];
  const commands: Reaction[] = [];
  let reactionMatched = false;
  let droppedMessageId: string | undefined;
  let syncing = false;
  let index = 0;
  let elapsed = 0;
  let origin = 0;
  let epochOffset = 0;
  const live = () => [...fake.hub.served.values()].filter(entry => entry.phase === "live").length;
  const attachmentSession = () => {
    const sessions = [...fake.hub.served.values()].filter(entry => entry.phase === "live");
    assert(sessions.length === 1 && !sessions[0].browser && sessions[0].peer.capabilities.includes("attachments"),
      "Expected exactly one live native session supporting attachments");
  };
  const conversationState = (state: State, checkpoint: string) => {
    const row = fake.store.get(convId);
    const actual = { id: convId, title: row?.title, archived: archived.has(convId), deleted: !row };
    assert.deepEqual(actual, { ...conversation(state, trace.start.convId, checkpoint === "end", id), id: convId },
      "Host conversation mismatch at " + checkpoint);
    return actual;
  };
  const reactionState = (state: State, checkpoint: string) => {
    const expected = reactionRow(state);
    const transcript = fake.store.get(convId)?.items.map(item => ({
      kind: item.kind, id: item.id, text: "text" in item ? item.text : undefined,
      reactions: "reactions" in item ? item.reactions : {}, attachments: "attachments" in item ? item.attachments : [],
    }));
    assert.deepEqual(transcript, [{ ...expected, id: ids.get(expected.id) }], "Host reaction mismatch at " + checkpoint);
    return transcript;
  };
  let completedTitle: string | undefined;
  let uploadFinished = false;
  let historyRowsWithheld = 0;
  return {
    id, title, messages, convId, receipts,
    restoreUploadTitle() {
      assert(missing && uploadFinished, "Expected a completed upload before restoring its title");
      conversationState(trace.end.state, "end");
      attachmentSession();
      const sessions = broadcast([{ kind: "conv_update", data: { convId, title } }]);
      assert.equal(sessions, 1, "Expected exactly one simulator session");
      fake.store.get(convId)!.title = title;
      uploadFinished = false;
      return { convId, previousTitle: missing.title, title, sessions };
    },
    retire() {
      assert(completedTitle !== undefined, "Expected a completed trace proof before retiring its conversation");
      fake.update({ convId, deleted: true });
      return completedTitle;
    },
    patch(data: ConvPatch) {
      if (id !== renameArchive && !attachment && !missing) return false;
      patches.push(data);
      return true;
    },
    react(data: Reaction) {
      if (!reactions && !attachment && !missing) return false;
      commands.push(data);
      return true;
    },
    history(request: Request): Request {
      if (!(dropAgentReaction || (mappedAttachment && (completedTitle === undefined || dropReplyAttachment))) ||
        request.event.kind !== "history" || request.event.data.convId !== convId) return request;
      return { ...request, reply: events => request.reply(events.map(event => {
        if ((!mappedAttachment && !droppedMessageId) || event.kind !== "history" ||
          event.data.convId !== convId || !("items" in event.data)) return event;
        let { items } = event.data;
        if (mappedAttachment && completedTitle === undefined) {
          items = items.filter(item => item.id !== mappedAttachment.messageId);
          historyRowsWithheld += event.data.items.length - items.length;
        }
        return { ...event, data: { ...event.data, items: items.map(item => {
          if (dropReplyAttachment && mappedAttachment && item.kind === "agent" && item.id === mappedAttachment.messageId) {
            const { attachments, ...rest } = item;
            if (!attachments?.some(file => file.id === mappedAttachment.file.id)) return item;
            const files = attachments.filter(file => file.id !== mappedAttachment.file.id);
            return files.length ? { ...rest, attachments: files } : rest;
          }
          if (item.id !== droppedMessageId || !("reactions" in item)) return item;
          return { ...item, reactions: { user: item.reactions?.user } };
        }) } };
      })) };
    },
    async open() {
      Object.assign(peer, trace.start.peerInfo.data);
      await fake.close();
      await fake.reconnect();
      await until(() => live() === 1, "Trace start session did not open");
      fake.update({ convId, title });
    },
    query(request: Request) {
      if (!syncing || !(request.event.kind === "conv_list" ||
          (request.event.kind === "history" && request.event.data.convId === convId))) return false;
      queries.push(request);
      return true;
    },
    async step(i: number) {
      assert.equal(i, index, "Trace step out of order");
      if (i === 0) {
        origin = performance.now();
        epochOffset = Date.now() - trace.start.clockMs;
      }
      const step = trace.steps[i];
      assert(step, "No such trace step");
      let observed: object = {};
      switch (step.op) {
        case "send": {
          await until(() => messages.length > 0, "Simulator send did not reach host");
          const message = messages.shift()!;
          assert.equal(message.convId, convId);
          assert.equal(message.text, step.message!.text);
          ids.set(step.message!.messageId, message.messageId);
          if (missing) {
            attachmentSession();
            const fileId = message.attachments?.[0]?.id;
            assert(fileId && new Set([convId, message.messageId, fileId]).size === 3, "Missing uploaded report");
            const file = { ...missing.file, id: fileId };
            assert.deepEqual(message, { ...missing.message, convId, messageId: message.messageId, attachments: [file] });
            assert.deepEqual(fake.uploads.map(chunk => chunk.attachmentId), [fileId]);
            assert.deepEqual(fake.storedFiles.get(fileId), { ...file, bytes: reportBytes });
            ids.set(missing.file.id, fileId);
            uploaded = message;
            observed = { message, verifiedBytes: reportBytes.length };
          }
          break;
        }
        case "rename":
        case "archive": {
          assert.equal(id, renameArchive, "Unsupported trace operation " + step.op);
          const expected = step.op === "rename" ? { convId, title: step.title } : { convId, archived: step.archived };
          await until(() => patches.length > 0, "Missing conv_patch at step " + i + ": " + JSON.stringify(expected));
          const patch = patches[0];
          assert.deepEqual(patch, expected, "Unexpected conv_patch at step " + i);
          patches.shift();
          observed = { patch };
          break;
        }
        case "react": {
          assert(reactions, "Unsupported trace operation " + step.op);
          const messageId = ids.get(step.messageId!);
          assert(messageId && fake.store.get(convId)?.items.some(item => item.id === messageId), "Missing mapped reaction target");
          const expected = { convId, messageId, emoji: step.emoji };
          await until(() => commands.length > 0, "Missing reaction at step " + i + ": " + JSON.stringify(expected));
          assert.deepEqual(commands, [expected], "Unexpected reaction command at step " + i);
          observed = { command: commands.shift() };
          reactionMatched = true;
          break;
        }
        case "relaunch":
        case "disconnect":
          syncing = true;
          queries.length = 0;
          await fake.close();
          await until(() => live() === 0, "Prior session still live");
          break;
        case "connect":
          Object.assign(peer, step.peerInfo!.data);
          await fake.reconnect();
          await until(() => live() === 1, "Simulator did not reconnect");
          break;
        case "wire": {
          if (trace.version === 2) assert.deepEqual(patches, [], "Unexpected extra conv_patch before step " + i);
          if (reactions || attachment || missing) assert.deepEqual(commands, [], "Unexpected extra reaction before step " + i);
          const event = JSON.parse(JSON.stringify(step.event).replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g,
            value => ids.get(value) ?? ids.set(value, randomUUID()).get(value)!), (key, value) =>
              ["ts", "updatedAt"].includes(key) && typeof value === "number" ? value + epochOffset : value) as Event;
          if (event.kind === "history" || event.kind === "conv_list") {
            const matches = (q: Request) => q.event.kind === event.kind &&
              (q.event.kind !== "history" || event.kind === "history" && q.event.data.before === event.data.before);
            await until(() => queries.some(matches), "No simulator request for " + event.kind);
            queries.splice(queries.findIndex(matches), 1)[0].reply([event]);
          } else {
            if (event.kind === "delivered") assert(receipts.has(event.data.messageId), "No Hub receipt for trace delivery");
            if (event.kind === "reply" && dropReply) {
              dropReply = false;
              index++;
              return { op: "drop-reply", messageId: event.data.messageId };
            }
            if (missing && event.kind !== "conv_update") {
              attachmentSession();
              assert(event.kind === "error" || event.kind === "delivered" || event.kind === "reply");
              assert(uploaded && event.data.convId === convId);
              const fileId = uploaded.attachments![0].id;
              if (event.kind === "error") {
                assert.equal(event.data.messageId, uploaded.messageId);
                assert(fake.storedFiles.delete(fileId));
              } else if (event.kind === "reply") {
                assert(!fake.storedFiles.has(fileId));
                assert.equal(new Set([...ids.keys(), ...ids.values()]).size, 8, "Overlapping upload replay UUIDs");
                answer = event.data;
              } else {
                assert(event.kind === "delivered" && event.data.messageId === uploaded.messageId);
              }
              const sessions = broadcast([event]);
              assert.equal(sessions, 1, "Expected exactly one simulator session");
              observed = { event, sessions };
            } else if (attachment && mappedAttachment && event.kind === "reply") {
              attachmentSession();
              const expected = { convId, messageId: mappedAttachment.messageId, text: attachment.row.text,
                ts: attachment.ts + epochOffset, attachments: [mappedAttachment.file] };
              assert.deepEqual(event, { kind: "reply", data: expected }, "Unexpected mapped attachment reply");
              const row = fake.store.get(convId);
              assert(row && row.items.length === 0, "Unexpected attachment trace transcript before reply");
              const { messageId, text, ts, attachments } = event.data;
              row.items.push({ kind: "agent", id: messageId, seq: 1, text, ts, reactions: {}, attachments });
              row.updatedAt = ts;
              const delivered = dropReplyAttachment ? { convId: event.data.convId, messageId, text, ts } : event.data;
              const { attachments: omitted, ...withoutAttachment } = expected;
              assert.deepEqual(delivered, dropReplyAttachment ? withoutAttachment : expected, "Unexpected delivered attachment reply");
              const sessions = broadcast([{ kind: "reply", data: delivered }]);
              assert.equal(sessions, 1, "Expected exactly one simulator session");
              observed = { reply: delivered, sessions, ...(dropReplyAttachment ?
                { op: "drop-reply-attachment", omittedAttachment: omitted[0] } : {}) };
            } else if (reactions && event.kind === "reply") {
              const { messageId, text, ts, attachments } = event.data;
              const row = fake.store.get(convId);
              assert(event.data.convId === convId && row && row.items.length === 0, "Unexpected reaction trace reply");
              row.items.push({ kind: "agent", id: messageId, seq: 1, text, ts, reactions: {}, attachments: attachments ?? [] });
              row.updatedAt = ts;
              const sessions = broadcast([event]);
              assert.equal(sessions, 1, "Expected exactly one simulator session");
              observed = { reply: event.data, sessions };
            } else if (reactions && event.kind === "reaction") {
              const { messageId, emoji, by } = event.data;
              const item = fake.store.get(convId)?.items[0];
              const final = i === trace.steps.length - 1;
              assert(reactionMatched && event.data.convId === convId && item?.kind === "agent" && item.id === messageId
                && by === (final ? "agent" : "user"), "Unexpected scripted reaction at step " + i);
              assert.deepEqual(event.data, { convId, messageId, emoji, by }, "Unexpected scripted reaction payload at step " + i);
              item.reactions = { ...item.reactions, [by]: emoji };
              const end = final ? {
                conversation: conversationState(trace.end.state, "end"), transcript: reactionState(trace.end.state, "end"),
              } : undefined;
              if (final && dropAgentReaction) {
                droppedMessageId = messageId;
                index++;
                return { op: "drop-agent-reaction", reaction: event.data, sessions: 0, ...end };
              }
              assert([...fake.hub.served.values()].some(entry =>
                entry.phase === "live" && !entry.browser && entry.peer.capabilities.includes("reactions")),
              "No live simulator session supports reactions");
              const sessions = broadcast([event]);
              assert.equal(sessions, 1, "Expected exactly one simulator session");
              observed = { reaction: event.data, sessions };
            } else if (trace.version === 2 && event.kind === "conv_update") {
              if (attachment) {
                attachmentSession();
                assert.deepEqual(event, { kind: "conv_update", data: { convId, title: attachment.title } },
                  "Unexpected mapped attachment conversation update");
                assert(![...fake.store].some(([otherId, row]) => otherId !== convId && row.title === attachment.title),
                  "Another attachment trace conversation has title " + attachment.title);
              }
              const row = fake.store.get(convId);
              assert(event.data.convId === convId && row, "Update for missing trace conversation");
              row.title = event.data.title;
              if (event.data.archived === true) archived.add(convId);
              else archived.delete(convId);
              if (dropRenameConfirmation && id === renameArchive && trace.steps[i - 1]?.op === "rename") {
                index++;
                return { op: "drop-rename-confirmation", update: event.data, sessions: 0 };
              }
              const sessions = broadcast([event]);
              assert.equal(sessions, 1, "Expected exactly one simulator session");
              observed = { update: event.data, sessions };
            } else {
              assert.equal(broadcast([event]), 1, "Expected exactly one simulator session");
            }
          }
          if (event.kind === "typing" && event.data.active) {
            origin = performance.now();
            elapsed = 0;
          }
          break;
        }
        case "advance":
          elapsed += step.ms!;
          if (id === sessionReopen) {
            const enteredMs = performance.now() - origin;
            let releasedMs = enteredMs;
            while (releasedMs < elapsed) {
              await delay(Math.ceil(elapsed - releasedMs));
              releasedMs = performance.now() - origin;
            }
            observed = { targetMs: elapsed, enteredMs, releasedMs };
          } else {
            await delay(Math.max(0, origin + elapsed - performance.now()));
          }
          break;
        case "background":
        case "foreground":
          break;
        case "expect":
          if (id === renameArchive) observed = { conversation: conversationState(step.state!, "step " + i) };
          if (reactions) observed = { transcript: reactionState(step.state!, "step " + i) };
          break;
        default:
          throw new Error("Unknown trace operation " + step.op);
      }
      index++;
      return { op: step.op, kind: step.event?.kind, ...observed };
    },
    finish() {
      assert.equal(index, trace.steps.length, "Trace ended before its last step");
      assert.equal(messages.length, 0, "Unexpected extra simulator send");
      if (missing) {
        assert(uploaded && answer && !patches.length && !commands.length && fake.uploads.length === 1);
        assert.deepEqual([...receipts], [uploaded.messageId]);
        const conversation = conversationState(trace.end.state, "end");
        const row = fake.store.get(convId)!;
        assert.deepEqual(row.items, []);
        row.items.push(
          { kind: "user", id: uploaded.messageId, seq: 1, ts: answer.ts - 2, text: uploaded.text, attachments: uploaded.attachments },
          { kind: "agent", id: answer.messageId, seq: 2, ts: answer.ts, text: answer.text });
        row.updatedAt = answer.ts;
        uploadFinished = true;
        return { conversation, transcript: row.items };
      }
      if (reactions) {
        assert.deepEqual(commands, [], "Unexpected extra simulator reaction");
        const conversation = conversationState(trace.end.state, "end");
        const transcript = reactionState(trace.end.state, "end");
        completedTitle = conversation.title;
        return { conversation, transcript };
      }
      if (attachment && mappedAttachment) {
        assert.deepEqual(patches, [], "Unexpected extra simulator conv_patch");
        assert.deepEqual(commands, [], "Unexpected extra simulator reaction");
        const conversation = conversationState(trace.end.state, "end");
        const row = fake.store.get(convId)!;
        const ts = attachment.ts + epochOffset;
        assert.equal(row.updatedAt, ts, "Host attachment timestamp mismatch");
        assert.deepEqual(row.items, [{ ...attachment.row, id: mappedAttachment.messageId, seq: 1, ts,
          attachments: [mappedAttachment.file] }], "Host attachment transcript mismatch");
        completedTitle = conversation.title;
        return { conversation, transcript: row.items, historyRowsWithheld };
      }
      if (trace.version === 2) {
        assert.deepEqual(patches, [], "Unexpected extra simulator conv_patch");
        const row = conversationState(trace.end.state, "end");
        assert.deepEqual(fake.store.get(convId)?.items, [], "Expected empty trace host transcript");
        return { conversation: row, transcript: [] };
      }
    },
  };
}
