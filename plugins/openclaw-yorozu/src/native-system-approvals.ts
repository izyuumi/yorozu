import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/account-id";
import { createChannelApprovalCapability } from "openclaw/plugin-sdk/approval-delivery-runtime";
import { resolveApprovalOverGateway } from "openclaw/plugin-sdk/approval-gateway-runtime";
import { createChannelApprovalNativeRuntimeAdapter } from "openclaw/plugin-sdk/approval-handler-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/channel-core";
import { resolveThreadSessionKeys } from "openclaw/plugin-sdk/routing";
import { resolveOwnerRoute, sendConversationText } from "./conversation.js";
import { isId, type Event } from "./envelope.js";
import { broadcast, watchingApproval } from "./relay.js";
import { SystemApprovalCards, type ApprovalCard, type ApprovalStatus } from "./system-approvals.js";
import { looksLikeOwner, PEER } from "./target.js";

const channel = "yorozu";
type RequestBody = {
  sessionKey?: string | null;
  turnSourceChannel?: string | null;
  turnSourceTo?: string | null;
  turnSourceAccountId?: string | null;
  turnSourceThreadId?: string | number | null;
  allowedDecisions?: readonly string[];
};

function settings(cfg: OpenClawConfig) {
  const section = (cfg.channels as Record<string, unknown> | undefined)?.[channel] as {
    agent?: string; systemApprovalCards?: boolean;
  } | undefined;
  return { agent: section?.agent?.trim() || "main", enabled: section?.systemApprovalCards === true };
}

function target(cfg: OpenClawConfig, accountId: string | null | undefined, request: RequestBody): string | undefined {
  const { agent, enabled } = settings(cfg);
  const convId = request.turnSourceThreadId;
  if (!enabled || (accountId ?? DEFAULT_ACCOUNT_ID) !== DEFAULT_ACCOUNT_ID
    || request.turnSourceChannel !== channel || !looksLikeOwner(request.turnSourceTo ?? "")
    || (request.turnSourceAccountId ?? DEFAULT_ACCOUNT_ID) !== DEFAULT_ACCOUNT_ID || !isId(convId)
    || request.allowedDecisions?.length !== 2 || !request.allowedDecisions.includes("allow-once")
    || !request.allowedDecisions.includes("deny")) return;
  const route = resolveOwnerRoute(cfg, agent, DEFAULT_ACCOUNT_ID);
  const { sessionKey } = resolveThreadSessionKeys({ baseSessionKey: route.sessionKey, threadId: convId });
  if (sessionKey === request.sessionKey) return convId;
}

const event = (data: ApprovalCard): Event => ({ kind: "system_approval", data });
const cards = new SystemApprovalCards(data => broadcast([event(data)]));

export async function answerSystemApproval(cfg: OpenClawConfig, request: Extract<Event, {
  kind: "system_approval_sync" | "system_approval_decision";
}>): Promise<Event[]> {
  if (!settings(cfg).enabled) return [];
  if (request.kind === "system_approval_sync") return cards.sync(request.data.convId).map(event);
  const { convId, cardId, decision } = request.data;
  const card = await cards.decide(convId, cardId, decision, async (approvalId, choice) => {
    const result = await resolveApprovalOverGateway({
      cfg, approvalId, decision: choice, approvalKind: "system-agent",
      channel, accountId: DEFAULT_ACCOUNT_ID, senderId: PEER,
    });
    if (result.approval.status === "allowed") return "applying";
    if (result.approval.status === "denied") return "denied";
    if (result.approval.status === "expired") return "expired";
    if (result.approval.status === "cancelled") return "cancelled";
    return undefined;
  });
  return card ? [event(card)] : [];
}

type TerminalStatus = Exclude<ApprovalStatus, "pending">;
const nativeRuntime = createChannelApprovalNativeRuntimeAdapter<
  { summary: string }, string, { approvalId: string }, never, TerminalStatus
>({
  eventKinds: ["system-agent"],
  availability: {
    isConfigured: ({ cfg }) => settings(cfg).enabled,
    shouldHandle: ({ cfg, accountId, approvalKind, request }) =>
      approvalKind === "system-agent" && !!target(cfg, accountId, request.request),
  },
  presentation: {
    buildPendingPayload: ({ view }) => ({ summary: view.approvalKind === "system-agent" ? view.operationSummary : "" }),
    buildResolvedResult: ({ view }) => ({
      kind: "update",
      payload: view.approvalKind !== "system-agent" ? "cancelled"
        : view.terminalStatus ?? (view.decision === "deny" ? "denied" : view.applicationStatus ?? "applying"),
    }),
    buildExpiredResult: () => ({ kind: "update", payload: "expired" }),
  },
  transport: {
    prepareTarget: ({ cfg, accountId, request, plannedTarget }) => {
      const convId = target(cfg, accountId, request.request);
      return convId && plannedTarget.surface === "origin" && looksLikeOwner(plannedTarget.target.to)
        && plannedTarget.target.threadId === convId && watchingApproval(convId)
        ? { dedupeKey: convId, target: convId } : null;
    },
    deliverPending: async ({ cfg, accountId, request, preparedTarget: convId, pendingPayload }) => {
      if (!watchingApproval(convId) || !/^[A-Za-z0-9:_-]{1,160}$/.test(request.id)) return null;
      const card = cards.offer({ approvalId: request.id, convId, summary: pendingPayload.summary, expiresAtMs: request.expiresAtMs });
      if (!card) return null;
      await sendConversationText({
        cfg, agent: settings(cfg).agent, accountId, threadId: convId,
        text: `${pendingPayload.summary}\n\nIf the approval card is unavailable, send one of these commands:\n/approve ${request.id} allow-once\n/approve ${request.id} deny`,
      });
      return { approvalId: request.id };
    },
    updateEntry: async ({ entry, payload }) => { cards.finish(entry.approvalId, payload); },
  },
});

export const systemApprovalCapability = createChannelApprovalCapability({
  nativeRuntime,
  native: {
    describeDeliveryCapabilities: ({ cfg, accountId, approvalKind, request }) => ({
      enabled: approvalKind === "system-agent" && !!target(cfg, accountId, request.request),
      preferredSurface: "origin",
      supportsOriginSurface: true,
      supportsApproverDmSurface: false,
    }),
    resolveOriginTarget: ({ cfg, accountId, request }) => {
      const threadId = target(cfg, accountId, request.request);
      return threadId ? { to: PEER, threadId } : null;
    },
  },
});
