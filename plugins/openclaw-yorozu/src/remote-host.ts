import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { validNonce } from "./direct.js";
import type { HostKeys } from "./keys.js";
import { type HostMessage, parseHostLine, parseProbe, type Probe, type RemoteHostDriver } from "./remote-control.js";
import { b64u, signFrame } from "./wire.js";

export const APP_ID = "to.yumi.yorozu";
export const BACKGROUND_FLAG = "--remote-host-background";
const PROBE_MS = 15_000;
const HANDSHAKE_MS = 5_000;
const WAKE_MS = 5_000;
const LINGER_MS = 2_000;
const LINE_MAX = 1024 * 1024;
const PATH_MAX = 103;

export const remoteHostDirectory = (home = homedir()): string => path.join(home, "Library", "Application Support", APP_ID, "remote-host");
export const remoteHostProofText = (room: string, nonce: string): string => `yorozu-remote-host|${room}|${nonce}`;

export type SocketDriverOptions = {
  keys: Pick<HostKeys, "signing" | "room">;
  directory?: string;
  launch?: () => void;
  wakeMs?: number;
  handshakeMs?: number;
  probeMs?: number;
};

export function launchApp(run: typeof spawn = spawn): void {
  const child = run("/usr/bin/open", ["-g", "-j", "-b", APP_ID, "--args", BACKGROUND_FLAG], { stdio: "ignore", detached: true });
  child.on("error", () => {});
  child.unref();
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const code = (error: unknown): unknown => (error as NodeJS.ErrnoException | undefined)?.code;
const notListening = (error: unknown): boolean => code(error) === "ENOENT" || code(error) === "ECONNREFUSED";
const own = (stat: { uid: number; mode: number }): boolean => stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0;

export function optedIn(directory: string, room: string): boolean {
  try {
    const folder = lstatSync(directory);
    const file = path.join(directory, "enabled");
    const marker = lstatSync(file);
    if (!folder.isDirectory() || !own(folder) || !marker.isFile() || !own(marker) || marker.size > 256) return false;
    return readFileSync(file, "utf8").trim() === room;
  } catch {
    return false;
  }
}

async function dial(directory: string): Promise<Socket> {
  const file = path.join(directory, "host.sock");
  if (Buffer.byteLength(file) > PATH_MAX) throw new Error("the remote host socket path is too long");
  const [folder, socket] = [await fs.lstat(directory), await fs.lstat(file)];
  if (!folder.isDirectory() || !own(folder) || !socket.isSocket() || !own(socket)) throw new Error("the remote host socket is not private to this user");
  return new Promise((resolve, reject) => {
    const connection = connect(file);
    connection.once("error", reject);
    connection.once("connect", () => {
      connection.off("error", reject);
      resolve(connection);
    });
  });
}

type User = { line: (message: Record<string, unknown>, text: string) => void; gone: (ready: boolean) => void };

class Link {
  closed = false;
  private state: "awaiting_challenge" | "awaiting_ready" | "ready" = "awaiting_challenge";
  private socket?: Socket;
  private queue: string[] = [];
  private readonly users = new Map<string, User>();
  private readonly opts: SocketDriverOptions;

  constructor(opts: SocketDriverOptions) {
    this.opts = opts;
    void this.open().catch(() => this.fail());
  }

  add(id: string, user: User, message: Record<string, unknown>): void {
    this.users.set(id, user);
    this.send(id, message);
  }

  send(id: string, message: Record<string, unknown>): void {
    const line = `${JSON.stringify({ ...message, id })}\n`;
    if (this.state === "ready") this.socket?.write(line);
    else if (!this.closed) this.queue.push(line);
  }

  release(id: string): void {
    if (!this.users.delete(id) || this.users.size || this.closed) return;
    this.closed = true;
    const { socket } = this;
    if (!socket) return;
    socket.end();
    setTimeout(() => socket.destroy(), LINGER_MS).unref();
  }

  private async open(): Promise<void> {
    const directory = this.opts.directory ?? remoteHostDirectory();
    const socket = await dial(directory).catch((error: unknown) => {
      if (notListening(error)) return this.wake(directory);
      throw error;
    });
    if (this.closed) return void socket.destroy();
    this.socket = socket;
    const deadline = setTimeout(() => this.fail(), this.opts.handshakeMs ?? HANDSHAKE_MS);
    deadline.unref();
    let pending: Buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      if (this.closed) return;
      pending = Buffer.concat([pending, chunk]);
      for (let end = pending.indexOf(0x0a); end >= 0 && end <= LINE_MAX && !this.closed; end = pending.indexOf(0x0a)) {
        const line = pending.toString("utf8", 0, end);
        pending = pending.subarray(end + 1);
        this.receive(line);
      }
      if (this.closed) return void (pending = Buffer.alloc(0));
      const end = pending.indexOf(0x0a);
      if ((end < 0 ? pending.length : end) > LINE_MAX) {
        pending = Buffer.alloc(0);
        this.fail();
      }
      if (this.state === "ready") clearTimeout(deadline);
    });
    socket.on("error", () => this.fail());
    socket.on("close", () => {
      clearTimeout(deadline);
      pending = Buffer.alloc(0);
      this.fail();
    });
  }

  private async wake(directory: string): Promise<Socket> {
    const { launch, keys } = this.opts;
    if (!launch || !optedIn(directory, keys.room)) throw new Error("Yorozu is not listening");
    launch();
    const until = Date.now() + (this.opts.wakeMs ?? WAKE_MS);
    for (let delay = 100; ; delay = Math.min(delay * 2, 800)) {
      await wait(Math.min(delay, Math.max(0, until - Date.now())));
      try {
        return await dial(directory);
      } catch (error) {
        if (!notListening(error) || this.closed || Date.now() >= until) throw error;
      }
    }
  }

  private receive(line: string): void {
    if (this.closed) return;
    let message: Record<string, unknown> | undefined;
    try {
      const value: unknown = JSON.parse(line);
      if (value && typeof value === "object") message = value as Record<string, unknown>;
    } catch {}
    if (this.state === "ready") {
      if (message?.type === "challenge" || message?.type === "ready") return this.fail();
      if (typeof message?.id === "string") this.users.get(message.id)?.line(message, line);
      return;
    }
    const { signing, room } = this.opts.keys;
    if (this.state === "awaiting_challenge" && message?.type === "challenge" && validNonce(message.nonce)) {
      this.state = "awaiting_ready";
      this.socket?.write(`${JSON.stringify({ type: "auth", pubkey: b64u(signing.publicKey), sig: signFrame(signing.privateKey, remoteHostProofText(room, message.nonce)) })}\n`);
    } else if (this.state === "awaiting_ready" && message?.type === "ready") {
      this.state = "ready";
      for (const queued of this.queue.splice(0)) this.socket?.write(queued);
    } else this.fail();
  }

  private fail(): void {
    this.closed = true;
    this.queue = [];
    this.socket?.destroy();
    const users = [...this.users.values()];
    this.users.clear();
    for (const user of users) user.gone(this.state === "ready");
  }
}

