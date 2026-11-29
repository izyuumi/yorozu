import type { Event } from "./envelope.js";
import { isTemporary } from "./retry.js";

export type FailureReason = "signin_expired" | "host_db_damaged" | "timed_out" | "model_unavailable";
export type FailureTag = { reason?: FailureReason; provider?: string };

const PROVIDER = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SIGNIN = /saved login looks expired|models auth login --provider/i;
const SIGNIN_PROVIDER = /models auth login --provider\s+(\S+)/i;
const SQLITE = /sqlite/i;
const DB = /SqliteIntegrityError|SQLITE_CORRUPT|integrity_check failed|database disk image is malformed|malformed inverted index/i;
const TIMEOUT = /ETIMEDOUT|\btimed out\b|\btimeout\b(?![\w=])/i;

export function failureReason(error: unknown): FailureTag {
  const parts = [String(error)];
  if (typeof error === "object" && error !== null) {
    const { name, code } = error as { name?: unknown; code?: unknown };
    for (const value of [name, code]) if (typeof value === "string" || typeof value === "number") parts.push(String(value));
  }
  const text = parts.join("\n").replace(/[‘’ʼ]/g, "'");
  if (SIGNIN.test(text)) {
    const id = SIGNIN_PROVIDER.exec(text)?.[1]?.replace(/[^a-z0-9]+$/i, "").toLowerCase();
    return id && PROVIDER.test(id) ? { reason: "signin_expired", provider: id } : { reason: "signin_expired" };
  }
  if (SQLITE.test(text) && DB.test(text)) return { reason: "host_db_damaged" };
  if (TIMEOUT.test(text)) return { reason: "timed_out" };
  if (isTemporary(error)) return { reason: "model_unavailable" };
  return {};
}

export function runFailed(error: unknown, message: string, convId: string, messageId: string): Event {
  let tag: FailureTag = {};
  try {
    tag = failureReason(error);
  } catch {}
  return { kind: "error", data: { code: "run_failed", message, convId, messageId, ...tag } };
}
