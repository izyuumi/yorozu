import type { Event } from "./envelope.js";
import { isTemporary } from "./retry.js";

export type FailureReason =
  | "signin_expired" | "host_db_damaged" | "timed_out" | "model_unavailable" | "context_overflow" | "request_too_large";
export type FailureTag = { reason?: FailureReason; provider?: string };

const PROVIDER = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SIGNIN = /saved login looks expired|models auth login --provider/i;
const SIGNIN_PROVIDER = /models auth login --provider\s+(\S+)/i;
const SQLITE = /sqlite/i;
const DB = /SqliteIntegrityError|SQLITE_CORRUPT|integrity_check failed|database disk image is malformed|malformed inverted index/i;
const TIMEOUT = /ETIMEDOUT|\btimed out\b|\btimeout\b(?![\w=])/i;
const OVERFLOW =
  /prompt (?:is )?too long|context[ _-]overflow|context[ _-](?:length|window)[ _-]exceeded|maximum context length|\b(?:exceed\w*|beyond|over|ran out of room in)\b[\w' ]{0,40}\bcontext[ _-]window|input is too long|input length and \W?max_tokens\W? exceed context limit/i;
const TOO_LARGE =
  /(?:^(?:[\w.]{0,40}(?:error|exception): ?)?(?:[^\n\d:]{0,40}(?:error|exception|failed) ?: ?)?|\bHTTP\/?[\d.]{0,8} {1,3}|\bstatus(?:[ _-]?code)?(?: {0,3}[:=])? {0,3})413\b(?! {0,3}(?:s|ms|sec\w*|minutes?)\b)|request[ _-]too[ _-]large|payload too large|request entity too large|request exceeds the maximum size/im;

export function failureReason(error: unknown): FailureTag {
  const parts = [String(error)];
  let status: unknown;
  if (typeof error === "object" && error !== null) {
    const { name, code } = error as { name?: unknown; code?: unknown };
    for (const value of [name, code]) if (typeof value === "string" || typeof value === "number") parts.push(String(value));
    const { status: s, statusCode } = error as { status?: unknown; statusCode?: unknown };
    status = s ?? statusCode;
  }
  const text = parts.join("\n").replace(/[‘’ʼ]/g, "'");
  if (SIGNIN.test(text)) {
    const id = SIGNIN_PROVIDER.exec(text)?.[1]?.replace(/[^a-z0-9]+$/i, "").toLowerCase();
    return id && PROVIDER.test(id) ? { reason: "signin_expired", provider: id } : { reason: "signin_expired" };
  }
  if (SQLITE.test(text) && DB.test(text)) return { reason: "host_db_damaged" };
  if (TIMEOUT.test(text)) return { reason: "timed_out" };
  if (OVERFLOW.test(text)) return { reason: "context_overflow" };
  if (TOO_LARGE.test(text) || status === 413 || status === "413") return { reason: "request_too_large" };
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
