import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { fetchSnapshot, type Snapshot } from "../api";
import "./settings.css";

const tabs = ["General", "Devices", "Host", "About"] as const;
type Tab = typeof tabs[number];
const platform = navigator.userAgent.includes("Mac") ? "macOS" : "Windows";

export function Settings() {
  const [tab, setTab] = useState<Tab>("General");
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const buttons = useRef(new Map<Tab, HTMLButtonElement>());
  useEffect(() => { void fetchSnapshot().then(setSnapshot).catch(() => setSnapshot(null)); }, []);
  const move = (event: KeyboardEvent) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    event.preventDefault();
    const next = tabs[(tabs.indexOf(tab) + step + tabs.length) % tabs.length];
    setTab(next);
    buttons.current.get(next)?.focus();
  };
  return <div className="settings-window">
    <div className="settings-tabs" role="tablist" aria-label="Settings" onKeyDown={move}>
      {tabs.map(name => <button key={name} ref={button => { if (button) buttons.current.set(name, button); }}
        role="tab" id={`tab-${name}`} aria-selected={tab === name} aria-controls="settings-panel"
        tabIndex={tab === name ? 0 : -1} onClick={() => setTab(name)}>{name}</button>)}
    </div>
    <section className="settings-panel" id="settings-panel" role="tabpanel" aria-labelledby={`tab-${tab}`}>
      {tab === "General" && <p className="note">General settings will appear here.</p>}
      {tab === "Devices" && <p className="note">Paired devices will appear here.</p>}
      {tab === "Host" && <p className="note">Host details will appear here.</p>}
      {tab === "About" && <div className="settings-about">
        <h2>Yorozu for {platform}</h2>
        <p className="note">{snapshot ? `Version ${snapshot.version} (${snapshot.build})` : "Version unavailable"}</p>
      </div>}
    </section>
  </div>;
}
