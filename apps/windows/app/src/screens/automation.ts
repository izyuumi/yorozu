import type { CronJob } from "../api";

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

export type Draft = { draft: string; automation?: CronJob };

export function submitDraft(memory: Draft, send: (message: string) => Promise<void>, clear: (sent: Draft) => void): Promise<void> | undefined {
  const sent = { draft: memory.draft, automation: memory.automation };
  const { message, empty, tooLong } = outgoing(sent.draft, sent.automation);
  if (empty || tooLong) return undefined;
  return send(message).then(() => clear(sent));
}

export function startAutomationChat(memories: Map<string, Draft>, job: CronJob, newId: () => string, create: (convId: string) => Promise<void>): Promise<void> {
  const convId = newId();
  memories.set(convId, { draft: "", automation: job });
  return create(convId);
}
