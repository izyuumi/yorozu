import { useEffect, useRef, useState, type ReactNode } from "react";
import { command, type DeviceInfo, type DevicesView } from "../api";
import { CodeImage } from "../components/shared/PairingQr";
import { LocalizedShared } from "../components/LocalizedShared";
import { formatLocale } from "../formatLocale";
import { useI18n } from "../i18n";
import { awaitRoster, freshInvite, observe, ROSTER_WAIT, rosterError, stage, type Baseline } from "./addDevice";
import "./devices.css";

type Act = (task: Promise<void>) => void;
type Confirmation = { title: string; message: string; label: string; run: () => void };

const pairedOn = (at: number, locale: string) =>
  new Date(at).toLocaleDateString(locale, { year: "numeric", month: "short", day: "numeric" });

function Confirm({ confirmation, onClose }: { confirmation: Confirmation | null; onClose: () => void }) {
  const { t } = useI18n();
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
        <button type="button" autoFocus onClick={onClose}>{t("Cancel")}</button>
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
  const { t } = useI18n();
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
  const shown = stage(freshInvite(issued, view), t);
  const listError = paired ? null : rosterError(baseline.current, view.answered, view.error, view.ready ? now : 0, t);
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
  const waiting = <p role="status">{!view.ready ? t("Waiting to reconnect to the host…") : baseline.current.known ? t("Asking the host for a code…") : t("Loading the paired devices…")}</p>;
  let content: ReactNode;
  if (paired) {
    content = <div className="add-device-done">
      <span className="add-device-check" aria-hidden="true">✓</span>
      <h3>{t("%@ is paired", paired.name ?? t("The new device"))}</h3>
      <p className="note">{t("It sees every conversation. You can manage it in Paired Devices.")}</p>
      <button type="button" onClick={another}>{t("Add Another")}</button>
    </div>;
  } else if (listError) {
    content = <div className="add-device-error" role="alert">
      <h3>{t("Couldn’t load the paired devices")}</h3>
      <p>{listError}</p>
      <button type="button" disabled={!view.ready} onClick={reload}>{t("Try Again")}</button>
    </div>;
  } else if (shown && "code" in shown) {
    const invite = shown.code;
    const expired = invite.expiresAt <= now;
    content = <>
      <p>{t("On the new iPhone, iPad or Mac, scan this code with the camera or in Yorozu, or open the link there.")}</p>
      {expired ? <div className="add-device-expired">
        <p className="note" role="status">{t("This code has expired.")}</p>
        <button type="button" disabled={!view.ready} onClick={ask}>{t("New Code")}</button>
      </div> : <div className="qr-panel">
        <LocalizedShared><CodeImage text={invite.webLink} /></LocalizedShared>
        <p className="note">{t("Valid for %@, for one device.", remaining(invite.expiresAt - now))}</p>
      </div>}
      <button type="button" onClick={() => {
        const write = navigator.clipboard?.writeText(invite.webLink);
        if (!write) { setCopy("failed"); return; }
        write.then(() => setCopy("copied"), () => setCopy("failed"));
      }}>{copy === "copied" ? t("Link Copied") : t("Copy the Link")}</button>
      {copy === "failed" && <div className="add-device-copy">
        <p className="note" role="alert">{t("Couldn’t copy the link. Select it and copy it yourself.")}</p>
        <input readOnly aria-label={t("Pairing link")} value={invite.webLink} onFocus={e => e.currentTarget.select()} />
      </div>}
      {invite.fingerprint && <div className="add-device-fingerprint">
        <p className="note">{t("Host fingerprint")}</p>
        <code>{invite.fingerprint}</code>
        <p className="note">{t("The new device shows it before pairing. Pair only if they match.")}</p>
      </div>}
    </>;
  } else if (shown && "error" in shown) {
    content = <div className="add-device-error" role="alert">
      <h3>{t("Couldn’t make a code")}</h3>
      <p>{shown.error}</p>
      <button type="button" disabled={!view.ready} onClick={ask}>{t("Try Again")}</button>
    </div>;
  } else {
    content = waiting;
  }
  return <dialog ref={dialog} className="settings-dialog add-device" aria-labelledby="add-device-title" onClose={onDone}>
    <header><h2 id="add-device-title">{t("Add a Device")}</h2><button type="button" onClick={() => dialog.current?.close()}>{t("Done")}</button></header>
    <div className="add-device-body">{content}</div>
  </dialog>;
}

