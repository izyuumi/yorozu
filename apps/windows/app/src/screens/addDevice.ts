import type { DeviceInfo } from "../api";

export type Baseline = { since: number; known: ReadonlySet<string> | null };

export const awaitRoster = (roster: number): Baseline => ({ since: roster, known: null });

export function observe(baseline: Baseline, roster: number, devices: DeviceInfo[] | null): { baseline: Baseline; added: DeviceInfo | null } {
  if (roster <= baseline.since || !devices) return { baseline, added: null };
  if (!baseline.known) return { baseline: { since: roster, known: new Set(devices.map(d => d.id)) }, added: null };
  return { baseline: { ...baseline, since: roster }, added: devices.find(d => !baseline.known!.has(d.id)) ?? null };
}
