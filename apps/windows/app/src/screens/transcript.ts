import type { Item } from "../api";

export type VisibleItem = Item & { kind: Exclude<Item["kind"], "tools"> };

export function visibleItems(items: Item[]): VisibleItem[] {
  return items.filter((item): item is VisibleItem => item.kind !== "tools");
}

export const itemKey = (item: Pick<Item, "kind" | "id">) => `${item.kind}:${item.id}`;

export function isNearBottom({ scrollHeight, scrollTop, clientHeight }: Pick<HTMLElement, "scrollHeight" | "scrollTop" | "clientHeight">) {
  return scrollHeight - scrollTop - clientHeight <= 48;
}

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

export function historyControls(s: { visible: number; olderMore: boolean; fresh: boolean; typing: boolean; retry?: boolean }) {
  return {
    older: s.olderMore || !!s.retry || (s.fresh && !s.visible),
    empty: !s.visible && !s.fresh && !s.olderMore && !s.typing && !s.retry,
  };
}

export function pageFlight(release: () => void, wait = 10_000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = () => {
    clearTimeout(timer);
    timer = undefined;
    release();
  };
  return {
    active: () => timer !== undefined,
    start: () => {
      if (timer !== undefined) return false;
      timer = setTimeout(finish, wait);
      return true;
    },
    finish,
  };
}
