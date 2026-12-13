import { createHmac } from "node:crypto";
import { createSocket, type RemoteInfo, type Socket } from "node:dgram";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";
import { directAddress, hextets } from "./direct.js";
import { tailscaleAddress } from "./hints.js";
import type { Log } from "./hub.js";

const GROUP = { 4: "224.0.0.251", 6: "ff02::fb" } as const;
type Family = keyof typeof GROUP;
const PORT = 5353;
export const SERVICE = "_yorozu._tcp.local";
export const bonjourTag = (hostStaticPub: Uint8Array, epoch: number): string => {
  if (hostStaticPub.length !== 32) throw new Error("expected a 32-byte static public key");
  return createHmac("sha256", hostStaticPub).update(`yorozu-bonjour:${epoch}`).digest().subarray(0, 9).toString("base64url");
};

export function encodeName(name: string): Buffer {
  const labels = name.replace(/\.$/, "").split(".");
  if (labels.some((label) => !label.length || Buffer.byteLength(label) > 63)) throw new Error("invalid DNS name");
  const bytes = Buffer.concat([...labels.map((label) => Buffer.concat([Buffer.from([Buffer.byteLength(label)]), Buffer.from(label)])), Buffer.from([0])]);
  if (bytes.length > 255) throw new Error("DNS name too long");
  return bytes;
}

export function decodeName(packet: Buffer, offset: number): { name: string; offset: number } {
  const labels: string[] = [];
  const seen = new Set<number>();
  let end: number | undefined;
  let length = 1;
  for (;;) {
    if (offset >= packet.length || seen.has(offset)) throw new Error("invalid DNS name");
    seen.add(offset);
    const size = packet[offset++]!;
    if ((size & 0xc0) === 0xc0) {
      if (offset >= packet.length) throw new Error("short DNS pointer");
      end ??= offset + 1;
      offset = ((size & 0x3f) << 8) | packet[offset]!;
      continue;
    }
    if (size & 0xc0 || offset + size > packet.length) throw new Error("invalid DNS label");
    if (!size) return { name: labels.join("."), offset: end ?? offset };
    length += size + 1;
    if (length > 255) throw new Error("DNS name too long");
    labels.push(packet.subarray(offset, offset + size).toString("utf8"));
    offset += size;
  }
}

type Question = { name: string; type: number; qu: boolean };
export function parseQuery(packet: Buffer): { id: number; questions: Question[] } | null {
  if (packet.length < 12 || packet.length > 9000 || (packet.readUInt16BE(2) & 0xf800)) return null;
  try {
    let offset = 12;
    const questions: Question[] = [];
    for (let i = 0; i < packet.readUInt16BE(4); i++) {
      const decoded = decodeName(packet, offset);
      offset = decoded.offset;
      const type = packet.readUInt16BE(offset);
      const cls = packet.readUInt16BE(offset + 2);
      offset += 4;
      if ((cls & 0x7fff) === 1 || (cls & 0x7fff) === 255) questions.push({ name: decoded.name.toLowerCase(), type, qu: !!(cls & 0x8000) });
    }
    const records = packet.readUInt16BE(6) + packet.readUInt16BE(8) + packet.readUInt16BE(10);
    for (let i = 0; i < records; i++) {
      offset = decodeName(packet, offset).offset;
      const length = packet.readUInt16BE(offset + 8);
      offset += 10 + length;
      if (offset > packet.length) return null;
    }
    if (offset !== packet.length) return null;
    return { id: packet.readUInt16BE(0), questions };
  } catch { return null; }
}

const u16 = (n: number) => { const b = Buffer.alloc(2); b.writeUInt16BE(n); return b; };
export function buildResponse(tag: string, port: number, address: string, ttl = 120, id = 0): Buffer {
  const family = isIP(address);
  if (!family || address.includes("%") || (family === 6 && address.includes("."))) throw new Error("invalid Bonjour address");
  const instance = `${tag}.${SERVICE}`;
  const host = `${tag}.local`;
  const record = (name: string, type: number, data: Buffer) => {
    const header = Buffer.alloc(10);
    header.writeUInt16BE(type);
    header.writeUInt16BE(type === 12 ? 1 : 0x8001, 2);
    header.writeUInt32BE(ttl, 4);
    header.writeUInt16BE(data.length, 8);
    return Buffer.concat([encodeName(name), header, data]);
  };
  const text = Buffer.from(`t=${tag}`);
  const records = [record(SERVICE, 12, encodeName(instance)),
    record(instance, 33, Buffer.concat([u16(0), u16(0), u16(port), encodeName(host)])),
    record(instance, 16, Buffer.concat([Buffer.from([text.length]), text])),
    record(host, family === 4 ? 1 : 28, family === 4 ? Buffer.from(address.split(".").map(Number)) : Buffer.concat(hextets(address).map(u16)))];
  const header = Buffer.alloc(12);
  header.writeUInt16BE(id);
  header.writeUInt16BE(0x8400, 2);
  header.writeUInt16BE(records.length, 6);
  return Buffer.concat([header, ...records]);
}

