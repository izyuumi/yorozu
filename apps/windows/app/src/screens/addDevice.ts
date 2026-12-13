import type { DeviceInfo, DevicesView, Invite } from "../api";
import type { Translator } from "../i18n/core";

export type Baseline = { since: number; known: ReadonlySet<string> | null; answered: number; deadline: number };

export const ROSTER_WAIT = 20_000;
export const SILENT_ROSTER = "The host didn’t send the list of paired devices.";
export const FAILED_INVITE = "The host couldn’t make a code.";

export const awaitRoster = (roster: number, answered: number, now: number): Baseline => ({ since: roster, known: null, answered, deadline: now + ROSTER_WAIT });

export function observe(baseline: Baseline, roster: number, devices: DeviceInfo[] | null, complete: boolean): { baseline: Baseline; added: DeviceInfo | null } {
  if (roster <= baseline.since || !devices) return { baseline, added: null };
  if (!baseline.known) return { baseline: { ...baseline, since: roster, known: complete ? new Set(devices.map(d => d.id)) : null }, added: null };
  return { baseline: { ...baseline, since: roster }, added: devices.find(d => !baseline.known!.has(d.id)) ?? null };
}

export function rosterError(baseline: Baseline, answered: number, error: string | null, now: number, t?: Translator): string | null {
  if (baseline.known) return null;
  if (answered > baseline.answered && error) return error;
  return now >= baseline.deadline ? (t ? t(SILENT_ROSTER) : SILENT_ROSTER) : null;
}

export const freshInvite = (issued: number | null, view: Pick<DevicesView, "invite" | "invitePending" | "inviteAsked">): Invite | null =>
  issued !== null && view.inviteAsked > issued && !view.invitePending ? view.invite : null;

export type Stage = { code: { webLink: string; expiresAt: number; fingerprint?: string } } | { error: string } | null;

export function stage(invite: Invite | null, t?: Translator): Stage {
  if (!invite) return null;
  if (invite.webLink && typeof invite.expiresAt === "number") return { code: { webLink: invite.webLink, expiresAt: invite.expiresAt, fingerprint: invite.fingerprint } };
  if (typeof invite.error === "string") return { error: invite.error || (t ? t(FAILED_INVITE) : FAILED_INVITE) };
  return null;
}
