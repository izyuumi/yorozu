import * as sdk from "openclaw/plugin-sdk/session-store-runtime";
import type { SessionEntry } from "openclaw/plugin-sdk/session-store-runtime";

type Read = { agentId: string; sessionKey: string };
type Transcript = { agentId: string; sessionId: string; sessionKey: string };
type Summary = { sessionKey: string; entry: SessionEntry };
type Change = (entry: SessionEntry) => Partial<SessionEntry> | null;
type Legacy = {
  getSessionEntry(params: Read): SessionEntry | undefined;
  listSessionEntries(params: { agentId: string; readOnly: true }): Summary[];
  loadTranscriptEventsSync(params: Transcript): unknown[];
  readTranscriptStatsSync(params: Transcript): { maxSeq: number; sizeBytes: number };
  patchSessionEntry(params: Read & { preserveActivity: true; update: Change }): Promise<unknown>;
};

const modern: Partial<Pick<typeof sdk,
  "getSessionEntryAsync" | "listSessionEntriesAsync" | "loadTranscriptEvents" | "readTranscriptStatsAsync" | "prepareSessionEntryPatch"
>> = sdk;
const legacy = sdk as unknown as Legacy;

export type { SessionEntry };

export const sessionEntry = async (params: Read): Promise<SessionEntry | undefined> =>
  modern.getSessionEntryAsync ? modern.getSessionEntryAsync(params) : legacy.getSessionEntry(params);

export const sessionEntries = async (agentId: string): Promise<Summary[]> =>
  modern.listSessionEntriesAsync ? modern.listSessionEntriesAsync({ agentId }) : legacy.listSessionEntries({ agentId, readOnly: true });

export const transcriptEvents = async (params: Transcript): Promise<unknown[]> =>
  modern.loadTranscriptEvents ? modern.loadTranscriptEvents(params) : legacy.loadTranscriptEventsSync(params);

export const transcriptStats = async (params: Transcript): Promise<{ maxSeq: number; sizeBytes: number }> =>
  modern.readTranscriptStatsAsync ? modern.readTranscriptStatsAsync(params) : legacy.readTranscriptStatsSync(params);

export const patchEntry = async (params: Read & { change: Change }): Promise<void> => {
  const { change, ...scope } = params;
  if (modern.prepareSessionEntryPatch) await modern.prepareSessionEntryPatch({ ...scope, preserveActivity: true, prepare: change });
  else await legacy.patchSessionEntry({ ...scope, preserveActivity: true, update: change });
};
