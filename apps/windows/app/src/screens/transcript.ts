import type { Item } from "../api";

export type VisibleItem = Item & { kind: Exclude<Item["kind"], "tools"> };

export function visibleItems(items: Item[]): VisibleItem[] {
  return items.filter((item): item is VisibleItem => item.kind !== "tools");
}

export const itemKey = (item: Pick<Item, "kind" | "id">) => `${item.kind}:${item.id}`;

export function transcript(items: Item[], typing: boolean) {
  const rows = visibleItems(items);
  return {
    rows,
    pageEdge: items[0] && itemKey(items[0]),
    last: rows.at(-1)?.id,
    latestAgent: typing ? undefined : [...rows].reverse().find(item => item.kind === "agent"),
    errorTargets: new Set(rows.filter(item => item.kind === "error" && item.failure).map(item => item.failure!.originalMessageId)),
  };
}

export type TranscriptStep = "rows" | "empty" | "load" | "wait";

export function transcriptStep(s: { items: number; visible: number; olderMore: boolean; typing: boolean; fresh: boolean; loading: boolean; stalled: boolean }): TranscriptStep {
  if (s.visible) return "rows";
  if (!s.items) return s.olderMore || s.typing ? "wait" : "empty";
  if (s.fresh || s.loading) return "wait";
  if (!s.olderMore) return s.typing ? "wait" : "empty";
  return s.stalled ? "wait" : "load";
}
