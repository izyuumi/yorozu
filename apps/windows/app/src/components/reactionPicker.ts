export type Picker = { open: boolean; refocus: boolean };
export type PickerEvent = { type: "toggle" } | { type: "close"; refocus: boolean } | { type: "available"; canReact: boolean };

export const closedPicker: Picker = { open: false, refocus: false };

export function picker(state: Picker, event: PickerEvent): Picker {
  switch (event.type) {
    case "toggle": return { open: !state.open, refocus: state.open };
    case "close": return { open: false, refocus: event.refocus };
    case "available": return event.canReact || !state.open ? state : closedPicker;
  }
}

export function holdFocus(event: { preventDefault(): void }) {
  event.preventDefault();
}

export const menuItemTabIndex = -1;

export type MenuKey = { type: "dismiss" } | { type: "focus"; index: number };

export function menuKey(key: string, at: number, count: number): MenuKey | undefined {
  if (key === "Escape") return { type: "dismiss" };
  if (count === 0 || (key !== "ArrowRight" && key !== "ArrowLeft")) return undefined;
  if (at < 0) return { type: "focus", index: key === "ArrowRight" ? 0 : count - 1 };
  return { type: "focus", index: (at + (key === "ArrowRight" ? 1 : count - 1)) % count };
}
