export type Picker = { open: boolean; refocus: boolean };
export type PickerEvent = { type: "toggle" } | { type: "close"; refocus: boolean } | { type: "available"; canReact: boolean };

export const closedPicker: Picker = { open: false, refocus: false };

export function picker(state: Picker, event: PickerEvent): Picker {
  switch (event.type) {
    case "toggle": return { open: !state.open, refocus: false };
    case "close": return { open: false, refocus: event.refocus };
    case "available": return event.canReact || !state.open ? state : closedPicker;
  }
}

export function holdFocus(event: { preventDefault(): void }) {
  event.preventDefault();
}
