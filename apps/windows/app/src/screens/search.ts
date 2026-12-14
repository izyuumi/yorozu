export const SEARCH_MAX = 200;
export const SEARCH_DELAY = 200;

const QUOTES: Record<string, string> = { "\"": "\"", "「": "」", "“": "”" };
const SPACE = /\p{White_Space}/u;

export function searchTerms(query: string): string[] {
  const terms: string[] = [];
  let current = "";
  let closer: string | null = null;
  const flush = () => { const term = current.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, ""); if (term) terms.push(term); current = ""; };
  for (const c of query) {
    if (closer !== null) {
      if (c === closer) { flush(); closer = null; } else current += c;
    } else if (QUOTES[c]) {
      flush();
      closer = QUOTES[c];
    } else if (SPACE.test(c)) flush();
    else current += c;
  }
  flush();
  return terms;
}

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

export function hitTime(ms: number, now = new Date(), locale?: string): string {
  const date = new Date(ms);
  const locales = locale ?? [];
  return date.toDateString() === now.toDateString()
    ? date.toLocaleTimeString(locales, { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString(locales, { year: "numeric", month: "short", day: "numeric" });
}

export type SeekStep = "wait" | "scroll" | "scroll-done" | "done" | "load";

export function seekStep(s: { items: number; found: boolean; fresh: boolean; olderMore: boolean; loading: boolean; stalled: boolean; centered?: boolean; abandoned?: boolean }): SeekStep {
  if (s.abandoned) return s.found && !s.centered ? "scroll-done" : "done";
  if (s.found) {
    if (s.centered) return s.fresh ? "wait" : "done";
    return s.fresh ? "scroll" : "scroll-done";
  }
  if (s.fresh || s.loading) return "wait";
  if (!s.items || !s.olderMore || s.stalled) return "done";
  return "load";
}
