import { createHash } from "node:crypto";

export class AguiProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AguiProtocolError";
  }
}

export const CANCELLED = "cancelled";
export const TEXT_LIMIT = 256 * 1024;
export const ARGS_LIMIT = 64 * 1024;
export const ENCRYPTED_LIMIT = 64 * 1024;
export const STATE_LIMIT = 256 * 1024;
export const ACTIVITY_LIMIT = 64 * 1024;
export const ACTIVITY_COUNT = 32;
export const TRUNCATED = "\n[truncated]";
const NAME_LIMIT = 128;

export type AguiMessage = Record<string, unknown> & { id: string; role: string };
export type AguiInterrupt = Record<string, unknown> & { id: string };
export type AguiCheckpoint = {
  threadId: string;
  messages: AguiMessage[];
  state?: unknown;
  delivered: Record<string, number>;
  hostIds: string[];
  interrupts: AguiInterrupt[];
  pendingToolCallIds: string[];
};
export type AguiEffect =
  | { kind: "started" }
  | { kind: "tool"; callId: string; name: string; status: "running" | "done" | "failed" }
  | { kind: "reply"; text: string }
  | { kind: "notice"; text: string }
  | { kind: "interrupt"; interrupts: AguiInterrupt[] }
  | { kind: "fail"; text: string }
  | { kind: "done"; steps: number; usage?: Record<string, number> }
  | { kind: "warn"; text: string };
export type AguiEnd = "eof" | "invalid" | "stop" | "lost";
export type AguiRunOptions = {
  threadId: string;
  runId: string;
  label: string;
  checkpoint?: AguiCheckpoint;
  once?: Set<string>;
};
export interface AguiRun {
  push(event: unknown): AguiEffect[];
  end(how: AguiEnd): AguiEffect[];
  checkpoint(): AguiCheckpoint;
}

type Json = Record<string, unknown>;
type Check = (value: unknown) => boolean;

const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const any: Check = () => true;
const str: Check = (value) => typeof value === "string";
const id: Check = (value) => typeof value === "string" && value.length > 0;
const num: Check = (value) => typeof value === "number" && Number.isFinite(value);
const bool: Check = (value) => typeof value === "boolean";
const obj: Check = isObject;
const arr: Check = Array.isArray;
const oneOf = (...values: string[]): Check => (value) => typeof value === "string" && values.includes(value);
const content: Check = (value) => typeof value === "string" || Array.isArray(value);
const textRole = oneOf("developer", "system", "assistant", "user");
const lane = { "subagentRunId?": id };

const SHAPES: Record<string, Record<string, Check>> = {
  RUN_STARTED: { threadId: id, runId: id, "parentRunId?": id, "input?": any, "protocolVersion?": str },
  RUN_FINISHED: { threadId: id, runId: id, "result?": any, "outcome?": obj, "usage?": obj },
  RUN_ERROR: { message: str, "code?": str, "threadId?": id, "runId?": id },
  STEP_STARTED: { stepName: str },
  STEP_FINISHED: { stepName: str },
  TEXT_MESSAGE_START: { messageId: id, "role?": textRole, ...lane },
  TEXT_MESSAGE_CONTENT: { messageId: id, delta: str, ...lane },
  TEXT_MESSAGE_END: { messageId: id, ...lane },
  TEXT_MESSAGE_CHUNK: { "messageId?": id, "role?": textRole, "delta?": str, ...lane },
  TOOL_CALL_START: { toolCallId: id, toolCallName: str, "parentMessageId?": id, ...lane },
  TOOL_CALL_ARGS: { toolCallId: id, delta: str, ...lane },
  TOOL_CALL_END: { toolCallId: id, ...lane },
  TOOL_CALL_CHUNK: { "toolCallId?": id, "toolCallName?": str, "parentMessageId?": id, "delta?": str, ...lane },
  TOOL_CALL_RESULT: { messageId: id, toolCallId: id, content, "role?": oneOf("tool"), ...lane },
  REASONING_START: { messageId: id, ...lane },
  REASONING_END: { messageId: id, ...lane },
  REASONING_MESSAGE_START: { messageId: id, "role?": oneOf("reasoning"), ...lane },
  REASONING_MESSAGE_CONTENT: { messageId: id, delta: str, ...lane },
  REASONING_MESSAGE_END: { messageId: id, ...lane },
  REASONING_MESSAGE_CHUNK: { "messageId?": id, "delta?": str, ...lane },
  REASONING_ENCRYPTED_VALUE: { subtype: oneOf("tool-call", "message"), entityId: id, encryptedValue: str, ...lane },
  STATE_SNAPSHOT: { snapshot: any },
  STATE_DELTA: { delta: arr },
  MESSAGES_SNAPSHOT: { messages: arr },
  ACTIVITY_SNAPSHOT: { messageId: id, activityType: str, content: obj, "replace?": bool },
  ACTIVITY_DELTA: { messageId: id, activityType: str, patch: arr },
  RAW: { event: any, "source?": str },
  CUSTOM: { name: str, "value?": any },
  SUBAGENT_STARTED: { subagentRunId: id, "name?": str, "parentRunId?": id },
  SUBAGENT_FINISHED: { subagentRunId: id, "outcome?": obj, "result?": any },
  SUBAGENT_ERROR: { subagentRunId: id, "message?": str, "code?": str },
};
const RULES = new Map(Object.entries(SHAPES).map(([type, shape]) => [type, new Map(Object.entries(shape)
  .map(([key, check]) => [key.replace(/\?$/, ""), { check, required: !key.endsWith("?") }]))]));
