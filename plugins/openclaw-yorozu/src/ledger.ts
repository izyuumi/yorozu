import type { Keyed } from "./cards.js";
import type { Event, InputDisposition, InputMode, Message } from "./envelope.js";

export type RunState = "accepted" | "handed" | "started" | "parked" | "interrupted" | "settled";
export type InputRecord = { mode?: InputMode; disposition: InputDisposition; reason?: string; cancel?: true };
export type RunRecord = {
  convId: string;
  at: number;
  boot: string;
  state: RunState;
  body?: Message;
  deviceKey?: string;
  requeued?: true;
  afterReturn?: true;
  input?: InputRecord;
};
export type Store<T> = Keyed<T> & { entries(): Promise<{ key: string; value: T }[]> };
type Seen = "found" | "missing" | "unreadable";
export type TurnStatus = "gone" | "replied" | "open";
export type Claim = "fresh" | "duplicate" | "unavailable";
export const isSignIn = (text: string): boolean => /^\/login(?:@\S+)?(?:\s|$)/i.test(text.trim());
export type LedgerDeps = {
  runs: () => Store<RunRecord>;
  now: () => number;
  bootId: string;
  log: { info(line: string): void; warn(line: string): void };
  inTranscript: (convId: string, messageId: string) => Seen | Promise<Seen>;
  turnStatus?: (convId: string, messageId: string, since: number) => TurnStatus | Promise<TurnStatus>;
  handDeadlineMs?: number;
  transcriptTimeoutMs?: number;
};
export type Ledger = {
  load(): Promise<"loaded" | "degraded">;
  counts(): string[];
  sweep(requeue: (message: Message) => Promise<void>, parked?: (messageId: string) => Promise<boolean>): Promise<void>;
  report(deviceKey: string): Promise<Event[]>;
  reported(messageIds: string[]): void;
  claim(message: Message, deviceKey?: string): Claim | Promise<Claim>;
  handing(messageId: string, convId: string): Promise<void>;
  runStarted(messageId: string, attempt: number, afterReturn: boolean): void;
  dispatchReturned(messageId: string, deferred: unknown, started: boolean): void;
  turnEnded(messageId: string, convId: string, outcome: { parked: boolean; queued: boolean }): void;
  get(messageId: string): RunRecord | undefined;
  inputs(): { messageId: string; record: RunRecord }[];
  setInput(messageId: string, convId: string, input: InputRecord, state?: RunState, extra?: Partial<RunRecord>): Promise<boolean>;
  idle(): Promise<void>;
};

const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 10_000;
export const AWAITING_WINDOW_MS = 10 * 60 * 1000;
export const INTERRUPTED = "interrupted by a host restart";
const KEEPS_BODY: RunState[] = ["accepted", "handed", "parked"];
const OUTCOMES: InputDisposition[] = ["cancelled", "dropped", "unknown"];

