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

type Claim = { holders: number; cancelled?: true };
const claims = new Map<string, Claim>();

export async function withdraw(messageId: string): Promise<boolean> {
  const cancelClaim = () => {
    const claim = claims.get(messageId);
    if (claim) claim.cancelled = true;
    return !!claim;
  };
  return cancelClaim() || (await store().delete(messageId)) !== false || cancelClaim();
}

export function runParked(signal: AbortSignal, run: (message: Message, attempt: number) => void): void {
  let busy = false;
  const tick = async () => {
    if (busy || signal.aborted) return;
    busy = true;
    try {
      const now = Date.now();
      for (const { value } of await store().entries()) {
        if (signal.aborted) break;
        if (value.due > now) continue;
        const { messageId } = value.message;
        const claim = claims.get(messageId) ?? { holders: 0 };
        claims.set(messageId, claim);
        claim.holders++;
        try {
          if ((await store().delete(messageId)) === false) continue;
          if (isSignIn(value.message.text)) continue;
          if (signal.aborted) {
            if (!claim.cancelled) await store().register(messageId, value);
            if (claim.cancelled) await store().delete(messageId);
            break;
          }
          if (!claim.cancelled) run(value.message, value.attempt);
        } finally {
          if (!--claim.holders) claims.delete(messageId);
        }
      }
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick().catch(() => {}), TICK_MS);
  signal.addEventListener("abort", () => clearInterval(timer), { once: true });
}
