import { randomUUID } from "node:crypto";
import { renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { Server } from "node:net";
import { setTimeout } from "node:timers/promises";

export const loopback = "127.0.0.1";
export const model = "yorozu-fixed/reply";
export const fixedReply = "Yorozu verification reply.";

if (import.meta.main) {
  const [, , service, receipt, arg] = process.argv;
  const port = service === "relay" ? await relay(Number(arg)) : await replyServer();
  writeFileSync(receipt + ".tmp", JSON.stringify({ pid: process.pid, port }));
  renameSync(receipt + ".tmp", receipt);
}

async function relay(port: number): Promise<number> {
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier.startsWith("./") && specifier.endsWith(".js") && context.parentURL?.includes("/apps/relay/src/")) {
        return next(specifier.replace(/\.js$/, ".ts"), context);
      }
      return next(specifier, context);
    },
  });
  const { startRelay } = await import("../../../../apps/relay/src/index.ts");
  const listen = Server.prototype.listen;
  Server.prototype.listen = function (this: Server, ...args: unknown[]) {
    const first = args[0];
    const requested = typeof first === "number" ? first
      : typeof first === "object" && first !== null && "port" in first ? Number((first as { port: unknown }).port)
      : undefined;
    if (requested !== port) {
      throw new Error("Unexpected relay listen options");
    }
    this.once("error", (error) => { throw error; });
    const callback = args.find((arg) => typeof arg === "function");
    return callback
      ? Reflect.apply(listen, this, [port, loopback, callback])
      : Reflect.apply(listen, this, [port, loopback]);
  };
  try {
    const started = startRelay(port);
    Server.prototype.listen = listen;
    const server = await started;
    process.once("SIGTERM", () => void server.close());
    return server.port;
  } finally {
    Server.prototype.listen = listen;
  }
}

async function replyServer(): Promise<number> {
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") {
      response.writeHead(404).end();
      return;
    }

    try {
      const body = await Array.fromAsync(request);
      const { stream } = JSON.parse(Buffer.concat(body).toString());
      const id = "chatcmpl-" + randomUUID();
      const common = { id, created: Math.floor(Date.now() / 1000), model: "reply" };
      const usage = { prompt_tokens: 1, completion_tokens: 5, total_tokens: 6 };
      if (!stream) {
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
          ...common, object: "chat.completion",
          choices: [{ index: 0, message: { role: "assistant", content: fixedReply }, finish_reason: "stop" }],
          usage,
        }));
        return;
      }
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta: object, finish_reason: string | null) => {
        response.write("data: " + JSON.stringify({
          ...common, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason }],
          ...(finish_reason && { usage }),
        }) + "\n\n");
      };
      chunk({ role: "assistant", content: "" }, null);
      await setTimeout(4_000);
      chunk({ content: fixedReply }, null);
      chunk({}, "stop");
      response.end("data: [DONE]\n\n");
    } catch {
      response.writeHead(400).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject).listen(0, loopback, resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Reply server has no TCP port");
  process.once("SIGTERM", () => {
    server.close();
    server.closeAllConnections();
  });
  return address.port;
}