export function createLedger({ runs, now, bootId, log, inTranscript, turnStatus, handDeadlineMs = 2000, transcriptTimeoutMs = 1500 }: LedgerDeps): Ledger {
  const records = new Map<string, RunRecord>();
  const confirmed = new Map<string, RunRecord | undefined>();
  const pending = new Map<string, Promise<void>>();
  const checks = new Map<string, Promise<Seen>>();
  const reporting = new Set<string>();
  let loading: ReturnType<Ledger["load"]> | undefined;
  let degraded = false;
  let countLines: string[] = [];
  let sweptAt = Infinity;

  function persist(messageId: string, operation: () => Promise<unknown>, failed?: () => void): Promise<void> {
    const write = async () => {
      try {
        await operation();
      } catch (error) {
        failed?.();
        log.warn(`yorozu: run ledger write failed: ${String(error)}`);
      }
    };
    const previous = pending.get(messageId);
    const next = previous ? previous.then(write) : write();
    pending.set(messageId, next);
    void next.then(() => {
      if (pending.get(messageId) === next) pending.delete(messageId);
    });
    return next;
  }

  function write(messageId: string, convId: string, state: RunState, at = now(), extra: Partial<RunRecord> = {}, failed?: () => void): Promise<void> {
    const previous = records.get(messageId);
    const input = extra.input ?? previous?.input;
    const waits = input?.disposition === "waiting" && !input.cancel;
    const body = KEEPS_BODY.includes(state) && (!extra.requeued || waits) ? extra.body ?? previous?.body : undefined;
    const deviceKey = extra.deviceKey ?? previous?.deviceKey;
    const value: RunRecord = {
      convId, at: previous?.at ?? at, boot: bootId, state,
      ...(body && { body }),
      ...(deviceKey && { deviceKey }),
      ...((extra.requeued || previous?.requeued) && { requeued: true as const }),
      ...((extra.afterReturn || previous?.afterReturn) && { afterReturn: true as const }),
      ...(input && { input }),
    };
    records.set(messageId, value);
    return persist(messageId, () => runs().register(messageId, value), failed);
  }

  function bounded(written: Promise<void>, messageId: string, state: RunState): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        log.warn(`yorozu: run ledger write slow ${messageId} ${state}`);
        resolve();
      }, handDeadlineMs).unref();
    });
    return Promise.race([written, deadline]).finally(() => clearTimeout(timer));
  }

  function within<T>(work: () => T | Promise<T>, onTimeout: () => T): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(onTimeout()), transcriptTimeoutMs).unref();
    });
    return Promise.race([Promise.resolve().then(work), timeout]).finally(() => clearTimeout(timer));
  }

  function dropOwed(messageId: string, record: RunRecord, why: "too old" | "trimmed"): void {
    if (record.state === "interrupted" && record.deviceKey) log.info(`yorozu: turn interrupted expired ${messageId} ${why}`);
  }

  function trim(): void {
    for (const [id, record] of records) {
      if (records.size <= MAX_ENTRIES) break;
      records.delete(id);
      dropOwed(id, record, "trimmed");
    }
  }

  function startupCounts(): string[] {
    const byBoot = new Map<string, Record<"accepted" | "handed" | "started" | "parked", number>>();
    for (const { boot, state } of records.values()) {
      if (boot === bootId || state === "settled" || state === "interrupted") continue;
      const counts = byBoot.get(boot) ?? { accepted: 0, handed: 0, started: 0, parked: 0 };
      counts[state]++;
      byBoot.set(boot, counts);
    }
    return Array.from(byBoot, ([boot, { accepted, handed, started, parked }]) =>
      `yorozu: restart ledger ${boot}: not handed ${accepted}, handed not started ${handed}, started ${started}, parked ${parked}`);
  }

  async function load(): ReturnType<Ledger["load"]> {
    let rows: Awaited<ReturnType<Store<RunRecord>["entries"]>>;
    try {
      rows = await runs().entries();
    } catch (error) {
      degraded = true;
      log.warn(`yorozu: run ledger unavailable: ${String(error)}`);
      return "degraded";
    }
    const at = now();
    const expired: Promise<void>[] = [];
    for (const { key, value } of rows.sort((a, b) => a.value.at - b.value.at)) {
      if (value.at < at - MAX_AGE_MS) {
        dropOwed(key, value, "too old");
        expired.push(persist(key, () => runs().delete(key)));
      } else records.set(key, value);
    }
    trim();
    countLines = startupCounts();
    await Promise.all(expired);
    return "loaded";
  }

  function transcript(convId: string, messageId: string): Promise<Seen> {
    let check = checks.get(messageId);
    if (!check) {
      check = within(() => inTranscript(convId, messageId), (): Seen => {
        log.warn(`yorozu: run ledger transcript check slow ${messageId}`);
        return "unreadable";
      }).catch((): Seen => "unreadable").finally(() => checks.delete(messageId));
      checks.set(messageId, check);
    }
    return check;
  }

  const earlierAccepted = (record?: RunRecord) => record?.state === "accepted" && record.boot !== bootId;

  function claim(message: Message, deviceKey?: string): Claim | Promise<Claim> {
    const { messageId, convId } = message;
    const at = now();
    for (const [id, value] of records) {
      if (value.at < at - MAX_AGE_MS) {
        records.delete(id);
        dropOwed(id, value, "too old");
      }
    }
    trim();
    const previous = records.get(messageId);
    if (previous && !earlierAccepted(previous)) return decide(message, at, deviceKey);
    return transcript(convId, messageId).then((seen) => decide(message, at, deviceKey, seen));
  }

  function fresh(messageId: string, written: Promise<void>): Promise<Claim> {
    trim();
    return bounded(written, messageId, "accepted").then((): Claim => "fresh");
  }

  function decide(message: Message, at: number, deviceKey?: string, seen?: Seen): Claim | Promise<Claim> {
    const { messageId, convId } = message;
    const previous = records.get(messageId);
    if (earlierAccepted(previous) && isSignIn(message.text)) {
      void write(messageId, convId, "settled");
      return "duplicate";
    }
    if (earlierAccepted(previous) && (previous!.requeued || seen !== "missing" || at - previous!.at > AWAITING_WINDOW_MS)) {
      const why = seen === "found" ? "already in transcript" : seen === "unreadable" ? "transcript unreadable" : previous!.requeued ? "requeued before" : "too old";
      log.info(`yorozu: duplicate message skipped ${messageId} accepted boot earlier ${why}`);
      void write(messageId, convId, "interrupted", undefined, deviceKey && !previous!.deviceKey ? { deviceKey } : {});
      return "duplicate";
    }
    if (earlierAccepted(previous)) {
      const extra = { body: message, ...(deviceKey || previous!.deviceKey ? { deviceKey: deviceKey ?? previous!.deviceKey } : {}) };
      return mark(messageId, previous!, "accepted", extra).then((marked): Claim => {
        if (marked) log.info(`yorozu: duplicate message rerun ${messageId} accepted boot earlier never handed`);
        return marked ? "fresh" : "duplicate";
      });
    }
    if (!previous && seen === "found") {
      log.info(`yorozu: duplicate message skipped ${messageId} already in transcript`);
      void write(messageId, convId, "settled", at, deviceKey ? { deviceKey } : {});
      return "duplicate";
    }
    if (!previous && seen === "unreadable") {
      log.warn("yorozu: run ledger transcript check failed: unreadable");
    }
    if (previous) {
      log.info(`yorozu: duplicate message skipped ${messageId} ${previous.state} boot ${previous.boot === bootId ? "same" : "earlier"}`);
      return "duplicate";
    }
    if (isSignIn(message.text)) {
      let durable = true;
      const settled = write(messageId, convId, "settled", at, { deviceKey }, () => { durable = false; });
      trim();
      return settled.then(() => durable ? "fresh" : "unavailable");
    }
    return fresh(messageId, write(messageId, convId, "accepted", at, {
      body: message, ...(deviceKey && { deviceKey }), ...(message.mode && { input: { mode: message.mode, disposition: "waiting" as const } }),
    }));
  }

  async function setInput(messageId: string, convId: string, input: InputRecord, state?: RunState, extra: Partial<RunRecord> = {}): Promise<boolean> {
    const previous = records.get(messageId);
    const outcome = OUTCOMES.includes(input.disposition) && !confirmed.has(messageId);
    if (outcome) confirmed.set(messageId, previous);
    let durable = true;
    const written = write(messageId, convId, state ?? previous?.state ?? "settled", undefined, { ...extra, input }, () => { durable = false; });
    const value = records.get(messageId);
    await written;
    if (!durable && records.get(messageId) === value) {
      if (previous) records.set(messageId, previous);
      else records.delete(messageId);
    }
    if (outcome) confirmed.delete(messageId);
    return durable;
  }

  const shown = (messageId: string) => confirmed.has(messageId) ? confirmed.get(messageId) : records.get(messageId);

  async function mark(messageId: string, record: RunRecord, state: RunState, extra: Partial<RunRecord> = {}): Promise<boolean> {
    let marked = true;
    await write(messageId, record.convId, state, undefined, { ...extra, requeued: true }, () => { marked = false; });
    if (marked) return true;
    records.set(messageId, record);
    log.warn(`yorozu: not requeued after restart ${messageId} marker not written`);
    let owed = true;
    await write(messageId, record.convId, "interrupted", undefined, {}, () => { owed = false; });
    if (owed) log.info(`yorozu: turn interrupted ${messageId} requeue marker not written`);
    else records.set(messageId, record);
    return false;
  }

  async function sweepOne(
    messageId: string, record: RunRecord, requeue: (message: Message) => Promise<void>, parked: (messageId: string) => Promise<boolean>,
  ): Promise<void> {
    const { convId, state } = record;
    const owe = (why: string) => {
      log.info(`yorozu: turn interrupted ${messageId} ${why}`);
      return write(messageId, convId, "interrupted");
    };
    const settle = (why: string) => {
      log.info(`yorozu: turn not reported ${messageId} ${why}`);
      return write(messageId, convId, "settled");
    };
    if (state !== "accepted" && state !== "handed" && state !== "started") return;
    if (record.input?.cancel) {
      log.info(`yorozu: cancel not confirmed before restart ${messageId}`);
      const { mode } = record.input;
      return write(messageId, convId, "settled", undefined, { input: { ...(mode && { mode }), disposition: "unknown" } });
    }
    if (record.body && isSignIn(record.body.text)) return settle("sign-in");
    if (!record.deviceKey) return settle("no device");
    if (state === "started") return record.afterReturn ? settle("follow-up") : owe("started");
    if (record.requeued) {
      if (record.input?.disposition === "waiting" && record.body && (await parked(messageId).catch(() => false))) {
        let kept = true;
        await write(messageId, convId, state, undefined, {}, () => { kept = false; });
        if (kept) return log.info(`yorozu: retry copy kept after restart ${messageId} ${state}`);
        records.set(messageId, record);
      }
      return owe("requeued before");
    }
    const seen = await transcript(convId, messageId);
    if (records.get(messageId) !== record) return;
    if (seen === "found") return owe("already in transcript");
    if (seen === "unreadable") return owe("transcript unreadable");
    if (now() - record.at > AWAITING_WINDOW_MS) return owe("too old");
    if (!record.body) return settle("no body");
    if (!(await mark(messageId, record, state))) return;
    try {
      await requeue(record.body);
    } catch (error) {
      log.warn(`yorozu: not requeued after restart ${messageId} retry copy not written: ${String(error)}`);
      return owe("retry copy not written");
    }
    log.info(`yorozu: requeued after restart ${messageId} ${state}`);
  }

  async function sweep(requeue: (message: Message) => Promise<void>, parked: (messageId: string) => Promise<boolean> = async () => false): Promise<void> {
    if (degraded) return;
    sweptAt = now();
    for (const [messageId, record] of [...records]) {
      if (record.boot === bootId) continue;
      try {
        await sweepOne(messageId, record, requeue, parked);
      } catch (error) {
        log.warn(`yorozu: restart sweep failed ${messageId}: ${String(error)}`);
      }
    }
  }

  async function report(deviceKey: string): Promise<Event[]> {
    const events: Event[] = [];
    for (const [messageId, record] of [...records]) {
      if (record.state !== "interrupted" || record.deviceKey !== deviceKey || reporting.has(messageId)) continue;
      reporting.add(messageId);
      try {
        const { convId } = record;
        const status = turnStatus ? await within<TurnStatus | "slow">(() => turnStatus(convId, messageId, sweptAt), () => "slow") : "open";
        if (status === "slow") {
          log.warn(`yorozu: turn report check slow ${messageId}`);
          continue;
        }
        if (records.get(messageId)?.state !== "interrupted") continue;
        if (status !== "open") {
          log.info(`yorozu: turn not reported ${messageId} ${status === "gone" ? "session gone" : "reply arrived"}`);
          void write(messageId, convId, "settled");
        } else {
          events.push({ kind: "error", data: { code: "run_failed", message: INTERRUPTED, convId, messageId, reason: "interrupted" } });
        }
      } catch (error) {
        log.warn(`yorozu: turn report check failed ${messageId}: ${String(error)}`);
      } finally {
        reporting.delete(messageId);
      }
    }
    return events;
  }

  return {
    load: () => loading ??= load(),
    counts: () => [...countLines],
    sweep,
    report,
    reported(messageIds) {
      for (const messageId of messageIds) {
        const record = records.get(messageId);
        if (record?.state !== "interrupted") continue;
        log.info(`yorozu: turn interrupted reported ${messageId}`);
        void write(messageId, record.convId, "settled");
      }
    },
    claim,
    handing: (messageId, convId) => bounded(write(messageId, convId, "handed"), messageId, "handed"),
    runStarted(messageId, attempt, afterReturn) {
      log.info(`yorozu: run started ${messageId} attempt ${attempt} boot ${bootId}`);
      if (afterReturn) log.info(`yorozu: follow-up started after dispatch ${messageId}`);
      const record = records.get(messageId);
      if (record?.state !== "handed") return;
      const mode = record.input?.mode;
      void write(messageId, record.convId, "started", undefined, {
        ...(afterReturn && { afterReturn: true as const }),
        ...(record.input && { input: { ...(mode && { mode }), disposition: "started" as const } }),
      });
    },
    dispatchReturned(messageId, deferred, started) {
      const value = deferred === "steer" || deferred === "followup" ? deferred
        : deferred == null ? "none" : `other:${String(deferred)}`;
      log.info(`yorozu: dispatch returned ${messageId} deferred ${value} started ${started}`);
    },
    turnEnded(messageId, convId, { parked, queued }) {
      if (parked || !queued) void write(messageId, convId, parked ? "parked" : "settled");
    },
    get: shown,
    inputs: () => [...records.keys()].flatMap((messageId) => {
      const record = shown(messageId);
      return record?.input ? [{ messageId, record }] : [];
    }),
    setInput,
    async idle() {
      while (pending.size || checks.size) await Promise.allSettled([...pending.values(), ...checks.values()]);
    },
  };
}
