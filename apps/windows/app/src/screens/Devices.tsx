import { useEffect, useRef, useState, type ReactNode } from "react";
import { command, type DeviceInfo, type DevicesView } from "../api";
import { CodeImage } from "../components/shared/PairingQr";
import { awaitRoster, freshInvite, observe, ROSTER_WAIT, rosterError, stage, type Baseline } from "./addDevice";
import "./devices.css";

type Act = (task: Promise<void>) => void;
type Confirmation = { title: string; message: string; label: string; run: () => void };

const pairedOn = (at: number) => new Date(at).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });

function Confirm({ confirmation, onClose }: { confirmation: Confirmation | null; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (confirmation && !dialog.current?.open) dialog.current?.showModal();
    if (!confirmation && dialog.current?.open) dialog.current.close();
  }, [confirmation]);
  return <dialog ref={dialog} className="settings-dialog devices-confirm" aria-labelledby="devices-confirm-title" onClose={onClose}>
    {confirmation && <>
      <h2 id="devices-confirm-title">{confirmation.title}</h2>
      <p>{confirmation.message}</p>
      <div className="pair-actions">
        <button type="button" autoFocus onClick={onClose}>Cancel</button>
        <button type="button" className="danger-button" onClick={() => { confirmation.run(); onClose(); }}>{confirmation.label}</button>
      </div>
    </>}
  </dialog>;
}

function Section({ title, footer, children }: { title?: string; footer?: string; children: ReactNode }) {
  return <section className="devices-section">
    {title && <h3>{title}</h3>}
    <div className="devices-group">{children}</div>
    {footer && <p className="note">{footer}</p>}
  </section>;
}

function remaining(ms: number) {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function AddDevice({ view, act, onDone }: { view: DevicesView; act: Act; onDone: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const baseline = useRef<Baseline>(awaitRoster(view.roster, view.answered, Date.now()));
  const [issued, setIssued] = useState<number | null>(null);
  const [paired, setPaired] = useState<DeviceInfo | null>(null);
  const [now, setNow] = useState(Date.now());
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (!dialog.current?.open) dialog.current?.showModal();
  }, []);
  useEffect(() => {
    if (paired) return;
    act(command("refresh_devices"));
    const timer = setInterval(() => act(command("refresh_devices")), 2000);
    return () => clearInterval(timer);
  }, [paired]);
  const ask = () => { setIssued(view.inviteAsked); act(command("request_invite")); };
  useEffect(() => {
    if (paired) return;
    const step = observe(baseline.current, view.roster, view.devices, view.complete);
    baseline.current = step.baseline;
    if (step.added) setPaired(step.added);
    else if (step.baseline.known && issued === null && view.ready) ask();
  }, [view.roster, paired, issued, view.ready]);
  useEffect(() => {
    if (view.ready && !baseline.current.known) baseline.current = { ...baseline.current, deadline: Date.now() + ROSTER_WAIT };
  }, [view.ready]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => setCopy("idle"), [view.invite?.webLink]);
  const shown = stage(freshInvite(issued, view));
  const listError = paired ? null : rosterError(baseline.current, view.answered, view.error, view.ready ? now : 0);
  const reload = () => {
    baseline.current = awaitRoster(view.roster, view.answered, Date.now());
    setNow(Date.now());
    act(command("refresh_devices"));
  };
  const another = () => {
    baseline.current = awaitRoster(view.roster, view.answered, Date.now());
    setIssued(null);
    setPaired(null);
  };
  const waiting = <p role="status">{!view.ready ? "Waiting to reconnect to the host…" : baseline.current.known ? "Asking the host for a code…" : "Loading the paired devices…"}</p>;
  let content: ReactNode;
  if (paired) {
    content = <div className="add-device-done">
      <span className="add-device-check" aria-hidden="true">✓</span>
      <h3>{paired.name ?? "The new device"} is paired</h3>
      <p className="note">It sees every conversation. You can manage it in Paired Devices.</p>
      <button type="button" onClick={another}>Add Another</button>
    </div>;
  } else if (listError) {
    content = <div className="add-device-error" role="alert">
      <h3>Couldn’t load the paired devices</h3>
      <p>{listError}</p>
      <button type="button" disabled={!view.ready} onClick={reload}>Try Again</button>
    </div>;
  } else if (shown && "code" in shown) {
    const invite = shown.code;
    const expired = invite.expiresAt <= now;
    content = <>
      <p>On the new iPhone, iPad or Mac, scan this code with the camera or in Yorozu, or open the link there.</p>
      {expired ? <div className="add-device-expired">
        <p className="note" role="status">This code has expired.</p>
        <button type="button" disabled={!view.ready} onClick={ask}>New Code</button>
      </div> : <div className="qr-panel">
        <CodeImage text={invite.webLink} />
        <p className="note">Valid for {remaining(invite.expiresAt - now)}, for one device.</p>
      </div>}
      <button type="button" onClick={() => {
        const write = navigator.clipboard?.writeText(invite.webLink);
        if (!write) { setCopy("failed"); return; }
        write.then(() => setCopy("copied"), () => setCopy("failed"));
      }}>{copy === "copied" ? "Link Copied" : "Copy the Link"}</button>
      {copy === "failed" && <div className="add-device-copy">
        <p className="note" role="alert">Couldn’t copy the link. Select it and copy it yourself.</p>
        <input readOnly aria-label="Pairing link" value={invite.webLink} onFocus={e => e.currentTarget.select()} />
      </div>}
      {invite.fingerprint && <div className="add-device-fingerprint">
        <p className="note">Host fingerprint</p>
        <code>{invite.fingerprint}</code>
        <p className="note">The new device shows it before pairing. Pair only if they match.</p>
      </div>}
    </>;
  } else if (shown && "error" in shown) {
    content = <div className="add-device-error" role="alert">
      <h3>Couldn’t make a code</h3>
      <p>{shown.error}</p>
      <button type="button" disabled={!view.ready} onClick={ask}>Try Again</button>
    </div>;
  } else {
    content = waiting;
  }
  return <dialog ref={dialog} className="settings-dialog add-device" aria-labelledby="add-device-title" onClose={onDone}>
    <header><h2 id="add-device-title">Add a Device</h2><button type="button" onClick={() => dialog.current?.close()}>Done</button></header>
    <div className="add-device-body">{content}</div>
  </dialog>;
}

