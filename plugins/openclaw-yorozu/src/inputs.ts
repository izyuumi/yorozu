import type { Event, InputCancel, InputDisposition, InputMode, InputSnapshot, InputState, Message } from "./envelope.js";
import { isSignIn, type Ledger, type RunRecord, type RunState } from "./ledger.js";
import { activityTurn, broadcast } from "./relay.js";
import { withdraw } from "./retry.js";
import { currentLedger } from "./runs.js";
import { dropTurn, hasTurn, onIdle, runningTurn } from "./turns.js";

const LIMIT = 10;
const QUERY_MAX = 50;
const CONTENT_MAX = 16 * 1024;
const SESSION_MAX = 64 * 1024;
const RETRY_MS = 5_000;
const STALE_MS = 30_000;
const WAITS: RunState[] = ["accepted", "handed", "parked"];
const NOTICES = ["Your followup has started.", "Your message is queued for a new turn"];

export const isQueueNotice = (payload: { text?: string; isStatusNotice?: boolean }): boolean =>
  payload.isStatusNotice === true && NOTICES.some((notice) => payload.text?.startsWith(notice));

export type Returned = { deferred?: "steer" | "followup"; refused?: boolean; replied?: boolean; failed?: boolean; parked?: boolean };
export type Dispatch = {
  signal: AbortSignal;
  mode?: InputMode;
  lifecycle?: {
    onAdopted(): void;
    onDeferred?(): boolean;
    onAbandoned(): void;
    onDropped(): void;
    onSettled(): void;
    onCancellationRetired(): void;
  };
  begin(): Promise<boolean>;
  refused(): boolean;
  refuse(reason: string): void;
  dropped(): void;
  settled(): void;
  started(): void;
  returned(result: Returned, wrapped: boolean): void;
  ended(): void;
};
type Run = (dispatch: Dispatch) => unknown;
type Item = {
  message: Message;
  mode: InputMode;
  external: boolean;
  at: number;
  run: Run;
  phase: "held" | "gated" | "flying" | "waiting" | "started";
  sent?: true;
  closing?: true;
  pending?: true;
  abandoned?: true;
  adopted?: true;
  ran?: true;
  returned?: true;
  refused?: true;
  backoff?: ReturnType<typeof setTimeout>;
  over?: true;
};
type Conv = {
  items: Map<string, Item>;
  held: Item[];
  gate?: Item;
  gated: { item?: Item; go: () => void }[];
  flying: number;
  controllers: Map<string, AbortController>;
  legacy: Set<string>;
  stale?: ReturnType<typeof setTimeout>;
  live?: string;
};

const convs = new Map<string, Conv>();
const told = new Map<string, number>();
const outside = new Map<string, Set<string>>();
const tails = new Map<string, Promise<unknown>>();

function serial<T>(convId: string, task: () => T | Promise<T>): Promise<T> {
  const next = (tails.get(convId) ?? Promise.resolve()).then(task, task);
  tails.set(convId, next);
  void next.catch(() => {}).then(() => {
    if (tails.get(convId) === next) tails.delete(convId);
  });
  return next;
}

export const tracked = (): number => convs.size;

function conv(convId: string): Conv {
  let c = convs.get(convId);
  if (!c) convs.set(convId, c = { items: new Map(), held: [], gated: [], flying: 0, controllers: new Map(), legacy: new Set() });
  return c;
}

const send = (data: InputState) => void broadcast([{ kind: "input_state", data }]);
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const cut = (text: string, size: number) => Buffer.from(text).subarray(0, Math.max(0, size)).toString().replace(/�$/, "");
const waits = (record?: RunRecord): boolean =>
  record?.input?.disposition === "waiting" && !record.input.cancel && WAITS.includes(record.state);

function content({ text, attachments, replyTo }: Message) {
  const over = () => bytes({ text, attachments, replyTo }) - CONTENT_MAX;
  const fields = () => ({ text, ...(attachments && { attachments }), ...(replyTo && { replyTo }) });
  if (over() <= 0) return fields();
  if (replyTo?.text) replyTo = { ...replyTo, text: cut(replyTo.text, 1024) };
  while (over() > 0 && text) text = cut(text, Buffer.byteLength(text) - over());
  if (over() > 0) attachments = undefined;
  return { ...fields(), truncated: true as const };
}

