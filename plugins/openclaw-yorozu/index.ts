import { defineChannelPluginEntry } from "openclaw/plugin-sdk/channel-core";
import { ErrorCodes, errorShape, type GatewayRequestHandlerOptions } from "openclaw/plugin-sdk/gateway-runtime";
import { attachmentBudget } from "./src/attachment-budget.js";
import { CARD_GUIDANCE } from "./src/cards.js";
import { yorozuPlugin } from "./src/channel.js";
import { listDevices } from "./src/devices.js";
import { isId } from "./src/envelope.js";
import { prepareToolPresentation } from "./src/presentation.js";
import { beginPairing, modelCallEnded, remoteAvailable, remoteStall, unpairDevice } from "./src/relay.js";
import { yorozuRuntime } from "./src/runtime.js";
import { prefix } from "./src/sessions.js";
import { setPluginUpdateRoot } from "./src/updates.js";

export { yorozuRuntime };

export type DeviceRow = { id: string; name?: string; pairedAt: number; kex?: "pq1" | "classical" };

type Session = { agentId?: string; sessionKey?: string };

const thread = (ctx: Session) => {
  const agent = ctx.agentId ?? ctx.sessionKey?.match(/^agent:([^:]+):/)?.[1];
  const start = agent ? prefix(agent) : undefined;
  const convId = start && ctx.sessionKey?.startsWith(start) ? ctx.sessionKey.slice(start.length) : undefined;
  return agent && isId(convId) ? { agent, convId } : undefined;
};

const ownSession = (ctx: Session) => !!thread(ctx);
const name = "yorozu_remote_session";
const guidance = 'Call yorozu_remote_session when only a person can complete an on-screen Mac step (password, permission, login, 2FA or CAPTCHA), or when asked to see or control the Mac ("show me the Mac", "let me take over"). Use the password manager for saved logins when it works. After offering, wait for the user. Never ask them to walk to the Mac or paste a secret.';
const unavailable = "Remote session unavailable. Check Remote Control in Yorozu Settings → Host. Ask the user to open Yorozu on their iPhone or iPad before retrying.";
const result = (text: string) => ({ content: [{ type: "text" as const, text }], details: {} });

const method =
  (run: (params: Record<string, unknown>) => Promise<unknown>) =>
  async ({ params, respond }: GatewayRequestHandlerOptions) => {
    try {
      respond(true, await run(params ?? {}));
    } catch (error) {
      respond(false, undefined, errorShape(ErrorCodes.UNAVAILABLE, error instanceof Error ? error.message : String(error)));
    }
  };

export default defineChannelPluginEntry({
  id: "yorozu",
  name: "Yorozu",
  description: "Yorozu channel over an end-to-end-encrypted relay",
  plugin: yorozuPlugin,
  setRuntime: yorozuRuntime.setRuntime,
  registerCliMetadata(api) {
    api.registerCli(
      async ({ program }) => {
        const { registerYorozuCli } = await import("./src/cli.js");
        registerYorozuCli(program);
      },
      { descriptors: [{ name: "yorozu", description: "Pair and manage Yorozu devices", hasSubcommands: true }] },
    );
  },
  registerFull(api) {
    setPluginUpdateRoot(api.rootDir);
    api.on("before_tool_call", (event, ctx) => {
      if (event.toolName !== "message") return;
      const { params } = event;
      if (params.channel !== "yorozu" && !(params.channel == null && ownSession(ctx))) return;
      const presentation = prepareToolPresentation(params.presentation);
      return presentation !== params.presentation ? { params: { ...params, presentation } } : undefined;
    });
    api.registerTool((ctx) => {
      const current = thread(ctx);
      if (ctx.messageChannel !== "yorozu" || !current || !remoteAvailable(current.agent)) return null;
      return {
        name, label: "Offer Mac remote session", description: guidance,
        parameters: { type: "object", properties: {}, additionalProperties: false },
        async execute() {
          const turn = thread(ctx);
          if (ctx.messageChannel !== "yorozu" || turn?.agent !== current.agent || turn.convId !== current.convId) {
            return result("Remote session not available here. Use a Yorozu conversation.");
          }
          if (!remoteAvailable(current.agent)) return result(unavailable);
          try {
            const { state } = await remoteStall(current.convId);
            if (state === "pending") return result("Remote session offered. Wait for the user to tap the preview on an iPhone or iPad connected when offered.");
            if (state === "locked") return result("Mac locked. Wait for the user to unlock it before retrying.");
            if (state === "failed") return result("Screen capture failed. Wait for the user to check Screen Recording access for Yorozu before retrying.");
          } catch {
            return result(unavailable);
          }
          return result(unavailable);
        },
      };
    }, { name, promptGuidance: guidance });
    const admin = { scope: "operator.admin" } as const;
    api.registerGatewayMethod("yorozu.pair.begin", method(() => beginPairing()), admin);
    api.registerGatewayMethod("yorozu.pair.browser", method(() => beginPairing(true)), admin);
    api.registerGatewayMethod(
      "yorozu.devices.list",
      method(async () => ({
        devices: (await listDevices()).map((d): DeviceRow => ({
          id: d.signingPub, name: d.name, pairedAt: d.pairedAt, kex: d.kex === "pq1" ? "pq1" : "classical",
        })),
      })),
      admin,
    );
    api.registerGatewayMethod(
      "yorozu.devices.remove",
      method(async ({ id }) => {
        const query = typeof id === "string" ? id.trim() : "";
        const matches = query ? (await listDevices()).filter((d) => d.signingPub.startsWith(query)) : [];
        if (matches.length > 1) throw new Error(`${query} matches ${matches.length} devices; give more of the id`);
        const key = matches[0]?.signingPub;
        return { removed: key && (await unpairDevice(key)) ? key : null };
      }),
      admin,
    );
    api.registerGatewayMethod(
      "yorozu.remote.stall",
      method(async ({ convId }) => {
        if (!isId(convId)) throw new Error("convId must be a conversation id");
        return remoteStall(convId);
      }),
      admin,
    );
    api.on("before_prompt_build", (_event, ctx) => (ownSession(ctx) ? { appendSystemContext: CARD_GUIDANCE } : undefined));
    try {
      api.on("model_call_ended", modelCallEnded);
    } catch {
      api.logger.warn("yorozu: model call hook unavailable");
    }
    try {
      api.on("before_model_request", attachmentBudget(ownSession));
    } catch {
      api.logger.warn("yorozu: model request hook unavailable");
    }
  },
});
