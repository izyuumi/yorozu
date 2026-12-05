import { yorozuRuntime } from "./runtime.js";

export type Device = {
  staticPub: string;
  signingPub: string;
  name?: string;
  pairedAt: number;
  push?: boolean;
  kex?: "pq1";
  previewKey?: string;
};

export const MAX_DEVICES = 16;

type StoredDevice = Omit<Device, "staticPub"> & { staticPub?: string };
const hasStaticKey = (device: StoredDevice): device is Device => typeof device.staticPub === "string";

const store = () =>
  yorozuRuntime.getRuntime().state.openKeyedStore<StoredDevice>({ namespace: "devices", retention: "retained" });

export async function getDevice(signingPub: string): Promise<Device | undefined> {
  const device = await store().lookup(signingPub);
  return device && hasStaticKey(device) ? device : undefined;
}

export async function listDevices(): Promise<Device[]> {
  return (await store().entries()).map((entry) => entry.value).filter(hasStaticKey).sort((a, b) => a.pairedAt - b.pairedAt);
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

export const setPreviewKey = (signingPub: string, previewKey: string): Promise<void> => mutateDevices(async () => {
  const device = await getDevice(signingPub);
  if (device) await putDevice({ ...device, previewKey });
});