export function socketDriver(opts: SocketDriverOptions): RemoteHostDriver {
  let link: Link | undefined;
  const use = (): Link => (link && !link.closed ? link : (link = new Link(opts)));
  return {
    probe: (thumbnail) => new Promise<Probe>((resolve, reject) => {
      const id = randomUUID();
      const shared = use();
      const settle = (probe: Probe | undefined, failure: string) => {
        clearTimeout(timer);
        shared.release(id);
        if (probe) resolve(probe);
        else reject(new Error(failure));
      };
      const timer = setTimeout(() => settle(undefined, "Yorozu did not answer the probe"), opts.probeMs ?? PROBE_MS);
      timer.unref();
      shared.add(id, {
        line: (message, text) => settle(message.type === "probe" ? parseProbe(text) : undefined, "remote control is not available in Yorozu"),
        gone: (ready) => settle(undefined, ready ? "Yorozu closed the connection" : "Yorozu is not listening or refused the connection"),
      }, { type: "probe", thumbnail });
    }),
    open: (listener) => {
      const id = randomUUID();
      const shared = use();
      let ended = false;
      const end = (reason: string) => {
        if (ended) return;
        ended = true;
        shared.release(id);
        listener({ type: "end", reason });
      };
      shared.add(id, {
        line: (message, text) => {
          if (message.type === "error") return end("host_unavailable");
          const parsed: HostMessage | undefined = parseHostLine(text);
          if (!parsed || ended) return;
          if (parsed.type === "end") end(parsed.reason ?? "ended");
          else listener(parsed);
        },
        gone: (ready) => end(ready ? "error" : "host_unavailable"),
      }, { type: "session" });
      return {
        send: (message) => {
          if (!ended) shared.send(id, message);
        },
        close: () => {
          if (ended) return;
          ended = true;
          shared.send(id, { type: "end", reason: "closed" });
          shared.release(id);
        },
      };
    },
  };
}