function entry(messageId: string, record: RunRecord, position?: number, full = false): InputState {
  const { mode, disposition, reason } = record.input!;
  return {
    convId: record.convId, messageId, ...(mode && { mode }), state: disposition,
    ...(position && { position }), ...(reason && { reason }), ...(full && record.body && content(record.body)),
  };
}

function waiting(convId?: string) {
  return (currentLedger()?.inputs() ?? [])
    .filter(({ record }) => record.input!.disposition === "waiting" && WAITS.includes(record.state) && (!convId || record.convId === convId))
    .sort((a, b) => Number(a.record.state !== "handed") - Number(b.record.state !== "handed") || a.record.at - b.record.at);
}

function announce(convId: string, ...fresh: string[]): void {
  for (const messageId of fresh) told.set(messageId, 0);
  waiting(convId).forEach(({ messageId, record }, index) => {
    if (!told.has(messageId) || told.get(messageId) === index + 1 || record.input!.cancel) return;
    told.set(messageId, index + 1);
    send(entry(messageId, record, index + 1, true));
  });
}

const quiet = (c: Conv, convId: string, self: Item) =>
  !c.gate && !c.flying && !c.legacy.size && !hasTurn(convId, self.message.messageId) &&
  ![...c.items.values()].some((item) => item.phase !== "held");

function openGate(c: Conv, item: Item): void {
  if (c.gate !== item) return;
  c.gate = undefined;
  for (const waiter of c.gated.splice(0)) waiter.go();
}

function leave(c: Conv, item: Item): void {
  const { messageId } = item.message;
  clearTimeout(item.backoff);
  if (c.items.get(messageId) === item) c.items.delete(messageId);
  if (item.over) c.controllers.delete(messageId);
  c.held = c.held.filter((held) => held !== item);
  c.gated = c.gated.filter((waiter) => waiter.item !== item);
  openGate(c, item);
}

function clearTurn(convId: string, messageId: string): void {
  if (dropTurn(convId, messageId)) activityTurn(convId, { kind: "gone" });
}

function began(c: Conv, item: Item, write = false): void {
  if (item.phase === "started" || item.over) return;
  const { convId, messageId } = item.message;
  item.phase = "started";
  item.pending = undefined;
  if (write) void currentLedger()?.setInput(messageId, convId, { mode: item.mode, disposition: "started" });
  told.delete(messageId);
  send({ convId, messageId, mode: item.mode, state: "started" });
  openGate(c, item);
  announce(convId);
}

async function finish(
  c: Conv, item: Item, disposition: Exclude<InputDisposition, "waiting" | "started">, reason?: string, silent = false,
): Promise<void> {
  if (item.over) return;
  item.over = true;
  const { convId, messageId } = item.message;
  const input = { mode: item.mode, disposition, ...(reason && { reason }) };
  const durable = await currentLedger()?.setInput(messageId, convId, input, disposition === "steered" ? undefined : "settled");
  leave(c, item);
  told.delete(messageId);
  if (!silent) send(durable || disposition === "steered" ? { convId, messageId, ...input, state: disposition } : { convId, messageId, mode: item.mode, state: "unknown" });
  announce(convId);
  check(convId);
}

async function folded(c: Conv, item: Item): Promise<void> {
  const { convId, messageId } = item.message;
  began(c, item);
  item.over = true;
  await currentLedger()?.setInput(messageId, convId, { mode: item.mode, disposition: "started" }, "settled");
  leave(c, item);
  check(convId);
}

function pump(convId: string): void {
  const c = convs.get(convId);
  const head = c?.held[0];
  if (!c || !head || head.backoff || head.closing || !quiet(c, convId, head)) return;
  if (!head.message.text.trim() && !head.external && outside.get(convId)?.size) return;
  c.held.shift();
  c.gate = head;
  if (head.external) head.sent = true;
  fly(c, head.message, head.run, head);
  announce(convId);
}

function check(convId: string): void {
  const c = convs.get(convId);
  if (!c) return;
  pump(convId);
  clearTimeout(c.stale);
  c.stale = undefined;
  if (c.legacy.size && !c.flying && !hasTurn(convId)) {
    c.stale = setTimeout(() => {
      c.legacy.clear();
      check(convId);
    }, STALE_MS);
    c.stale.unref();
  }
  if (!c.items.size && !c.gate && !c.gated.length && !c.flying && !c.controllers.size && !c.legacy.size && !c.live) convs.delete(convId);
}

onIdle(check);

function hold(c: Conv, item: Item): void {
  const later = c.held.findIndex((held) => held.at > item.at);
  c.held.splice(later < 0 ? c.held.length : later, 0, item);
}

