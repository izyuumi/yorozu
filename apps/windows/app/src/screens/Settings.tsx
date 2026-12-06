import { useRef, useState, type KeyboardEvent } from "react";
import "./settings.css";

const tabs = [
  { name: "General", icon: "⚙︎" },
  { name: "Devices", icon: "⧉" },
  { name: "Host", icon: "▤" },
  { name: "About", icon: "ⓘ" },
] as const;
type Tab = typeof tabs[number]["name"];
const platform = navigator.userAgent.includes("Mac") ? "macOS" : "Windows";
const query = new URLSearchParams(location.search);
const version = query.get("version");
const build = query.get("build");
const icon = new URL("../../src-tauri/icons/128x128@2x.png", import.meta.url).href;

export function Settings() {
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
    <div className="settings-tabs" role="tablist" aria-label="Settings" onKeyDown={move}>
      {tabs.map(({ name, icon }) => <button key={name} ref={button => { if (button) buttons.current.set(name, button); }}
        role="tab" id={`tab-${name}`} aria-selected={tab === name} aria-controls="settings-panel"
        tabIndex={tab === name ? 0 : -1} onClick={() => setTab(name)}>
        <span className="settings-tab-icon" aria-hidden="true">{icon}</span>
        <span>{name}</span>
      </button>)}
    </div>
    <section className="settings-panel" id="settings-panel" role="tabpanel" aria-labelledby={`tab-${tab}`}>
      {tab === "General" && <p className="note">General settings will appear here.</p>}
      {tab === "Devices" && <p className="note">Paired devices will appear here.</p>}
      {tab === "Host" && <p className="note">Host details will appear here.</p>}
      {tab === "About" && <div className="settings-about">
        <img src={icon} alt="" />
        <div>
          <h2>Yorozu for {platform}</h2>
          <p className="note">{version && build ? `Version ${version} (${build})` : "Version unavailable"}</p>
        </div>
      </div>}
    </section>
  </div>;
}
