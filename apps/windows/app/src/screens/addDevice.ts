import type { DeviceInfo, DevicesView, Invite } from "../api";

export type Baseline = { since: number; known: ReadonlySet<string> | null; answered: number };

export const awaitRoster = (roster: number, answered: number): Baseline => ({ since: roster, known: null, answered });

export function observe(baseline: Baseline, roster: number, devices: DeviceInfo[] | null): { baseline: Baseline; added: DeviceInfo | null } {
  if (roster <= baseline.since || !devices) return { baseline, added: null };
  if (!baseline.known) return { baseline: { ...baseline, since: roster, known: new Set(devices.map(d => d.id)) }, added: null };
  return { baseline: { ...baseline, since: roster }, added: devices.find(d => !baseline.known!.has(d.id)) ?? null };
}

export const rosterError = (baseline: Baseline, answered: number, error: string | null) =>
  !baseline.known && answered > baseline.answered ? error : null;

export const freshInvite = (issued: number | null, view: Pick<DevicesView, "invite" | "invitePending" | "inviteAsked">): Invite | null =>
  issued !== null && view.inviteAsked > issued && !view.invitePending ? view.invite : null;