const ROLES = new Set(["developer", "system", "assistant", "user", "tool", "reasoning", "activity"]);
const FORBIDDEN = new Set(["__proto__", "constructor", "prototype"]);
const PATCH_OPS = new Set(["add", "remove", "replace", "move", "copy", "test"]);

function fatal(message: string): never {
  throw new AguiProtocolError(message);
}
const bytes = (text: string) => Buffer.byteLength(text);
const jsonBytes = (value: unknown) => bytes(JSON.stringify(value) ?? "");
const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 32);
const cap = (text: string) => text.slice(0, NAME_LIMIT);
const shown = (name: string) => (/^[\w.:-]{1,64}$/.test(name) ? name : "an unrecognised name");

function clip(text: string, limit: number): string {
  if (bytes(text) <= limit) return text;
  return Buffer.from(text).subarray(0, limit - bytes(TRUNCATED)).toString("utf8").replace(/�+$/, "") + TRUNCATED;
}

class Inapplicable extends Error {}

function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((item, i) => equal(item, b[i]));
  if (!isObject(a) || !isObject(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && equal(a[key], b[key]));
}

function pointer(path: unknown): string[] {
  if (typeof path !== "string" || (path !== "" && path[0] !== "/")) fatal("a patch path is not a JSON pointer");
  if (path === "") return [];
  return (path as string).slice(1).split("/").map((segment) => {
    if (/~(?:[^01]|$)/.test(segment)) fatal("a patch path has a bad escape");
    const key = segment.replaceAll("~1", "/").replaceAll("~0", "~");
    if (FORBIDDEN.has(key)) fatal("a patch path names a forbidden key");
    return key;
  });
}

function index(list: unknown[], key: string, adding: boolean): number {
  if (adding && key === "-") return list.length;
  if (!/^(?:0|[1-9]\d*)$/.test(key)) throw new Inapplicable();
  const i = Number(key);
  if (i > list.length || (!adding && i === list.length)) throw new Inapplicable();
  return i;
}

function child(container: unknown, key: string): unknown {
  if (Array.isArray(container)) return container[index(container, key, false)];
  if (!isObject(container) || !Object.hasOwn(container, key)) throw new Inapplicable();
  return container[key];
}

function others(container: unknown, except?: string): boolean {
  if (Array.isArray(container)) return container.length > (except === undefined ? 0 : 1);
  for (const key in container as Json) if (key !== except) return true;
  return false;
}

export type PatchResult = { value: unknown; dropped: string[]; rolledBack: boolean };

export function applyPatch(doc: unknown, ops: unknown, limit: number): PatchResult {
  if (!Array.isArray(ops)) fatal("a patch is not an array");
  const dropped: string[] = [];
  const steps: { op: string; path: string[]; from?: string[]; value?: unknown }[] = [];
  for (const op of ops as unknown[]) {
    if (!isObject(op) || typeof op.op !== "string") fatal("a patch operation has no op");
    const { op: name } = op as { op: string };
    if (!PATCH_OPS.has(name)) {
      dropped.push(name);
      continue;
    }
    const path = pointer(op.path);
    const from = name === "move" || name === "copy" ? pointer(op.from) : undefined;
    if ((name === "add" || name === "replace" || name === "test") && !Object.hasOwn(op, "value")) {
      fatal("a patch " + name + " has no value");
    }
    steps.push({ op: name, path, from, value: op.value });
  }
  const root: Json = { v: structuredClone(doc) };
  let size = jsonBytes(doc);
  const locate = (path: string[]): [unknown, string] => {
    let container: unknown = root;
    let key = "v";
    for (const segment of path) {
      container = child(container, key);
      if (!Array.isArray(container) && !isObject(container)) throw new Inapplicable();
      key = segment;
    }
    return [container, key];
  };
  const member = (container: unknown, key: string, value: unknown) =>
    jsonBytes(value) + (Array.isArray(container) ? 0 : jsonBytes(key) + 1);
  const add = (path: string[], value: unknown) => {
    const [container, key] = locate(path);
    if (Array.isArray(container)) {
      const at = index(container, key, true);
      size += member(container, key, value) + (container.length ? 1 : 0);
      container.splice(at, 0, value);
    } else if (Object.hasOwn(container as Json, key)) {
      size += jsonBytes(value) - jsonBytes((container as Json)[key]);
      (container as Json)[key] = value;
    } else {
      size += member(container, key, value) + (others(container) ? 1 : 0);
      (container as Json)[key] = value;
    }
  };
  const remove = (path: string[]) => {
    if (!path.length) throw new Inapplicable();
    const [container, key] = locate(path);
    const value = child(container, key);
    size -= member(container, key, value) + (others(container, key) ? 1 : 0);
    if (Array.isArray(container)) container.splice(index(container, key, false), 1);
    else delete (container as Json)[key];
    return value;
  };
  try {
    for (const step of steps) {
      if (step.op === "add") add(step.path, structuredClone(step.value));
      else if (step.op === "remove") remove(step.path);
      else if (step.op === "replace") {
        const [container, key] = locate(step.path);
        const value = structuredClone(step.value);
        size += jsonBytes(value) - jsonBytes(child(container, key));
        if (Array.isArray(container)) container[index(container, key, false)] = value;
        else (container as Json)[key] = value;
      } else if (step.op === "move") {
        const from = step.from ?? [];
        if (from.length < step.path.length && from.every((segment, i) => segment === step.path[i])) {
          throw new Inapplicable();
        }
        add(step.path, remove(from));
      } else if (step.op === "copy") {
        add(step.path, structuredClone(child(...locate(step.from ?? []))));
        if (size > limit) throw new Inapplicable();
      } else if (!equal(child(...locate(step.path)), step.value)) throw new Inapplicable();
    }
    if (jsonBytes(root.v) > limit) throw new Inapplicable();
    return { value: root.v, dropped, rolledBack: false };
  } catch (error) {
    if (error instanceof Inapplicable) return { value: doc, dropped, rolledBack: true };
    throw error;
  }
}

