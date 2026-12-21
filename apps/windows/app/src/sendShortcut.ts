export const isMac = typeof navigator !== "undefined" && navigator.userAgent.includes("Mac");
const key = "yorozu.sendWithCtrlEnter";

export function sendWithCtrlEnter() {
  try {
    return typeof window !== "undefined" && window.localStorage.getItem(key) === "true";
  } catch {
    return false;
  }
}

export function saveSendWithCtrlEnter(enabled: boolean) {
  window.localStorage.setItem(key, String(enabled));
}

export function subscribeSendShortcut(listener: () => void) {
  const changed = (event: StorageEvent) => {
    if (event.key === key || event.key === null) listener();
  };
  window.addEventListener("storage", changed);
  return () => window.removeEventListener("storage", changed);
}