export function Devices({ view, imported, act }: { view: DevicesView; imported?: boolean; act: Act }) {
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [adding, setAdding] = useState(false);
  useEffect(() => { if (view.ready && view.available) act(command("refresh_devices")); }, [view.ready, view.available]);
  const current = view.devices?.find(d => d.current);
  const revokeOther = (device: DeviceInfo) => setConfirmation({
    title: "Revoke access for this device?",
    message: "It stops reaching the host and has to pair again.",
    label: "Revoke Access",
    run: () => act(command("remove_device", { id: device.id })),
  });
  return <div className="devices">
    {view.available && <Section title="Paired Devices" footer="A removed device stops reaching the host at once and has to pair again.">
      {view.devices ? <ul className="devices-list">
        {view.devices.map(device => <li key={device.id}>
          <div>
            <div className="device-name">{device.name ?? "Unknown device"}{device.current && <span className="note"> This Device</span>}</div>
            <div className="note">{pairedOn(device.pairedAt)}</div>
            {view.unconfirmed.includes(device.id) && <p className="devices-error" role="alert">Lost the connection before the host confirmed the removal. This device may still have access.</p>}
          </div>
          {!device.push && <span className="device-badge">Push off</span>}
          {!device.current && <button type="button" className="danger-button" disabled={!view.ready} onClick={() => revokeOther(device)}>Revoke Access…</button>}
        </li>)}
      </ul> : <p className="note" role="status">{view.ready ? "Loading…" : "Not connected"}</p>}
      {view.error && <p className="devices-error" role="alert">{view.error}</p>}
      {view.inviteAvailable && <button type="button" disabled={!view.ready} onClick={() => setAdding(true)}>Add a Device…</button>}
    </Section>}
    <Section footer={imported
      ? "This app uses the Yorozu Mac app’s pairing. Forget clears only this app’s copy. Revoke removes the shared device on the host and signs out both apps."
      : "Forget clears this device only. Revoke removes access on the host and requires a new pairing."}>
      <button type="button" className="danger-button" onClick={() => setConfirmation({
        title: "Forget this device?",
        message: imported
          ? "Clears this app’s copy of the pairing and cached chats here. The Yorozu Mac app stays paired, and its device stays listed on the host."
          : "Clears the pairing and cached chats here. It does not revoke access on the host.",
        label: "Forget This Device",
        run: () => act(command("forget_pairing")),
      })}>Forget This Device</button>
      {view.available && <button type="button" className="danger-button" disabled={!view.ready || !current || view.revoke === "pending"} onClick={() => setConfirmation({
        title: imported ? "Revoke access for both Yorozu apps?" : "Revoke this device’s access?",
        message: imported
          ? "This app uses the Yorozu Mac app’s pairing, so revoking it signs out both apps. Once the host confirms, the pairing and cached chats here are cleared, and the Mac app has to pair again."
          : "Asks the host to revoke access. Once the host confirms, the pairing and cached chats here are cleared.",
        label: "Revoke Access",
        run: () => act(command("revoke_this_device")),
      })}>{view.revoke === "pending" ? "Revoking…" : "Revoke This Device’s Access"}</button>}
      {view.revoke === "failed" && <div className="devices-error" role="alert">
        <p>The host didn’t confirm the revoke, so the pairing and data on this device have been kept. The host may already have revoked its access.</p>
        <button type="button" disabled={!view.ready || !current} onClick={() => act(command("revoke_this_device"))}>Try Again</button>
      </div>}
    </Section>
    <Confirm confirmation={confirmation} onClose={() => setConfirmation(null)} />
    {adding && <AddDevice view={view} act={act} onDone={() => setAdding(false)} />}
  </div>;
}
