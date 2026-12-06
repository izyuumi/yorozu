import { useEffect, useRef } from "react";
import { command } from "../api";
import { decide, explainerCopy, footer, toggle, toggleLabel, type LocalNetworkView } from "./localNetworkLogic";
import "./localNetwork.css";

type Act = (task: Promise<void>) => void;

export function LocalNetworkExplainer({ due, act }: { due: boolean; act: Act }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const decided = useRef(false);
  useEffect(() => {
    if (!due || dialog.current?.open) return;
    decided.current = false;
    dialog.current?.showModal();
  }, [due]);
  const choose = (choice: "continue" | "notNow") => {
    decided.current = true;
    dialog.current?.close();
    act(decide(choice, command));
  };
  return <dialog ref={dialog} className="settings-dialog local-network-explainer" aria-labelledby="local-network-title"
    onClose={() => { if (!decided.current) act(decide("notNow", command)); }}>
    <h2 id="local-network-title">{explainerCopy.title}</h2>
    <p>{explainerCopy.body}</p>
    <p className="note">{explainerCopy.prompt}</p>
    <div className="local-network-actions">
      <button className="primary-button" autoFocus onClick={() => choose("continue")}>{explainerCopy.continue}</button>
      <button onClick={() => choose("notNow")}>{explainerCopy.notNow}</button>
    </div>
  </dialog>;
}

export function LocalNetworkToggle({ view, act }: { view: LocalNetworkView; act: Act }) {
  const note = footer(view);
  return <>
    <label className="local-network-toggle">
      <span>{toggleLabel}</span>
      <input type="checkbox" role="switch" checked={view.allowed} aria-describedby="local-network-note"
        onChange={event => act(toggle(event.target.checked, command))} />
    </label>
    <p className="note" id="local-network-note">{note.text}</p>
    {note.open && <button className="link-button" onClick={() => act(command("open_local_network_settings"))}>{note.open}</button>}
  </>;
}
