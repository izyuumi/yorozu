import { createInterface } from "node:readline";

const [mode, flag] = process.argv.slice(2);
const say = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

if (mode === "probe") {
  if (process.env.FAKE_LOCKED === "1") say({ locked: true });
  else say({ locked: false, ...(flag === "--thumbnail" && { thumbnail: "/9j/4AAQSkZJRgABAQ==", width: 854, height: 480 }) });
} else if (mode === "session") {
  say({ type: "offer", sdp: "v=0 offer" });
  say({ type: "ice", candidate: "candidate:1 1 udp 2122260223 192.0.2.10 50000 typ host", sdpMid: "0", sdpMLineIndex: 0 });
  say({ type: "bogus" });
  createInterface({ input: process.stdin })
    .on("line", (line) => {
      const message = JSON.parse(line);
      if (message.type === "ice") say({ type: "ice", candidate: `echo ${message.candidate}` });
      if (message.type !== "answer") return;
      say({ type: "state", state: "live" });
      if (process.env.FAKE_LOCK_AFTER === "1") {
        say({ type: "end", reason: "locked" });
        process.exit(0);
      }
    })
    .on("close", () => process.exit(0));
} else {
  process.exit(2);
}