type Address = { address: string; prefix: number };
type Receiver = { socket: Socket; handlers: Set<(packet: Buffer, remote: RemoteInfo) => void>; memberships: Map<string, number> };
const receivers = new Map<Family, Promise<Receiver>>();
const udp = (family: Family) => createSocket(family === 4 ? { type: "udp4", reuseAddr: true } : { type: "udp6", ipv6Only: true, reuseAddr: true });
async function receiveSocket(family: Family): Promise<Receiver> {
  const existing = receivers.get(family);
  if (existing) return existing;
  const pending = (async () => {
    const socket = udp(family);
    socket.on("error", () => {});
    await bind(socket, family === 4 ? GROUP[4] : "::");
    const handlers: Receiver["handlers"] = new Set();
    socket.on("message", (packet, remote) => { for (const handler of handlers) handler(packet, remote); });
    return { socket, handlers, memberships: new Map() };
  })().catch((error: unknown) => { receivers.delete(family); throw error; });
  receivers.set(family, pending);
  return pending;
}
function bind(socket: Socket, address: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const fail = (error: Error) => { socket.close(); reject(error); };
    socket.once("error", fail);
    socket.bind(PORT, address, () => { socket.removeListener("error", fail); socket.unref(); resolve(); });
  });
}
const ipv4 = (address: string) => address.split(".").reduce((n, part) => (n * 256 + Number(part)) >>> 0, 0);
export function sameSubnet(local: Address, remote: string): boolean {
  const family = isIP(local.address);
  if (!family || isIP(remote) !== family || !Number.isInteger(local.prefix) || local.prefix < 0 || local.prefix > (family === 4 ? 32 : 128)) return false;
  if (family === 6) {
    if ([local.address, remote].some((ip) => ip.includes(".") || ip.includes("%"))) return false;
    const other = hextets(remote);
    return hextets(local.address).every((part, i) => {
      const bits = Math.min(16, Math.max(0, local.prefix - 16 * i));
      return (part >>> (16 - bits)) === (other[i]! >>> (16 - bits));
    });
  }
  const mask = local.prefix === 0 ? 0 : (0xffffffff << (32 - local.prefix)) >>> 0;
  return (ipv4(local.address) & mask) === (ipv4(remote) & mask);
}

