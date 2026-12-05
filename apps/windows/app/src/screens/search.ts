export const SEARCH_MAX = 200;
export const SEARCH_DELAY = 200;

export function highlightParts(snippet: string, highlights: [number, number][]): { text: string; mark: boolean }[] {
  const parts: { text: string; mark: boolean }[] = [];
  let at = 0;
  for (const [start, end] of highlights) {
    if (start < at || end <= start || end > snippet.length) continue;
    if (start > at) parts.push({ text: snippet.slice(at, start), mark: false });
    parts.push({ text: snippet.slice(start, end), mark: true });
    at = end;
  }
  if (at < snippet.length) parts.push({ text: snippet.slice(at), mark: false });
  return parts;
}

export function hitTime(ms: number, now = new Date()): string {
  const date = new Date(ms);
  return date.toDateString() === now.toDateString()
    ? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" });
}

export type SeekStep = "wait" | "scroll" | "scroll-done" | "done" | "load";

export function seekStep(s: { items: number; found: boolean; fresh: boolean; olderMore: boolean; loading: boolean; stalled: boolean }): SeekStep {
  if (s.found) return s.fresh ? "scroll" : "scroll-done";
  if (s.fresh || s.loading) return "wait";
  if (!s.items || !s.olderMore || s.stalled) return "done";
  return "load";
}
