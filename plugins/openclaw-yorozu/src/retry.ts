import { exclusive, settle } from "./deleted.js";
import type { Message } from "./envelope.js";
import { isSignIn } from "./ledger.js";
import { yorozuRuntime } from "./runtime.js";

type Parked = { message: Message; attempt: number; due: number };

const store = () =>
  yorozuRuntime.getRuntime().state.openKeyedStore<Parked>({ namespace: "retry", retention: "retained" });

const DELAYS_MS = [5_000, 15_000, 30_000, 60_000, 120_000];
const TICK_MS = 5_000;

export function isTemporary(error: unknown): boolean {
  if ((error as { admissionBlocked?: unknown } | undefined)?.admissionBlocked === true) return true;
  return /replacement is in progress|overloaded|rate.?limit|\b(429|503|529)\b|temporarily unavailable|ECONNRESET|ETIMEDOUT/i.test(
    String(error),
  );
}

export async function park(message: Message, attempt: number, keep: () => boolean = () => true): Promise<boolean> {
  const delay = DELAYS_MS[attempt];
  if (delay === undefined || !keep()) return false;
  await store().register(message.messageId, { message, attempt: attempt + 1, due: Date.now() + delay });
  if (keep()) return true;
  await store().delete(message.messageId);
  return false;
}

export async function requeue(message: Message): Promise<void> {
  await store().register(message.messageId, { message, attempt: 1, due: Date.now() });
}

export function runParked(
  signal: AbortSignal,
  run: (message: Message, attempt: number) => Promise<void> | void,
  discard: (message: Message) => void = () => {},
  prepare?: (message: Message) => Promise<boolean>,
): void {
  let busy = false;
  const tick = async () => {
    if (busy || signal.aborted) return;
    busy = true;
    try {
      const now = Date.now();
      for (const { value } of await store().entries()) {
        if (signal.aborted) break;
        if (value.due > now) continue;
        const { message } = value;
        await exclusive(message.convId, async () => {
          const state = await settle(message.convId);
          if (state === "pending") return;
          const current = state === "live" && (!prepare || await prepare(message));
          if ((await store().delete(message.messageId)) === false) return;
          if (state === "deleted") return discard(message);
          if (!current || isSignIn(message.text)) return;
          if (signal.aborted) return store().register(message.messageId, value);
          await run(message, value.attempt);
        });
      }
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick().catch(() => {}), TICK_MS);
  signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}