export function Devices({ view, imported, act, canOrganize = view.ready }: { canOrganize?: boolean; view: DevicesView; imported?: boolean; act: Act }) {
  const { locale: language, t } = useI18n();
  const locale = formatLocale(language);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [renaming, setRenaming] = useState<DeviceInfo | null>(null);
  const [name, setName] = useState("");
  const [adding, setAdding] = useState(false);
  const canAdd = view.available && view.inviteAvailable;
  if (adding && !canAdd) setAdding(false);
  useEffect(() => { if (view.ready && view.available) act(command("refresh_devices")); }, [view.ready, view.available]);
  const current = view.devices?.find(d => d.current);
  const revokeOther = (device: DeviceInfo) => setConfirmation({
    title: t("Revoke access for this device?"),
    message: t("It stops reaching the host and has to pair again."),
    label: t("Revoke Access"),
    run: () => act(command("remove_device", { id: device.id })),
  });
  return <div className="devices">
    {view.available && <Section title={t("Paired Devices")} footer={t("A removed device stops reaching the host at once and has to pair again.")}>
      {view.devices ? <ul className="devices-list">
        {view.devices.map(device => <li key={device.id}>
          <div>
            <div className="device-name">{device.name ?? t("Unknown device")}{device.current && <span className="note"> {t("This Device")}</span>}</div>
            <div className="note">{pairedOn(device.pairedAt, locale)}</div>
            {view.unconfirmed.includes(device.id) && <p className="devices-error" role="alert">{t("Lost the connection before the host confirmed the removal. This device may still have access.")}</p>}
          </div>
          {renaming?.id === device.id ? <form onSubmit={event => {
            event.preventDefault();
            if (!name.trim() || !canOrganize) return;
            act(command("rename_device", { id: device.id, name: name.trim() }));
            setRenaming(null);
          }}>
            <input aria-label={t("Device name")} value={name} onChange={event => setName(event.target.value)} maxLength={64} autoFocus />
            <button type="submit" disabled={!name.trim() || !canOrganize}>{t("Save")}</button>
            <button type="button" onClick={() => setRenaming(null)}>{t("Cancel")}</button>
          </form> : <button type="button" disabled={!canOrganize} onClick={() => {
            setName(device.name ?? ""); setRenaming(device);
          }}>{t("Rename…")}</button>}
          {!device.push && <span className="device-badge">{t("Push off")}</span>}
          {!device.current && <button type="button" className="danger-button" disabled={!view.ready} onClick={() => revokeOther(device)}>{t("Revoke Access…")}</button>}
        </li>)}
      </ul> : <p className="note" role="status">{view.ready ? t("Loading…") : t("Not connected")}</p>}
      {view.error && <p className="devices-error" role="alert">{view.error}</p>}
      {canAdd && <button type="button" disabled={!view.ready} onClick={() => setAdding(true)}>{t("Add a Device…")}</button>}
    </Section>}
    <Section footer={imported
      ? t("This app uses the Yorozu Mac app’s pairing. Forget clears only this app’s copy. Revoke removes the shared device on the host and signs out both apps.")
      : t("Forget clears this device only. Revoke removes access on the host and requires a new pairing.")}>
      <button type="button" className="danger-button" onClick={() => setConfirmation({
        title: t("Forget this device?"),
        message: imported
          ? t("Clears this app’s copy of the pairing and cached chats here. The Yorozu Mac app stays paired, and its device stays listed on the host.")
          : t("Clears the pairing and cached chats here. It does not revoke access on the host."),
        label: t("Forget This Device"),
        run: () => act(command("forget_pairing")),
      })}>{t("Forget This Device")}</button>
      {view.available && <button type="button" className="danger-button" disabled={!view.ready || !current || view.revoke === "pending"} onClick={() => setConfirmation({
        title: imported ? t("Revoke access for both Yorozu apps?") : t("Revoke this device’s access?"),
        message: imported
          ? t("This app uses the Yorozu Mac app’s pairing, so revoking it signs out both apps. Once the host confirms, the pairing and cached chats here are cleared, and the Mac app has to pair again.")
          : t("Asks the host to revoke access. Once the host confirms, the pairing and cached chats here are cleared."),
        label: t("Revoke Access"),
        run: () => act(command("revoke_this_device")),
      })}>{view.revoke === "pending" ? t("Revoking…") : t("Revoke This Device’s Access")}</button>}
      {view.revoke === "failed" && <div className="devices-error" role="alert">
        <p>{t("The host didn’t confirm the revoke, so the pairing and data on this device have been kept. The host may already have revoked its access.")}</p>
        <button type="button" disabled={!view.ready || !current} onClick={() => act(command("revoke_this_device"))}>{t("Try Again")}</button>
      </div>}
    </Section>
    <Confirm confirmation={confirmation} onClose={() => setConfirmation(null)} />
    {canAdd && adding && <AddDevice view={view} act={act} onDone={() => setAdding(false)} />}
  </div>;
}
