import { getDevice } from "./devices.js";
import type { Message } from "./envelope.js";
import { yorozuRuntime } from "./runtime.js";

type Snapshot = { deviceId: string; deviceName?: string };
const retained = <T>(namespace: string) =>
  yorozuRuntime.getRuntime().state.openKeyedStore<T>({ namespace, retention: "retained" });
const senders = () => retained<Snapshot & { convId: string }>("message-senders");
const origins = () => retained<Snapshot>("conv-origins");
const sections = () => retained<string>("conv-sections");

export async function recordSender({ convId, messageId }: Message, deviceId: string, starting: boolean) {
  const existing = await senders().lookup(messageId);
  if (existing && existing.convId !== convId) throw new Error("message belongs to another conversation");
  const deviceName = existing ? existing.deviceName : (await getDevice(deviceId))?.name;
  const snapshot = { deviceId: existing?.deviceId ?? deviceId, deviceName };
  if (!existing) await senders().register(messageId, { convId, ...snapshot });
  if (starting && !await origins().lookup(convId)) await origins().register(convId, snapshot);
}

async function displayName(snapshot: Snapshot) {
  return (await getDevice(snapshot.deviceId))?.name ?? snapshot.deviceName;
}

export async function senderMetadata(convId: string, messageId: string) {
  const sender = await senders().lookup(messageId);
  if (!sender || sender.convId !== convId) return {};
  return { senderDeviceId: sender.deviceId, senderDeviceName: await displayName(sender) };
}

export async function threadMetadata(convId: string) {
  const [section, origin] = await Promise.all([sections().lookup(convId), origins().lookup(convId)]);
  return {
    ...(section && { section }),
    ...(origin && { originDeviceId: origin.deviceId, originDeviceName: await displayName(origin) }),
  };
}

export async function setSection(convId: string, value: string | null) {
  const section = value?.trim().slice(0, 64);
  if (section) await sections().register(convId, section);
  else await sections().delete(convId);
}

export async function forgetThread(convId: string) {
  await sections().delete(convId);
  await origins().delete(convId);
}
