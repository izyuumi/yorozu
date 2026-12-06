import type { Item } from "../api";

export type VisibleItem = Item & { kind: Exclude<Item["kind"], "tools"> };

export function visibleItems(items: Item[]): VisibleItem[] {
  return items.filter((item): item is VisibleItem => item.kind !== "tools");
}

export function transcript(items: Item[], typing: boolean) {
  const rows = visibleItems(items);
  return {
    rows,
    empty: rows.length === 0 && !typing,
    pageEdge: items[0]?.id,
    last: rows.at(-1)?.id,
    latestAgent: typing ? undefined : [...rows].reverse().find(item => item.kind === "agent"),
    errorTargets: new Set(rows.filter(item => item.kind === "error" && item.failure).map(item => item.failure!.originalMessageId)),
  };
}
