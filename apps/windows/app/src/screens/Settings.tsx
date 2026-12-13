import { useRef, useState, type KeyboardEvent } from "react";
import { useI18n } from "../i18n";
import "./settings.css";

const tabs = [
  { name: "General", icon: "⚙︎" },
  { name: "About", icon: "ⓘ" },
] as const;
type Tab = typeof tabs[number]["name"];
const platform = typeof navigator !== "undefined" && navigator.userAgent.includes("Mac") ? "macOS" : "Windows";
const query = new URLSearchParams(typeof location !== "undefined" ? location.search : "");
const version = query.get("version");
const build = query.get("build");
const icon = new URL("../../src-tauri/icons/128x128@2x.png", import.meta.url).href;

export function Settings() {
  const { t } = useI18n();
  const [tab, setTab] = useState<Tab>("General");
  const buttons = useRef(new Map<Tab, HTMLButtonElement>());
  const move = (event: KeyboardEvent) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const index = tabs.findIndex(t => t.name === tab);
    const next = tabs[(index + step + tabs.length) % tabs.length].name;
    setTab(next);
    buttons.current.get(next)?.focus();
  };
  return <div className="settings-window">
    <div className="settings-tabs" role="tablist" aria-label={t("Settings")} onKeyDown={move}>
      {tabs.map(({ name, icon }) => <button key={name} ref={button => { if (button) buttons.current.set(name, button); }}
        role="tab" id={`tab-${name}`} aria-selected={tab === name} aria-controls="settings-panel"
        tabIndex={tab === name ? 0 : -1} onClick={() => setTab(name)}>
        <span className="settings-tab-icon" aria-hidden="true">{icon}</span>
        <span>{t(name)}</span>
      </button>)}
    </div>
    <section className="settings-panel" id="settings-panel" role="tabpanel" aria-labelledby={`tab-${tab}`}>
      {tab === "General" && <p className="note">{t("General settings will appear here.")}</p>}
      {tab === "About" && <div className="settings-about">
        <img src={icon} alt="" />
        <div>
          <h2>{platform === "macOS" ? t("Yorozu for macOS") : t("Yorozu for Windows")}</h2>
          <p className="note">{version && build ? t("Version %@", `${version} (${build})`) : t("Version unavailable")}</p>
        </div>
      </div>}
    </section>
  </div>;
}