function rehold(c: Conv, item: Item): void {
  const { convId, messageId } = item.message;
  const reason = item.mode === "steer" ? "steering-unavailable" : undefined;
  item.phase = "held";
  item.sent = item.refused = item.abandoned = item.returned = undefined;
  item.backoff = setTimeout(() => {
    item.backoff = undefined;
    pump(convId);
  }, RETRY_MS);
  item.backoff.unref();
  hold(c, item);
  void currentLedger()?.setInput(messageId, convId, { mode: item.mode, disposition: "waiting", ...(reason && { reason }) }, "accepted", { body: item.message });
  openGate(c, item);
  if (told.has(messageId)) announce(convId);
  else announce(convId, messageId);
  check(convId);
}

function gated(c: Conv, item: Item | undefined, go: () => void): void {
  if (!c.gate) return go();
  if (item) item.phase = "gated";
  c.gated.push({ item, go });
}

function fly(c: Conv, message: Message, run: Run, item?: Item): void {
  const { convId, messageId } = message;
  const controller = new AbortController();
  c.controllers.set(messageId, controller);
  if (item) item.phase = "flying";
  c.flying++;
  let result: unknown;
  try {
    result = run(dispatchOf(c, message, controller, item));
  } catch {
    result = undefined;
  }
  void Promise.resolve(result).catch(() => {}).finally(() => {
    c.flying--;
    if (item?.phase === "flying" && !item.over && !item.pending) leave(c, item);
    check(convId);
  });
}

function legacyDispatch(c: Conv, { convId, messageId }: Message, controller: AbortController): Dispatch {
  let ran = false;
  let gone = false;
  const left = (ended: boolean) => () => {
    gone = true;
    c.legacy.delete(messageId);
    if (ended || !ran) c.controllers.delete(messageId);
    check(convId);
  };
  return {
    signal: controller.signal, begin: async () => true, refused: () => false, refuse() {},
    dropped: left(false), settled: left(false), ended: left(true),
    started() { ran = true; },
    returned({ deferred }) { if (deferred === "followup" && !gone) c.legacy.add(messageId); },
  };
}

function dispatchOf(c: Conv, message: Message, controller: AbortController, item?: Item): Dispatch {
  if (!item) return legacyDispatch(c, message, controller);
  const { convId, messageId } = message;
  const { mode } = item;
  const mine = () => !item.over && c.items.get(messageId) === item;
  const dropped = () => void finish(c, item, "dropped", "queue-full");
  return {
    signal: controller.signal,
    mode,
    lifecycle: {
      onAdopted() { item.adopted = true; },
      ...(!message.text.trim() && !item.external && { onDeferred() { item.refused = true; return false; } }),
      onAbandoned() { item.abandoned = true; },
      onDropped: dropped,
      onSettled() {
        if (!mine() || item.ran || (item.refused && !item.pending)) return;
        if (item.abandoned) return void (item.phase !== "started" && finish(c, item, item.pending ? "cancelled" : "dropped", item.pending ? undefined : "refused"));
        if (item.adopted) return void folded(c, item);
        if (item.phase === "waiting") void finish(c, item, "unknown");
      },
      onCancellationRetired() { if (item.adopted && mine()) began(c, item, true); },
    },
    begin: () => serial(convId, () => {
      const record = currentLedger()?.get(messageId);
      const go = mine() && !item.closing && (!record?.input || waits(record));
      if (go) item.sent = true;
      return go;
    }),
    refused: () => item.refused === true,
    refuse: (reason) => void finish(c, item, "dropped", reason),
    dropped,
    settled() {},
    started() {
      item.ran = true;
      began(c, item);
    },
    returned({ deferred, refused, replied, failed, parked }, wrapped) {
      item.returned = true;
      if (item.over || item.phase === "started" || item.refused) return;
      if (deferred === "steer") return void finish(c, item, "steered");
      if (deferred === "followup") {
        item.phase = "waiting";
        if (item.pending) return;
        const reason = mode === "steer" ? "steering-unavailable" : undefined;
        void currentLedger()?.setInput(messageId, convId, { mode, disposition: "waiting", ...(reason && { reason }) });
        return announce(convId, messageId);
      }
      if (parked) return item.pending ? void finish(c, item, "unknown") : leave(c, item);
      if (refused) return void finish(c, item, "dropped", "refused");
      if (failed) return void finish(c, item, "dropped", "refused", true);
      if (!wrapped && replied) return began(c, item, true);
      void finish(c, item, "unknown");
    },
    ended() {
      c.controllers.delete(messageId);
      if (item.refused && item.phase !== "started" && !item.over) return item.pending ? void finish(c, item, "cancelled") : rehold(c, item);
      leave(c, item);
      check(convId);
    },
  };
}

