import type { CronJob, Crons } from "../api";
import type { Translator } from "../i18n/core";

export const MESSAGE_LIMIT = 60_000;

export function automationMessage(text: string, job?: CronJob): string {
  if (!job) return text;
  const reference = `Cron job "${job.name}" (id ${job.id})`;
  const typed = text.trim();
  return typed ? `${reference}: ${typed}` : reference;
}

export function outgoing(text: string, job?: CronJob): { message: string; empty: boolean; tooLong: boolean } {
  const message = automationMessage(text, job);
  return { message, empty: !message.trim(), tooLong: message.length > MESSAGE_LIMIT };
}

const steps: [Intl.RelativeTimeFormatUnit, number][] = [["year", 31_536_000_000], ["month", 2_592_000_000], ["week", 604_800_000], ["day", 86_400_000], ["hour", 3_600_000], ["minute", 60_000], ["second", 1000]];
export function relative(ms: number, now: number, locale?: string): string {
  const delta = ms - now;
  const [unit, size] = steps.find(([, size]) => Math.abs(delta) >= size) ?? steps[steps.length - 1];
  return new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(Math.round(delta / size), unit);
}

export function runCaption(job: CronJob, now: number, t?: Translator, locale?: string): string | undefined {
  if (!job.enabled) return t ? t("Disabled") : "Disabled";
  if (job.nextRunAt === null) return undefined;
  const rel = relative(job.nextRunAt, now, locale);
  return t ? t("Next run %@", rel) : `Next run ${rel}`;
}

export function cronsNotice(crons: Crons, ready: boolean, t?: Translator): { error?: string; loading: boolean } {
  const error = crons.error === null
    ? undefined
    : crons.error
      ? (t ? t("Couldn’t read the automations: %@", crons.error) : `Couldn’t read the automations: ${crons.error}`)
      : (t ? t("Couldn’t read the automations.") : "Couldn’t read the automations.");
  return { error, loading: crons.jobs === null && crons.error === null && ready };
}

export type Draft = { draft: string; automation?: CronJob; sending?: boolean; draftListeners?: Set<() => void> };

export function subscribeDraft(memory: Draft, listener: () => void): () => void {
  const listeners = memory.draftListeners ??= new Set();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function updateDraft(memory: Draft, change: { draft?: string; automation?: CronJob | undefined; sending?: boolean }): void {
  if ("draft" in change) memory.draft = change.draft ?? "";
  if ("automation" in change) memory.automation = change.automation;
  if ("sending" in change) memory.sending = change.sending;
  memory.draftListeners?.forEach(listener => listener());
}

export function submitDraft(memory: Draft, send: (message: string) => Promise<void>): Promise<void> | undefined {
  if (memory.sending) return undefined;
  const sent = { draft: memory.draft, automation: memory.automation };
  const { message, empty, tooLong } = outgoing(sent.draft, sent.automation);
  if (empty || tooLong) return undefined;
  updateDraft(memory, { sending: true });
  return new Promise<void>(resolve => resolve(send(message))).then(() => {
    const change: { draft?: string; automation?: CronJob; sending: boolean } = { sending: false };
    if (memory.draft === sent.draft) change.draft = "";
    if (memory.automation === sent.automation) change.automation = undefined;
    updateDraft(memory, change);
  }, error => {
    updateDraft(memory, { sending: false });
    throw error;
  });
}

export function startAutomationChat(memories: Map<string, Draft>, job: CronJob, newId: () => string, create: (convId: string) => Promise<void>): Promise<void> {
  const convId = newId();
  memories.set(convId, { draft: "", automation: job });
  return create(convId);
}