export function emptyCheckpoint(threadId: string): AguiCheckpoint {
  return { threadId, messages: [], delivered: {}, hostIds: [], interrupts: [], pendingToolCallIds: [] };
}

type Item = { kind: "text" | "reasoning"; role: string; lane: string; live: boolean; root: boolean; bytes: number;
  truncated: boolean };
type Call = { call: Json; name: string };
type Tool = { lane: string; open: boolean; bytes: number; truncated: boolean };
type Lane = { kind: "text" | "reasoning" | "tool"; id: string };
type Finish = { kind: "success" | "interrupt" | "cancelled"; result?: unknown; usage?: Record<string, number>;
  interrupts: AguiInterrupt[]; bound: Set<string> };

function bounded(target: Json) {
  const value = target.encryptedValue;
  if (value === undefined) return;
  if (typeof value !== "string") fatal("MESSAGES_SNAPSHOT has a malformed encryptedValue");
  if (bytes(value as string) > ENCRYPTED_LIMIT) fatal("MESSAGES_SNAPSHOT has encrypted reasoning over the size limit");
}

function limited(message: AguiMessage, note: (text: string) => void): AguiMessage {
  if (typeof message.content === "string" && message.role !== "activity" && bytes(message.content) > TEXT_LIMIT) {
    message.content = clip(message.content, TEXT_LIMIT);
    note(message.role + " message over " + TEXT_LIMIT + " bytes was truncated");
  }
  bounded(message);
  for (const call of message.role === "assistant" && Array.isArray(message.toolCalls) ? message.toolCalls as Json[] : []) {
    const fn = call.function as Json;
    if (bytes(fn.arguments as string) > ARGS_LIMIT) {
      fn.arguments = clip(fn.arguments as string, ARGS_LIMIT);
      note("tool arguments over " + ARGS_LIMIT + " bytes were truncated");
    }
    bounded(call);
  }
  return message;
}

function validMessage(message: unknown, warn: (key: string, text: string) => void,
  note: (text: string) => void): AguiMessage | undefined {
  if (!isObject(message) || !id(message.id) || typeof message.role !== "string") {
    return fatal("MESSAGES_SNAPSHOT has a malformed message");
  }
  if (!ROLES.has(message.role)) {
    warn("role:" + message.role, "dropped a snapshot message with role " + shown(message.role));
    return undefined;
  }
  const bad = (() => {
    switch (message.role) {
      case "assistant": {
        if (message.content !== undefined && !str(message.content)) return true;
        if (message.toolCalls === undefined) return false;
        return !Array.isArray(message.toolCalls) || !message.toolCalls.every((call) => isObject(call) && id(call.id)
          && isObject(call.function) && str(call.function.name) && str(call.function.arguments));
      }
      case "user": return !content(message.content);
      case "tool": return !id(message.toolCallId) || !content(message.content);
      case "activity": return !str(message.activityType) || !isObject(message.content);
      default: return !str(message.content);
    }
  })();
  if (bad) fatal("MESSAGES_SNAPSHOT has a malformed " + message.role + " message");
  return limited(structuredClone(message) as AguiMessage, note);
}

