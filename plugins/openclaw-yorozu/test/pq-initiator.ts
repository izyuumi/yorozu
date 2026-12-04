import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import type { Keypair, PqHandshakeInputs, Session } from "../src/wire.ts";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("./") && specifier.endsWith(".js") && context.parentURL) {
      const ts = new URL(specifier.replace(/\.js$/, ".ts"), context.parentURL);
      if (existsSync(ts)) return next(ts.href, context);
    }
    return next(specifier, context);
  },
});
const { decodeFrame, encodeFrame, HandshakeError, NoiseIKhfs, PQ_RESPONSE_PAYLOAD, prologue, signFrame } = await import("../src/wire.ts");

export type Device = { static: Keypair; signing: Keypair };

export function pqInitiator(opts: {
  device: Device;
  hostStatic: Uint8Array;
  room: string;
  ts?: number;
  proof?: string;
  browser?: boolean;
  inputs?: PqHandshakeInputs;
}) {
  const browser = opts.browser === true;
  const noise = new NoiseIKhfs("initiator", opts.device.static, opts.hostStatic, prologue(opts.room, opts.device.signing.publicKey, false, browser, true), opts.inputs);
  const ts = opts.ts ?? Date.now();
  const body = Buffer.from(JSON.stringify(opts.proof === undefined ? { ts } : { ts, proof: opts.proof }), "utf8");
  const message = noise.writeMessage(body);
  const payload = encodeFrame({ type: "init", pq: true, ...(browser && { browser: true as const }), deviceSigningKey: opts.device.signing.publicKey, message });
  return {
    noise,
    body,
    message,
    payload,
    sig: signFrame(opts.device.signing.privateKey, payload),
    finish(response: string): Session {
      const frame = decodeFrame(response);
      if (frame?.type !== "response" || !frame.pq) throw new HandshakeError("not a pq1 response");
      if (!frame.sid.equals(message.subarray(0, 8))) throw new HandshakeError("sid");
      if (!noise.readMessage(frame.message).equals(PQ_RESPONSE_PAYLOAD)) throw new HandshakeError("kex");
      return noise.split(frame.sid);
    },
  };
}