function enter(ledger: Ledger, message: Message, mode: InputMode, run: Run, external: boolean): unknown {
  const { convId, messageId } = message;
  const record = ledger.get(messageId);
  if (convs.get(convId)?.items.has(messageId)) return;
  if (record?.input && !waits(record)) return clearTurn(convId, messageId);
  if (!record?.input) void ledger.setInput(messageId, convId, { mode, disposition: "waiting" }, record?.state ?? "accepted", { body: message });
  const full = waiting(convId).filter((row) => row.messageId !== messageId).length >= LIMIT;
  const admitted = () => {
    const c = conv(convId);
    const item: Item = { message, mode, external, at: record?.at ?? Date.now(), run, phase: "held" };
    c.items.set(messageId, item);
    const free = quiet(c, convId, item) && !outside.get(convId)?.size;
    if (mode === "steer" && !external && (message.text.trim() || free)) return gated(c, item, () => fly(c, message, run, item));
    hold(c, item);
    pump(convId);
    if (item.phase !== "held") return;
    if (mode === "steer") void ledger.setInput(messageId, convId, { mode, disposition: "waiting", reason: "steering-unavailable" });
    announce(convId, messageId);
  };
  if (!full) return admitted();
  return ledger.setInput(messageId, convId, { mode, disposition: "dropped", reason: "queue-full" }, "settled").then((durable) => {
    if (!durable) return admitted();
    send({ convId, messageId, mode, state: "dropped", reason: "queue-full" });
  });
}

export function admit(message: Message, run: Run, options: { external?: boolean } = {}): void {
  const { convId } = message;
  const ledger = currentLedger();
  const mode = ledger && !isSignIn(message.text) ? message.mode : undefined;
  if (!ledger || !mode) {
    const c = conv(convId);
    return gated(c, undefined, () => fly(c, message, run));
  }
  void serial(convId, () => enter(ledger, message, mode, run, !!options.external)).catch(() => {});
}

async function cancelItem(ledger: Ledger, c: Conv, item: Item, stop = false): Promise<void> {
  const { convId, messageId } = item.message;
  const { mode } = item;
  if (item.over || item.pending) return;
  if (item.phase === "started") return stop ? undefined : send({ convId, messageId, mode, state: "started" });
  if (!item.sent) {
    item.closing = true;
    const durable = await ledger.setInput(messageId, convId, { mode, disposition: "cancelled" }, "settled");
    item.closing = undefined;
    if (!durable) return send({ convId, messageId, mode, state: "unknown" });
    item.over = true;
    leave(c, item);
    told.delete(messageId);
    send({ convId, messageId, mode, state: "cancelled" });
    return announce(convId);
  }
  item.pending = true;
  const input = ledger.get(messageId)?.input ?? { mode, disposition: "waiting" as const };
  if (!(await ledger.setInput(messageId, convId, { ...input, cancel: true }, undefined, { requeued: true }))) {
    item.pending = undefined;
    return send({ convId, messageId, mode, state: "unknown" });
  }
  if (item.pending) c.controllers.get(messageId)?.abort();
}

async function cancelRecord(ledger: Ledger, messageId: string, record: RunRecord): Promise<void> {
  const { convId } = record;
  const mode = record.input?.mode;
  const cancelled = (await withdraw(messageId)) &&
    (await ledger.setInput(messageId, convId, { ...(mode && { mode }), disposition: "cancelled" }, "settled"));
  if (cancelled) {
    told.delete(messageId);
    clearTurn(convId, messageId);
  }
  send({ convId, messageId, ...(mode && { mode }), state: cancelled ? "cancelled" : "unknown" });
  announce(convId);
}

async function cancelOne(ledger: Ledger, convId: string, messageId: string, answer: (data: InputState) => void): Promise<void> {
  const item = convs.get(convId)?.items.get(messageId);
  if (item) return cancelItem(ledger, conv(convId), item);
  const record = ledger.get(messageId);
  if (!record) {
    await ledger.setInput(messageId, convId, { disposition: "unknown" }, "settled");
    return answer({ convId, messageId, state: "unknown" });
  }
  if (record.convId !== convId || !record.input) return answer({ convId, messageId, state: "unknown" });
  if (record.input.disposition !== "waiting") return answer(entry(messageId, record));
  if (!waits(record)) return answer({ ...entry(messageId, record), state: "unknown" });
  return cancelRecord(ledger, messageId, record);
}

