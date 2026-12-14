import { invoke, isTauri } from "@tauri-apps/api/core";

export function installZoomShortcut(target: EventTarget, zoomIn: () => void) {
  target.addEventListener("keydown", (raw) => {
    const event = raw as KeyboardEvent;
    if (event.defaultPrevented || event.isComposing || event.key !== "=" ||
        !event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return;
    event.preventDefault();
    zoomIn();
  }, { capture: true });
}

export function installDesktopZoomShortcut() {
  if (!isTauri() || !/\bWindows\b/.test(navigator.userAgent)) return;
  installZoomShortcut(window, () => {
    void invoke("zoom_in_from_keyboard").catch((error: unknown) => {
      console.error("Yorozu could not change the zoom:", error);
    });
  });
}
