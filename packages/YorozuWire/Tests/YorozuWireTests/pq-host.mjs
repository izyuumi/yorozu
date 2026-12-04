import { createInterface } from "node:readline";
import { decodeFrame, respondHandshake, x25519Keypair } from "../../../../plugins/openclaw-yorozu/src/wire.ts";

const room = process.argv[2];
const host = x25519Keypair();
const b64u = (hex) => Buffer.from(hex, "hex").toString("base64url");
const hex = (text) => Buffer.from(text, "base64url").toString("hex");
const out = (line) => process.stdout.write(`${line}\n`);
let session = null;

out(host.publicKey.toString("hex"));
for await (const line of createInterface({ input: process.stdin })) {
  const [kind, frame, sig] = line.split(" ");
  try {
    if (kind === "init") {
      const accepted = respondHandshake({ host, room, payload: b64u(frame), sig: b64u(sig) });
      session = accepted.session;
      out(`response ${hex(accepted.response)} ${accepted.kex}`);
    } else if (kind === "box") {
      const plain = session?.open(decodeFrame(b64u(frame)));
      out(plain ? `box ${hex(session.seal(plain))}` : "error open");
    }
  } catch (error) {
    out(`error ${error?.message ?? error}`);
  }
}