export function createAguiRun(options: AguiRunOptions): AguiRun {
  const { threadId, runId, label } = options;
  const once = options.once ?? new Set<string>();
  const prior = structuredClone(options.checkpoint ?? emptyCheckpoint(threadId));
  if (prior.threadId !== threadId) throw new AguiProtocolError("the checkpoint belongs to another thread");
  let messages = prior.messages;
  let state = prior.state;
  const delivered = new Map(Object.entries(prior.delivered));
  const hostIds = new Set(prior.hostIds);
  let interrupts = prior.interrupts;
  let pendingToolCallIds = prior.pendingToolCallIds;

  const byId = new Map<string, AguiMessage>();
  const calls = new Map<string, Call>();
  const answered = new Set<string>();
  const owners = new Map<string, string>();
  const reindex = () => {
    byId.clear();
    calls.clear();
    answered.clear();
    for (const message of messages) {
      byId.set(message.id, message);
      if (typeof message.subagentRunId === "string") owners.set(message.id, message.subagentRunId);
      if (message.role === "tool" && typeof message.toolCallId === "string") answered.add(message.toolCallId);
      if (!Array.isArray(message.toolCalls)) continue;
      for (const call of message.toolCalls as Json[]) {
        const name = isObject(call.function) && typeof call.function.name === "string" ? call.function.name : "";
        if (typeof call.id === "string") calls.set(call.id, { call, name });
      }
    }
  };
  reindex();

  const out: AguiEffect[] = [];
  const items = { text: new Map<string, Item>(), reasoning: new Map<string, Item>() };
  const tools = new Map<string, Tool>();
  const spans = new Set<string>();
  const lanes = new Map<string, Lane>();
  const openSteps: string[] = [];
  const subagents = new Map<string, { row: string; open: boolean }>();
  const liveCalls: { id: string; row: string; name: string }[] = [];
  const liveSubagents = new Map<string, { row: string; name: string; settled: boolean }>();
  const activities = new Map<string, { activityType: string; content: unknown }>();
  const established = new Set<string>();
  let pending: string[] = [];
  let run: { id: string; live: boolean } | undefined;
  let live: "pending" | "running" | "finished" | "failed" = "pending";
  let finish: Finish | undefined;
  let sent = false;
  let steps = 0;
  let invalid = false;
  let ended = false;

  const warn = (key: string, text: string) => {
    if (once.has(key)) return;
    once.add(key);
    out.push({ kind: "warn", text });
  };
  const note = (text: string) => out.push({ kind: "warn", text });
  const emit = (effect: AguiEffect) => {
    if (run?.live) out.push(effect);
  };
  const own = (message: AguiMessage) => {
    const known = owners.get(message.id);
    if (known === undefined) return;
    if (message.subagentRunId === undefined) message.subagentRunId = known;
    else if (message.subagentRunId !== known) fatal("a message id was reused by another owner");
  };
  const add = (message: AguiMessage) => {
    own(message);
    if (typeof message.subagentRunId === "string") owners.set(message.id, message.subagentRunId);
    established.add(message.id);
    messages.push(message);
    byId.set(message.id, message);
    return message;
  };

  function flush(except?: string) {
    const keep: string[] = [];
    for (const messageId of pending) {
      if (messageId === except) {
        keep.push(messageId);
        continue;
      }
      const message = byId.get(messageId);
      const text = message?.content;
      if (typeof text !== "string" || message?.role !== "assistant" || message.subagentRunId !== undefined) continue;
      const suffix = text.slice(delivered.get(messageId) ?? 0);
      if (text) delivered.set(messageId, Math.max(text.length, delivered.get(messageId) ?? 0));
      if (!suffix.trim()) continue;
      out.push({ kind: "reply", text: suffix });
      sent = true;
    }
    pending = keep;
  }

  function closeLane(name: string) {
    const open = lanes.get(name);
    if (!open) return;
    lanes.delete(name);
    if (open.kind === "tool") endTool(open.id);
    else endMessage(open.kind, open.id);
  }

  function owner(item: { lane: string }, event: Json) {
    if (event.subagentRunId !== undefined && event.subagentRunId !== item.lane) fatal(String(event.type) + " has another owner");
  }

  function startMessage(kind: "text" | "reasoning", messageId: string, role: string, laneId: string) {
    flush(kind === "text" ? messageId : undefined);
    if (items[kind].has(messageId)) fatal(kind + " message started twice");
    const existing = byId.get(messageId);
    const replay = existing !== undefined && !run?.live && !established.has(messageId);
    if (hostIds.has(messageId) && !replay) fatal(kind + " message reuses a host message id");
    if (existing) {
      if (existing.role !== role || (!replay && existing.content !== undefined && typeof existing.content !== "string")) {
        fatal(kind + " message reopened with another role");
      }
      if (laneId && laneId !== ((existing.subagentRunId as string | undefined) ?? "")) {
        fatal(kind + " message reopened by another owner");
      }
      if (!replay) {
        if (existing.content === undefined) existing.content = "";
        pending = pending.filter((entry) => entry !== messageId);
      }
    }
    const message = existing ?? add({ id: messageId, role, content: "", ...(laneId ? { subagentRunId: laneId } : {}) });
    const lane = (message.subagentRunId as string | undefined) ?? "";
    const text = message.content;
    items[kind].set(messageId, { kind, role, lane, live: run?.live === true,
      root: kind === "text" && role === "assistant" && !lane, bytes: typeof text === "string" ? bytes(text) : 0,
      truncated: replay });
  }

  function appendMessage(kind: "text" | "reasoning", messageId: string, delta: string, event?: Json) {
    const item = items[kind].get(messageId) ?? fatal(kind + " content for a message that is not open");
    if (event) owner(item, event);
    if (item.truncated || !delta) return;
    const message = byId.get(messageId)
      ?? add({ id: messageId, role: item.role, content: "", ...(item.lane ? { subagentRunId: item.lane } : {}) });
    const text = typeof message.content === "string" ? message.content : "";
    item.bytes += bytes(delta);
    if (item.bytes <= TEXT_LIMIT) {
      message.content = text + delta;
      return;
    }
    message.content = clip(text + delta, TEXT_LIMIT);
    item.truncated = true;
    note(kind + " message over " + TEXT_LIMIT + " bytes was truncated");
  }

  function endMessage(kind: "text" | "reasoning", messageId: string, event?: Json) {
    const item = items[kind].get(messageId) ?? fatal(kind + " end for a message that is not open");
    if (event) owner(item, event);
    items[kind].delete(messageId);
    for (const [name, open] of lanes) if (open.kind === kind && open.id === messageId) lanes.delete(name);
    if (item.live && item.root) pending.push(messageId);
  }

  function chunkMessage(kind: "text" | "reasoning", event: Json) {
    const laneId = (event.subagentRunId as string | undefined) ?? "";
    const open = lanes.get(laneId);
    const messageId = event.messageId as string | undefined;
    if (messageId !== undefined && !(open?.kind === kind && open.id === messageId)) {
      closeLane(laneId);
      startMessage(kind, messageId, kind === "text" ? (event.role as string | undefined) ?? "assistant" : "reasoning", laneId);
      lanes.set(laneId, { kind, id: messageId });
    } else if (open?.kind !== kind) {
      fatal(String(event.type) + " without a messageId");
    } else if (event.role !== undefined && byId.get(open.id)?.role !== event.role) {
      fatal(String(event.type) + " changed role");
    }
    if (event.delta !== undefined) appendMessage(kind, lanes.get(laneId)?.id as string, event.delta as string);
  }

  function startTool(toolCallId: string, name: string, parentId: string | undefined, laneId: string) {
    flush();
    if (tools.has(toolCallId) || (calls.has(toolCallId) && run?.live)) fatal("tool call started twice");
    if (calls.has(toolCallId)) {
      tools.set(toolCallId, { lane: laneId, open: true, bytes: 0, truncated: true });
      return;
    }
    const call: Json = { id: toolCallId, type: "function", function: { name, arguments: "" } };
    const parent = parentId === undefined ? undefined : byId.get(parentId);
    if (parent && parent.role !== "assistant") fatal("tool call parent is not an assistant message");
    const host = parent ?? add({ id: parentId ?? toolCallId, role: "assistant", toolCalls: [],
      ...(laneId ? { subagentRunId: laneId } : {}) });
    if (!Array.isArray(host.toolCalls)) host.toolCalls = [];
    (host.toolCalls as Json[]).push(call);
    calls.set(toolCallId, { call, name });
    tools.set(toolCallId, { lane: laneId, open: true, bytes: 0, truncated: false });
    if (!run?.live) return;
    const row = "agui:" + hash(threadId + toolCallId);
    liveCalls.push({ id: toolCallId, row, name });
    out.push({ kind: "tool", callId: row, name: cap(name), status: "running" });
  }

  function appendArgs(toolCallId: string, delta: string, event?: Json) {
    const tool = tools.get(toolCallId);
    if (!tool?.open) fatal("tool arguments for a call that is not open");
    if (event) owner(tool as Tool, event);
    const target = tool as Tool;
    if (target.truncated) return;
    const fn = calls.get(toolCallId)?.call.function as Json | undefined;
    target.bytes += bytes(delta);
    if (target.bytes > ARGS_LIMIT) {
      target.truncated = true;
      note("tool arguments over " + ARGS_LIMIT + " bytes were truncated");
      return;
    }
    if (fn) fn.arguments = String(fn.arguments ?? "") + delta;
  }

  function endTool(toolCallId: string, event?: Json) {
    const tool = tools.get(toolCallId);
    if (!tool?.open) fatal("tool end for a call that is not open");
    if (event) owner(tool as Tool, event);
    (tool as Tool).open = false;
    const open = lanes.get((tool as Tool).lane);
    if (open?.kind === "tool" && open.id === toolCallId) lanes.delete((tool as Tool).lane);
  }

  function chunkTool(event: Json) {
    const laneId = (event.subagentRunId as string | undefined) ?? "";
    const open = lanes.get(laneId);
    const toolCallId = event.toolCallId as string | undefined;
    if (toolCallId !== undefined && !(open?.kind === "tool" && open.id === toolCallId)) {
      closeLane(laneId);
      if (typeof event.toolCallName !== "string") fatal("TOOL_CALL_CHUNK starts a call without a name");
      startTool(toolCallId, event.toolCallName as string, event.parentMessageId as string | undefined, laneId);
      lanes.set(laneId, { kind: "tool", id: toolCallId });
    } else if (open?.kind !== "tool") {
      fatal("TOOL_CALL_CHUNK without a toolCallId");
    }
    if (event.delta !== undefined) appendArgs(lanes.get(laneId)?.id as string, event.delta as string);
  }

  function failRows(bound = new Set<string>()) {
    if (live !== "running" && live !== "finished") return;
    for (const call of liveCalls) {
      if (!answered.has(call.id) && !bound.has(call.id)) {
        out.push({ kind: "tool", callId: call.row, name: cap(call.name), status: "failed" });
      }
    }
    for (const sub of liveSubagents.values()) {
      if (!sub.settled) out.push({ kind: "tool", callId: sub.row, name: sub.name, status: "failed" });
    }
  }

  function resetRun() {
    run = undefined;
    for (const map of [items.text, items.reasoning, tools, lanes, subagents]) map.clear();
    spans.clear();
    openSteps.length = 0;
  }

  function outcome(value: unknown): Finish {
    const result: Finish = { kind: "success", interrupts: [], bound: new Set() };
    if (value === undefined) return result;
    if (!isObject(value) || typeof value.type !== "string") return fatal("RUN_FINISHED has a malformed outcome");
    if (value.type === "success") return result;
    if (value.type === CANCELLED) return { ...result, kind: "cancelled" };
    if (value.type !== "interrupt") {
      warn("outcome:" + value.type, "stripped RUN_FINISHED outcome " + shown(value.type));
      return result;
    }
    const list = value.interrupts;
    if (!Array.isArray(list) || !list.every((entry) => isObject(entry) && id(entry.id)
      && (entry.toolCallId === undefined || id(entry.toolCallId)))) {
      return fatal("RUN_FINISHED has malformed interrupts");
    }
    const given = value.pendingToolCallIds;
    if (given !== undefined && (!Array.isArray(given) || !given.every(id))) {
      return fatal("RUN_FINISHED has malformed pendingToolCallIds");
    }
    const bound = new Set<string>([...((given as string[] | undefined) ?? []),
      ...list.flatMap((entry: Json) => typeof entry.toolCallId === "string" ? [entry.toolCallId] : [])]);
    return { ...result, kind: "interrupt", interrupts: structuredClone(list) as AguiInterrupt[], bound };
  }

  function usageOf(value: unknown): Record<string, number> | undefined {
    if (!isObject(value)) return undefined;
    const usage: Record<string, number> = {};
    for (const [key, amount] of Object.entries(value)) {
      if (num(amount)) usage[key] = (usage[key] ?? 0) + (amount as number);
    }
    return Object.keys(usage).length ? usage : undefined;
  }

  function hold(messageId: string, activityType: string, value: unknown, replace = true) {
    warn("activity:" + activityType, "holding activity " + shown(activityType));
    if (!replace && activities.has(messageId)) return;
    if (jsonBytes(value) > ACTIVITY_LIMIT || (!activities.has(messageId) && activities.size >= ACTIVITY_COUNT)) {
      note("dropped an activity over the limit");
      return;
    }
    activities.set(messageId, { activityType, content: structuredClone(value) });
  }

  function reconcile(list: unknown[]) {
    flush();
    const incoming: AguiMessage[] = [];
    const seen = new Set<string>();
    for (const raw of list) {
      const message = validMessage(raw, warn, note);
      if (!message) continue;
      if (seen.has(message.id)) fatal("MESSAGES_SNAPSHOT repeats a message id");
      seen.add(message.id);
      if (message.role === "activity") {
        hold(message.id, message.activityType as string, message.content);
        continue;
      }
      own(message);
      incoming.push(message);
    }
    const fresh = new Map(incoming.map((message) => [message.id, message]));
    const touched = new Set(fresh.keys());
    const length = (message: AguiMessage) => typeof message.content === "string" ? message.content.length : 0;
    const next: AguiMessage[] = [];
    for (const message of messages) {
      const replacement = fresh.get(message.id);
      if (replacement) {
        if (delivered.has(message.id) && !equal(replacement.content, message.content)) {
          note("a delivered message changed in MESSAGES_SNAPSHOT; not re-sent");
          delivered.set(message.id, length(replacement));
        }
        next.push(replacement);
        fresh.delete(message.id);
      } else if (hostIds.has(message.id) || message.role === "reasoning") {
        next.push(message);
      } else {
        touched.add(message.id);
        if (delivered.has(message.id)) delivered.set(message.id, 0);
      }
    }
    const added = [...fresh.values()];
    for (const message of added) {
      if (!delivered.has(message.id)) continue;
      note("a delivered message changed in MESSAGES_SNAPSHOT; not re-sent");
      delivered.set(message.id, length(message));
    }
    next.push(...added);
    messages = next;
    reindex();
    for (const message of incoming) established.add(message.id);
    for (const [messageId, item] of [...items.text, ...items.reasoning]) {
      const current = byId.get(messageId);
      item.bytes = typeof current?.content === "string" ? bytes(current.content) : 0;
      if (!touched.has(messageId)) continue;
      item.truncated = false;
      if (!current) continue;
      if (current.role !== item.role || (current.content !== undefined && typeof current.content !== "string")) {
        fatal("MESSAGES_SNAPSHOT changed the role of an open message");
      }
      item.lane = (current.subagentRunId as string | undefined) ?? "";
      item.root = item.kind === "text" && item.role === "assistant" && !item.lane;
    }
    const snapshotCalls = new Set(incoming.flatMap((message) => Array.isArray(message.toolCalls)
      ? (message.toolCalls as Json[]).map((call) => call.id) : []));
    for (const [toolCallId, tool] of tools) {
      const args = (calls.get(toolCallId)?.call.function as Json | undefined)?.arguments;
      tool.bytes = typeof args === "string" ? bytes(args) : 0;
      if (snapshotCalls.has(toolCallId)) tool.truncated = false;
    }
    if (!run?.live) return;
    const lastUser = messages.findLastIndex((message) => message.role === "user");
    for (const message of added) {
      if (message.role !== "assistant" || message.subagentRunId !== undefined) continue;
      if (messages.indexOf(message) < lastUser || delivered.has(message.id)) continue;
      if (typeof message.content !== "string" || !message.content.trim()) continue;
      const text = clip(message.content, TEXT_LIMIT);
      delivered.set(message.id, message.content.length);
      out.push({ kind: "reply", text });
      sent = true;
    }
  }

  function validate(raw: unknown): Json | undefined {
    if (!isObject(raw) || typeof raw.type !== "string") return fatal("an event has no type");
    const { type } = raw as { type: string };
    const rules = RULES.get(type);
    if (!rules) {
      warn("type:" + type, "ignored AG-UI event " + shown(type));
      return undefined;
    }
    const event: Json = { type };
    for (const [key, value] of Object.entries(raw)) {
      if (key === "type" || key === "rawEvent") continue;
      if (key === "timestamp") {
        if (!num(value)) fatal(type + ".timestamp is malformed");
        continue;
      }
      const rule = rules.get(key);
      if (!rule) {
        warn("field:" + type + "." + key, "ignored field " + shown(key) + " on " + type);
        continue;
      }
      if (!rule.check(value)) fatal(type + "." + key + " is malformed");
      event[key] = value;
    }
    for (const [key, rule] of rules) {
      if (rule.required && !Object.hasOwn(event, key)) fatal(type + "." + key + " is missing");
    }
    return event;
  }

  function version(value: unknown) {
    if (value === undefined) return;
    const match = /^(\d+)\.(\d+)(?:\.\d+)?$/.exec(value as string);
    if (match?.[1] === "1" && match[2] === "0") return;
    const what = match?.[1] === "1" ? "a newer 1.x minor" : "an unsupported version";
    warn("version", "the agent declares " + what + "; processing as AG-UI 1.0");
  }

  function handle(event: Json) {
    const { type } = event as { type: string };
    if (type === "RUN_ERROR") {
      const text = label + ": " + (event.message as string).slice(0, 500);
      if (event.runId !== undefined ? event.runId !== runId : run && !run.live) {
        if (run && !run.live && (event.runId ?? run.id) === run.id) resetRun();
        return;
      }
      flush();
      failRows();
      out.push({ kind: "fail", text });
      live = "failed";
      resetRun();
      return;
    }
    if (type === "RUN_STARTED") {
      if (run) fatal("RUN_STARTED inside an open run");
      if (event.threadId !== threadId) fatal("RUN_STARTED for another thread");
      const isLive = event.runId === runId;
      if (isLive && live !== "pending") fatal("the requested run started twice");
      version(event.protocolVersion);
      run = { id: event.runId as string, live: isLive };
      if (!isLive) return;
      live = "running";
      interrupts = [];
      pendingToolCallIds = [];
      out.push({ kind: "started" });
      return;
    }
    if (!run) return fatal(type + " outside a run");
    const laneId = (event.subagentRunId as string | undefined) ?? "";
    switch (type) {
      case "RUN_FINISHED": {
        if (event.threadId !== threadId || event.runId !== run.id) fatal("RUN_FINISHED for another run");
        for (const name of [...lanes.keys()]) closeLane(name);
        if (items.text.size || items.reasoning.size || spans.size || [...tools.values()].some((tool) => tool.open)) {
          fatal("RUN_FINISHED with open items");
        }
        if (openSteps.length) note("run finished with open steps");
        if (run.live) {
          flush();
          finish = { ...outcome(event.outcome), result: event.result, usage: usageOf(event.usage) };
          live = "finished";
        }
        resetRun();
        return;
      }
      case "STEP_STARTED":
        openSteps.push(event.stepName as string);
        return;
      case "STEP_FINISHED": {
        const at = openSteps.lastIndexOf(event.stepName as string);
        if (at < 0) fatal("STEP_FINISHED without a matching STEP_STARTED");
        openSteps.splice(at, 1);
        if (run.live) steps++;
        return;
      }
      case "TEXT_MESSAGE_START":
        closeLane(laneId);
        startMessage("text", event.messageId as string, (event.role as string | undefined) ?? "assistant", laneId);
        return;
      case "TEXT_MESSAGE_CONTENT":
        return appendMessage("text", event.messageId as string, event.delta as string, event);
      case "TEXT_MESSAGE_END":
        return endMessage("text", event.messageId as string, event);
      case "TEXT_MESSAGE_CHUNK":
        return chunkMessage("text", event);
      case "REASONING_MESSAGE_START":
        closeLane(laneId);
        startMessage("reasoning", event.messageId as string, "reasoning", laneId);
        return;
      case "REASONING_MESSAGE_CONTENT":
        return appendMessage("reasoning", event.messageId as string, event.delta as string, event);
      case "REASONING_MESSAGE_END":
        return endMessage("reasoning", event.messageId as string, event);
      case "REASONING_MESSAGE_CHUNK":
        return chunkMessage("reasoning", event);
      case "REASONING_START":
        closeLane(laneId);
        flush();
        if (spans.has(event.messageId as string)) fatal("reasoning started twice");
        spans.add(event.messageId as string);
        return;
      case "REASONING_END":
        if (!spans.delete(event.messageId as string)) fatal("REASONING_END without REASONING_START");
        return;
      case "REASONING_ENCRYPTED_VALUE": {
        if (bytes(event.encryptedValue as string) > ENCRYPTED_LIMIT) fatal("encrypted reasoning is over the size limit");
        const target = event.subtype === "message" ? byId.get(event.entityId as string)
          : calls.get(event.entityId as string)?.call;
        if (!target) {
          note("dropped encrypted reasoning for an unknown " + String(event.subtype));
          return;
        }
        target.encryptedValue = event.encryptedValue;
        return;
      }
      case "TOOL_CALL_START":
        closeLane(laneId);
        return startTool(event.toolCallId as string, event.toolCallName as string,
          event.parentMessageId as string | undefined, laneId);
      case "TOOL_CALL_ARGS":
        return appendArgs(event.toolCallId as string, event.delta as string, event);
      case "TOOL_CALL_END":
        return endTool(event.toolCallId as string, event);
      case "TOOL_CALL_CHUNK":
        return chunkTool(event);
      case "TOOL_CALL_RESULT": {
        const toolCallId = event.toolCallId as string;
        const call = calls.get(toolCallId) ?? fatal("TOOL_CALL_RESULT for an unknown call");
        const tool = tools.get(toolCallId);
        if (tool?.open) {
          const open = lanes.get(tool.lane);
          if (open?.kind !== "tool" || open.id !== toolCallId) fatal("TOOL_CALL_RESULT before TOOL_CALL_END");
          closeLane(tool.lane);
        }
        if (answered.has(toolCallId) && !run.live) return;
        if (answered.has(toolCallId)) fatal("a second TOOL_CALL_RESULT for one call");
        if (byId.has(event.messageId as string)) fatal("TOOL_CALL_RESULT reuses a message id");
        add({ id: event.messageId as string, role: "tool", toolCallId, content: structuredClone(event.content) });
        answered.add(toolCallId);
        emit({ kind: "tool", callId: "agui:" + hash(threadId + toolCallId), name: cap(call.name), status: "done" });
        return;
      }
      case "STATE_SNAPSHOT":
        if (jsonBytes(event.snapshot) > STATE_LIMIT) fatal("STATE_SNAPSHOT is over the size limit");
        state = structuredClone(event.snapshot);
        return;
      case "STATE_DELTA": {
        const patched = applyPatch(state, event.delta, STATE_LIMIT);
        for (const op of patched.dropped) warn("patch-op:" + op, "dropped unknown patch op " + shown(op));
        if (patched.rolledBack) note("rolled back an inapplicable STATE_DELTA");
        state = patched.value;
        return;
      }
      case "MESSAGES_SNAPSHOT":
        return reconcile(event.messages as unknown[]);
      case "ACTIVITY_SNAPSHOT":
        return hold(event.messageId as string, event.activityType as string, event.content, event.replace !== false);
      case "ACTIVITY_DELTA": {
        const activity = activities.get(event.messageId as string);
        const patched = applyPatch(activity?.content ?? {}, event.patch, ACTIVITY_LIMIT);
        for (const op of patched.dropped) warn("patch-op:" + op, "dropped unknown patch op " + shown(op));
        if (!activity) {
          note("dropped ACTIVITY_DELTA for an unknown activity");
          return;
        }
        if (patched.rolledBack) note("rolled back an inapplicable ACTIVITY_DELTA");
        activity.content = patched.value;
        return;
      }
      case "RAW":
      case "CUSTOM":
        return;
      case "SUBAGENT_STARTED": {
        flush();
        const subagentRunId = event.subagentRunId as string;
        if (subagents.get(subagentRunId)?.open) fatal("SUBAGENT_STARTED twice");
        const row = "agui:sub:" + hash(threadId + subagentRunId);
        subagents.set(subagentRunId, { row, open: true });
        if (!run.live) return;
        const name = cap("agent: " + ((event.name as string | undefined) || "subagent"));
        liveSubagents.set(subagentRunId, { row, name, settled: false });
        out.push({ kind: "tool", callId: row, name, status: "running" });
        return;
      }
      case "SUBAGENT_FINISHED":
      case "SUBAGENT_ERROR": {
        const subagent = subagents.get(event.subagentRunId as string);
        if (!subagent?.open) fatal(type + " without SUBAGENT_STARTED");
        (subagent as { open: boolean }).open = false;
        const row = liveSubagents.get(event.subagentRunId as string);
        if (!row) return;
        row.settled = true;
        if (type === "SUBAGENT_FINISHED" && isObject(event.outcome) && event.outcome.type === "suspended") return;
        out.push({ kind: "tool", callId: row.row, name: row.name,
          status: type === "SUBAGENT_ERROR" ? "failed" : "done" });
        return;
      }
    }
  }

  return {
    push(raw) {
      if (ended) throw new AguiProtocolError("an event after the stream ended");
      if (invalid) throw new AguiProtocolError("an event after the stream became invalid");
      if (live === "failed") return out.splice(0);
      try {
        const event = validate(raw);
        if (event) handle(event);
      } catch (error) {
        invalid = true;
        if (error instanceof AguiProtocolError) throw error;
        throw new AguiProtocolError("the reducer could not process an event");
      }
      return out.splice(0);
    },
    end(how) {
      if (ended) return [];
      ended = true;
      if (live === "failed") return out.splice(0);
      flush();
      const lost = `Lost contact with ${label}; the run may still be going.`;
      if (how === "invalid" || invalid) {
        failRows();
        out.push({ kind: "fail", text: `${label} sent an invalid event stream.` });
      } else if (live === "finished" && finish && (how === "eof" || finish.kind !== "interrupt")) {
        const bound = finish.kind === "interrupt" ? finish.bound : new Set<string>();
        const unanswered = liveCalls.filter((call) => !answered.has(call.id) && !bound.has(call.id));
        failRows(bound);
        if (finish.kind === "cancelled") {
          out.push({ kind: "notice", text: `${label} stopped this run.` });
        } else {
          const names = [...new Set(unanswered.map((call) => cap(call.name)))];
          if (names.length) out.push({ kind: "notice", text: `${label} called a tool Yorozu doesn't provide (${names.join(", ")}).` });
          if (finish.kind === "interrupt") {
            interrupts = finish.interrupts;
            pendingToolCallIds = [...finish.bound];
            out.push({ kind: "interrupt", interrupts: structuredClone(finish.interrupts) });
          } else if (!sent) {
            if (typeof finish.result === "string" && finish.result.trim()) {
              out.push({ kind: "reply", text: clip(finish.result, TEXT_LIMIT) });
            } else {
              out.push({ kind: "notice", text: `${label} finished without a text reply.` });
            }
          }
        }
        out.push({ kind: "done", steps, ...(finish.usage && { usage: finish.usage }) });
      } else if (how === "stop") {
        failRows();
        out.push({ kind: "done", steps });
      } else {
        failRows();
        out.push({ kind: "notice", text: lost }, { kind: "fail", text: lost });
      }
      return out.splice(0);
    },
    checkpoint() {
      return structuredClone({
        threadId, messages, ...(state !== undefined && { state }), delivered: Object.fromEntries(delivered),
        hostIds: [...hostIds], interrupts, pendingToolCallIds,
      });
    },
  };
}

export function reduceAgui(options: AguiRunOptions, events: unknown[], how: AguiEnd = "eof") {
  const reducer = createAguiRun(options);
  const effects: AguiEffect[] = [];
  let error: AguiProtocolError | undefined;
  for (const event of events) {
    try {
      effects.push(...reducer.push(event));
    } catch (caught) {
      error = caught as AguiProtocolError;
      break;
    }
  }
  effects.push(...reducer.end(error ? "invalid" : how));
  return { effects, checkpoint: reducer.checkpoint(), error };
}
