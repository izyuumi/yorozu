import type { DevicePatch } from "./envelope.js";
import { yorozuRuntime } from "./runtime.js";

export type Device = ({ staticPub: string; browser?: never } | { browser: true; staticPub?: never }) & {
  signingPub: string;
  name?: string;
  renamed?: boolean;
  pairedAt: number;
  push?: boolean;
  kex?: "pq1";
  previewKey?: string;
};

export const MAX_DEVICES = 16;

const store = () =>
  yorozuRuntime.getRuntime().state.openKeyedStore<Device>({ namespace: "devices", retention: "retained" });

export const getDevice = (signingPub: string): Promise<Device | undefined> => store().lookup(signingPub);

export async function listDevices(): Promise<Device[]> {
  return (await store().entries()).map((entry) => entry.value).sort((a, b) => a.pairedAt - b.pairedAt);
}

export async function putDevice(device: Device): Promise<string[]> {
  const others = (await listDevices()).filter((d) => d.signingPub !== device.signingPub);
  const evicted = others.slice(0, Math.max(0, others.length - MAX_DEVICES + 1)).map((d) => d.signingPub);
  for (const key of evicted) await store().delete(key);
  await store().register(device.signingPub, device);
  return evicted;
}

export const removeDevice = (signingPub: string): Promise<boolean> => store().delete(signingPub);

let deviceMutations: Promise<void> = Promise.resolve();
export function mutateDevices<T>(fn: () => Promise<T>): Promise<T> {
  const call = deviceMutations.then(fn);
  deviceMutations = call.then(() => undefined, () => undefined);
  return call;
}

export const updateDevice = (patch: DevicePatch): Promise<void> => mutateDevices(async () => {
  const current = await getDevice(patch.id);
  const name = patch.name?.trim();
  if (!current || (patch.name !== undefined && (!name || name.length > 64))) return;
  await putDevice({ ...current,
    ...(patch.push !== undefined && !current.browser && { push: patch.push }),
    ...(name && { name, renamed: true }),
  });
});

export const setPreviewKey = (signingPub: string, previewKey: string): Promise<void> => mutateDevices(async () => {
  const device = await getDevice(signingPub);
  if (device && !device.browser) await putDevice({ ...device, previewKey });
});
