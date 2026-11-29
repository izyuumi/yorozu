import { yorozuRuntime } from "./runtime.js";
import { transcriptStats } from "./session-store.js";

type Known = { rev: number; at: number };

const store = () =>
  yorozuRuntime.getRuntime().state.openKeyedStore<Known>({ namespace: "message-times", retention: "retained" });
const known = new Map<string, Known>();

export async function loadMessageTimes(): Promise<void> {
  for (const { key, value } of await store().entries()) known.set(key, value);
}

export async function revOf(agent: string, sessionKey: string, sessionId: string): Promise<number> {
  try {
    return (await transcriptStats({ agentId: agent, sessionId, sessionKey })).maxSeq;
  } catch {
    return 0;
  }
}

export async function messageTime(
  convId: string,
  rev: number,
  read: () => Promise<number | undefined>,
  fallback: number,
): Promise<number> {
  const kept = known.get(convId);
  if (kept && kept.rev === rev) return kept.at;
  const at = await read();
  if (at === undefined) return fallback;
  remember(convId, { rev, at });
  return at;
}

function remember(convId: string, value: Known): Promise<void> {
  known.set(convId, value);
  return store()
    .register(convId, value)
    .catch(() => {});
}
