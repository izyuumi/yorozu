export type Erased = { seq: number; convId: string };

export function forgetErased(memory: Map<string, unknown>, erased: Erased[] | undefined, seen: number): number {
  for (const entry of erased ?? []) {
    if (entry.seq <= seen) continue;
    memory.delete(entry.convId);
    seen = entry.seq;
  }
  return seen;
}