async function stop(ledger: Ledger, convId: string, owner?: AbortController): Promise<void> {
  const c = convs.get(convId);
  const stray = waiting(convId).filter((row) => !c?.items.has(row.messageId) && !row.record.input!.cancel);
  await Promise.all([
    ...[...c?.items.values() ?? []].map((item) => cancelItem(ledger, c!, item, true)),
    ...stray.map((row) => cancelRecord(ledger, row.messageId, row.record)),
  ]);
  owner?.abort();
}

export async function cancel({ convId, messageId }: InputCancel, reply: (events: Event[]) => unknown): Promise<void> {
  const ledger = currentLedger();
  const answer = (data: InputState) => void reply([{ kind: "input_state", data }]);
  if (!ledger) return messageId ? answer({ convId, messageId, state: "unknown" }) : undefined;
  const c = convs.get(convId);
  const owner = c?.controllers.get(runningTurn(convId)?.messageId ?? c.live ?? "");
  try {
    await serial(convId, () => messageId ? cancelOne(ledger, convId, messageId, answer) : stop(ledger, convId, owner));
  } finally {
    check(convId);
  }
}

export function stateOf(messageId: string): Event | undefined {
  const record = currentLedger()?.get(messageId);
  if (!record?.input) return undefined;
  const position = waiting(record.convId).findIndex((row) => row.messageId === messageId) + 1;
  const data = entry(messageId, record, position, position > 0);
  return { kind: "input_state", data: position || data.state !== "waiting" ? data : { ...data, state: "unknown" } };
}

export function snapshot(convId?: string, messageIds?: string[]): Event {
  const positions = new Map<string, number>();
  const inputs = waiting(convId).map(({ messageId, record }) => {
    const position = (positions.get(record.convId) ?? 0) + 1;
    positions.set(record.convId, position);
    return entry(messageId, record, position, !!convId);
  });
  const queried = messageIds?.slice(0, QUERY_MAX);
  const ended = (currentLedger()?.inputs() ?? [])
    .filter(({ messageId, record }) => record.input!.disposition !== "waiting" && (!convId || record.convId === convId) &&
      (!queried || queried.includes(messageId)))
    .reverse().map(({ messageId, record }) => entry(messageId, record));
  const data: InputSnapshot = { ...(convId && { convId }), inputs, ended, ...(queried && { queried }) };
  const most = queried ? ended.length : convId ? 50 : 100;
  if (ended.length > most) Object.assign(data, { ended: ended.slice(0, most), more: true });
  if (!convId) {
    if (inputs.length > 100) Object.assign(data, { inputs: inputs.slice(0, 100), more: true });
    while (bytes(data) > SESSION_MAX && (data.ended.pop() ?? data.inputs.pop())) data.more = true;
  }
  return { kind: "input_snapshot", data };
}

export function turnStarted({ convId, messageId }: Message): void {
  const c = convs.get(convId);
  if (!c) return;
  c.live = messageId;
  const item = c.items.get(messageId);
  if (item) began(c, item);
}

export function turnEnded({ convId, messageId }: Message): void {
  const c = convs.get(convId);
  if (!c) return;
  c.controllers.delete(messageId);
  c.legacy.delete(messageId);
  if (c.live === messageId) c.live = undefined;
  const item = c.items.get(messageId);
  if (item?.pending && item.phase !== "started") void finish(c, item, "cancelled");
  else if (item) leave(c, item);
  check(convId);
}

export function agentEvent(event: { runId: string; stream: string; data: Record<string, unknown>; sessionKey?: string }): void {
  const convId = /:thread:([0-9a-f-]{36})$/.exec(event.sessionKey ?? "")?.[1];
  if (!convId || event.stream !== "lifecycle") return;
  const runs = outside.get(convId) ?? new Set<string>();
  if (event.data.phase === "start") outside.set(convId, runs.add(event.runId));
  if (event.data.phase !== "end" && event.data.phase !== "error") return;
  runs.delete(event.runId);
  if (!runs.size) outside.delete(convId);
  const head = convs.get(convId)?.held[0];
  if (head?.backoff) {
    clearTimeout(head.backoff);
    head.backoff = undefined;
  }
  pump(convId);
}
