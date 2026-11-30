import { createHash } from "node:crypto";
import type { Keyed } from "./cards.js";
import { keyedQueue } from "./keyed-queue.js";

const SIGN_IN_MS = 15 * 60_000;
const HOST_SIGN_IN_NAMESPACE = "6c48cdcf7bf94ea191b7458982784f56";
const HEADING = "Sign in with OpenAI. Return here after approving access. Send /login cancel to cancel.";
const DEVICE_NOTE = /^OpenAI Codex device code\n\nOpen this URL in your LOCAL browser and enter the code below\.\nURL: <(https:\/\/[^\s<>]+)>\nCode: ([A-Z0-9][A-Z0-9-]{3,15})\nCode expires in ([1-9]\d*) minutes\. Never share it\.$/;
const PRIVATE_COMPLETION = /This chat kept its previous account\. To use the new sign-in, send `\/model "(?:[^"\\]|\\.)*"@"(?:[^"\\]|\\.)*" -s`\./g;

export type SignIn = { url: string; code: string; expiresIn: number };
export type SignInRecord = { startedAt: number; expiresAt: number };
type TimedSignIn = { url: string; code: string; expiresAt: number };
export type SignInClaim = { record: SignInRecord; card?: TimedSignIn; timer?: NodeJS.Timeout };
export type SignInAnswer = { text: string; signIn?: SignIn };
type HeadingPayload = { text?: string; presentation?: { title?: string; blocks: unknown[] } };
type SignInStore = Keyed<SignInRecord> & {
  register(key: string, value: SignInRecord): Promise<void>;
};

const queue = keyedQueue(() => {});

export const SIGN_IN_BUSY = "Another reply is running here. Send /stop or wait, then tap Sign in again.";
export const isSignInStop = (text: string): boolean => /^\/stop(?:@\S+)?$/i.test(text.trim());

export function hostSignInConversationId(macPubkey: string): string {
  const bytes = createHash("sha1").update(Buffer.from(HOST_SIGN_IN_NAMESPACE, "hex")).update(macPubkey).digest();
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  return [bytes.subarray(0, 4), bytes.subarray(4, 6), bytes.subarray(6, 8), bytes.subarray(8, 10), bytes.subarray(10, 16)]
    .map((part) => part.toString("hex")).join("-");
}

function verificationUrl(value: string): boolean {
  const url = URL.parse(value);
  return url?.protocol === "https:" && url.host === "auth.openai.com" && !url.username && !url.password;
}

export function loginHeading({ text, presentation }: HeadingPayload, sent?: string): string | undefined {
  if (text?.startsWith(HEADING + "\n") && verificationUrl(text.slice(HEADING.length + 1))) return rewriteLoginHeading(text);
  if (!sent) return undefined;
  if (text === HEADING) return sent;
  if (text || presentation?.title || !Array.isArray(presentation?.blocks)) return undefined;
  const blocks = presentation.blocks as { type?: string; text?: string }[];
  const headings = blocks.filter((block) => block?.type === "text");
  return headings.length === 1 && headings[0]?.text === HEADING &&
    blocks.every((block) => block?.type === "text" || block?.type === "buttons") ? sent : undefined;
}

function parseCard(text: string, now: number): TimedSignIn | undefined {
  const match = DEVICE_NOTE.exec(text);
  if (!match || !verificationUrl(match[1]!)) return undefined;
  const statedExpiry = now + Number(match[3]) * 60_000;
  if (!Number.isSafeInteger(statedExpiry)) return undefined;
  const expiresAt = Math.min(statedExpiry, now + 5 * 60_000);
  return { url: match[1]!, code: match[2]!, expiresAt };
}

function currentCard(card: TimedSignIn | undefined, now: number): SignIn | undefined {
  if (!card) return undefined;
  const expiresIn = Math.floor((card.expiresAt - now) / 1000);
  return expiresIn > 0 ? { url: card.url, code: card.code, expiresIn } : undefined;
}

function alreadyRunning({ record, card }: SignInClaim, now: number): SignInAnswer {
  const signIn = currentCard(card, now);
  if (signIn) return { text: "A sign-in is already running. Use its code, or tap Cancel.", signIn };
  const minutes = Math.max(0, Math.ceil((record.expiresAt - now) / 60_000));
  return { text: `A sign-in is already running. Send /stop to cancel it, or wait ${minutes} min.` };
}

export const rewriteLoginHeading = (text: string): string =>
  text.replaceAll(HEADING, "Sign in with OpenAI. Return here after approving access. Tap Cancel or send /stop.");

export const redactLoginCompletion = (text: string): string =>
  text.replace(PRIVATE_COMPLETION, "This chat kept its previous account. Send /models to review the available models.");

export function signIns(store: () => SignInStore, log?: { warn(line: string): void }) {
  const active = new Map<string, SignInClaim>();
  const forgetCard = (claim: SignInClaim) => {
    clearTimeout(claim.timer);
    delete claim.card;
  };
  const forget = (convId: string, claim: SignInClaim) => {
    forgetCard(claim);
    if (active.get(convId) === claim) active.delete(convId);
  };
  return {
    async begin(convId: string, busy: () => boolean): Promise<SignInClaim | SignInAnswer> {
      const now = Date.now();
      const running = active.get(convId);
      if (running) return alreadyRunning(running, now);
      const claim: SignInClaim = { record: { startedAt: now, expiresAt: now + SIGN_IN_MS } };
      active.set(convId, claim);
      let result: SignInClaim | SignInAnswer | undefined;
      await queue(convId, async () => {
        try {
          const saved = await store().lookup(convId);
          const checkedAt = Date.now();
          if (active.get(convId) !== claim) result = claim;
          else if (saved && saved.expiresAt > checkedAt) result = alreadyRunning({ record: saved }, checkedAt);
          else if (busy()) result = { text: SIGN_IN_BUSY };
          else {
            await store().register(convId, claim.record);
            result = claim;
          }
        } catch (error) {
          log?.warn(`yorozu: sign-in state failed: ${String(error)}`);
        }
      });
      if (result !== claim) forget(convId, claim);
      if (!result) throw new Error("Sign-in state unavailable.");
      return result;
    },
    running: (convId: string) => active.has(convId),
    owns: (convId: string, claim: SignInClaim) => active.get(convId) === claim,
    remember(convId: string, claim: SignInClaim, text: string): (() => SignIn | undefined) | undefined {
      if (active.get(convId) !== claim) return undefined;
      const now = Date.now();
      const card = parseCard(text, now);
      if (!card) return undefined;
      clearTimeout(claim.timer);
      claim.card = card;
      claim.timer = setTimeout(() => { delete claim.card; }, card.expiresAt - now).unref();
      return () => active.get(convId) === claim && claim.card === card ? currentCard(card, Date.now()) : undefined;
    },
    async clear(convId: string, claim?: SignInClaim) {
      const running = active.get(convId);
      if (claim && running !== claim) return;
      if (claim) forgetCard(claim);
      if (!claim && running) forget(convId, running);
      await queue(convId, async () => {
        try {
          if (claim) {
            const saved = await store().lookup(convId);
            if (active.get(convId) !== claim || saved?.startedAt !== claim.record.startedAt) return;
          }
          await store().delete(convId);
        } catch {
          log?.warn("yorozu: sign-in record could not be cleared");
        }
      });
      if (claim) forget(convId, claim);
    },
  };
}
