import { sendDurableMessageBatch } from "openclaw/plugin-sdk/channel-outbound";
import { resolveThreadSessionKeys } from "openclaw/plugin-sdk/routing";
import { errorTag } from "./cards.js";
import { resolveOwnerRoute, type ConversationContext } from "./conversation.js";
import type { Message } from "./envelope.js";
import { liveSessionId } from "./history.js";
import { PEER } from "./target.js";

const CHANNEL_ID = "yorozu";
const MIRROR_MS = 10_000;

type DeliveryContext = Pick<ConversationContext, "cfg" | "agent" | "accountId">;

export function threadSession(ctx: DeliveryContext, convId: string) {
  const route = resolveOwnerRoute(ctx.cfg, ctx.agent, ctx.accountId);
  const { sessionKey } = resolveThreadSessionKeys({ baseSessionKey: route.sessionKey, threadId: convId });
  return { agentId: route.agentId, sessionKey };
}

export async function sendText(ctx: DeliveryContext, convId: string, text: string, mirror: boolean): Promise<string> {
  const { agentId, sessionKey } = threadSession(ctx, convId);
  try {
    const sent = await sendDurableMessageBatch({
      cfg: ctx.cfg,
      channel: CHANNEL_ID,
      to: PEER,
      accountId: ctx.accountId,
      threadId: convId,
      payloads: [{ text }],
      durability: "best_effort",
      ...(mirror && { mirror: { sessionKey, agentId, text } }),
    });
    return sent.status;
  } catch (error) {
    return errorTag(error);
  }
}

export async function mirrorUser(ctx: ConversationContext, message: Message): Promise<"done" | "failed" | "timeout" | "skipped"> {
  const { agentId, sessionKey } = threadSession(ctx, message.convId);
  const sessionId = await liveSessionId(agentId, sessionKey);
  if (!sessionId) return "skipped";
  const now = Date.now();
  const append = (async () => {
    const { appendSessionTranscriptMessageByIdentity } = await import("openclaw/plugin-sdk/session-transcript-runtime");
    await appendSessionTranscriptMessageByIdentity({
      agentId,
      sessionKey,
      sessionId,
      config: ctx.cfg,
      now,
      message: {
        role: "user",
        content: [{ type: "text", text: message.text }],
        timestamp: now,
        provenance: { kind: "external_user" },
        __openclaw: { transport: { messageId: message.messageId } },
      },
    });
  })();
  const timeout = timer(MIRROR_MS, "timeout" as const);
  try {
    return await Promise.race([
      append.then(() => "done" as const, (error: unknown) => {
        ctx.log?.warn(`yorozu: hermes mirror failed ${message.messageId}: ${errorTag(error)}`);
        return "failed" as const;
      }),
      timeout.promise,
    ]);
  } finally {
    timeout.cancel();
  }
}

export function timer<T>(ms: number, value: T) {
  let fired = false;
  let handle: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<T>((resolve) => {
    handle = setTimeout(() => {
      fired = true;
      resolve(value);
    }, ms);
  });
  return {
    promise,
    get fired() {
      return fired;
    },
    cancel() {
      if (!fired && handle) clearTimeout(handle);
    },
  };
}