export async function serveBonjour(opts: {
  hostStaticPub: Uint8Array; port: number; addresses: Address[]; log?: Log; now?: () => number;
  schedule?: (callback: () => void, delay: number) => () => void;
}): Promise<{
  update: (addresses: Address[]) => Promise<void>; close: () => Promise<void>;
}> {
  const now = opts.now ?? Date.now;
  const hour = 3_600_000;
  const currentTag = () => bonjourTag(opts.hostStaticPub, Math.floor(now() / hour));
  let tag = currentTag();
  const schedule = opts.schedule ?? ((callback, delay) => {
    const timer = setTimeout(callback, delay);
    timer.unref();
    return () => clearTimeout(timer);
  });
  let cancelRotation: (() => void) | undefined;
  type Sender = { socket: Socket; info: Address; family: Family; member: string; scope: string | undefined };
  const senders = new Map<string, Sender>();
  const links = new Map<Family, Receiver>();
  let closed = false;
  let announceTimer: NodeJS.Timeout | undefined;
  const send = (sender: Sender, ttl = 120, remote?: RemoteInfo, id = 0): Promise<void> =>
    new Promise((resolve) => sender.socket.send(buildResponse(tag, opts.port, sender.info.address, ttl, id), remote?.port ?? PORT,
      remote?.address ?? (sender.scope ? GROUP[6] + "%" + sender.scope : GROUP[4]), () => resolve()));
  const rotate = async () => {
    if (closed) return;
    if (tag !== currentTag()) {
      clearTimeout(announceTimer);
      await Promise.all([...senders.values()].map((sender) => send(sender, 0)));
      if (closed) return;
      tag = currentTag();
      await Promise.all([...senders.values()].map((sender) => send(sender)));
    }
    cancelRotation?.();
    if (!closed) cancelRotation = schedule(() => { void rotate(); }, hour - (now() % hour));
  };
  const answer = (packet: Buffer, remote: RemoteInfo) => {
    if (closed) return;
    if (tag !== currentTag()) return void rotate();
    const query = parseQuery(packet);
    if (!query) return;
    const [address = "", scope] = remote.address.split("%");
    const family = isIP(address);
    if (family !== 4 && family !== 6) return;
    const matching = query.questions.filter((q) => {
      const name = q.name;
      return (name === SERVICE && (q.type === 12 || q.type === 255)) ||
        (name === `${tag}.${SERVICE}`.toLowerCase() && [16, 33, 255].includes(q.type)) ||
        (name === `${tag}.local`.toLowerCase() && [family === 4 ? 1 : 28, 255].includes(q.type));
    });
    if (!matching.length) return;
    const candidates = [...senders.values()].filter((s) => s.family === family);
    const sender = family === 6 && scope
      ? candidates.find((s) => s.scope === scope)
      : candidates.find((s) => sameSubnet(s.info, address)) ?? (family === 4 ? candidates[0] : undefined);
    const unicast = matching.some((q) => q.qu);
    if (sender) void send(sender, 120, unicast ? remote : undefined, unicast ? query.id : 0);
  };
  const remove = async (address: string) => {
    const sender = senders.get(address);
    if (!sender) return;
    senders.delete(address);
    await send(sender, 0);
    sender.socket.close();
    const rx = links.get(sender.family)!;
    const count = (rx.memberships.get(sender.member) ?? 1) - 1;
    if (count) rx.memberships.set(sender.member, count);
    else {
      rx.memberships.delete(sender.member);
      try { rx.socket.dropMembership(GROUP[sender.family], sender.member); } catch {}
    }
  };
  const update = async (addresses: Address[]) => {
    if (closed) return;
    clearTimeout(announceTimer);
    const interfaces = Object.entries(networkInterfaces());
    const allowed = addresses.flatMap<Omit<Sender, "socket">>((info) => {
      const family = isIP(info.address);
      if ((family !== 4 && family !== 6) || !directAddress(info.address) || info.address.startsWith("100.") || tailscaleAddress(info.address) ||
        !Number.isInteger(info.prefix) || info.prefix < 0 || info.prefix > (family === 4 ? 32 : 128)) return [];
      const scope = family === 6 ? interfaces.find(([, list]) => list?.some((i) => i.address === info.address))?.[0] : undefined;
      if (family === 6 && !scope) return [];
      return [{ info, family, scope, member: scope ? "::%" + scope : info.address }];
    });
    for (const [address, sender] of senders) {
      if (!allowed.some((i) => i.info.address === address && i.member === sender.member)) await remove(address);
    }
    for (const { info, family, scope, member } of allowed) {
      const old = senders.get(info.address);
      if (old) { old.info = info; continue; }
      let socket: Socket | undefined;
      let joined = false;
      let rx = links.get(family);
      try {
        if (!rx) {
          rx = await receiveSocket(family);
          links.set(family, rx);
          rx.handlers.add(answer);
        }
        if (!rx.memberships.has(member)) { rx.socket.addMembership(GROUP[family], member); joined = true; }
        socket = udp(family);
        socket.on("error", () => {});
        await bind(socket, info.address);
        socket.setMulticastInterface(member);
        socket.setMulticastTTL(255);
        if (family === 6) socket.setTTL(255);
        rx.memberships.set(member, (rx.memberships.get(member) ?? 0) + 1);
        senders.set(info.address, { socket, info, family, scope, member });
      } catch (error) {
        try { socket?.close(); } catch {}
        if (joined) { try { rx?.socket.dropMembership(GROUP[family], member); } catch {} }
        opts.log?.warn(`yorozu: Bonjour on ${info.address} failed: ${String(error)}`);
      }
    }
    const announce = () => { for (const sender of senders.values()) void send(sender); };
    announce();
    announceTimer = setTimeout(announce, 1_000);
    announceTimer.unref();
  };
  await update(opts.addresses);
  await rotate();
  return { update, close: async () => {
    closed = true;
    cancelRotation?.();
    clearTimeout(announceTimer);
    for (const address of senders.keys()) await remove(address);
    for (const [family, rx] of links) {
      rx.handlers.delete(answer);
      if (!rx.handlers.size) { rx.socket.close(); receivers.delete(family); }
    }
    links.clear();
  } };
}
