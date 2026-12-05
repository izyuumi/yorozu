import { useEffect, useState } from "react";
import type { HostView, SignInProvider, Snapshot } from "../api";
import "./host.css";

let dismissed: { set: string; until: number } | null = null;
const dismissFor = 24 * 60 * 60 * 1000;
const setKey = (providers: SignInProvider[]) => JSON.stringify(providers.map(p => JSON.stringify(p)).sort());
const name = (p: SignInProvider) => p.label ?? p.id;
const sentence = (providers: SignInProvider[]) =>
  `The host can’t sign in to ${new Intl.ListFormat(undefined, { type: "conjunction" }).format(providers.map(name))}. Some replies or titles may be slow or fail.`;

function hiddenUntil(providers: SignInProvider[]): number | null {
  return dismissed && dismissed.set === setKey(providers) && dismissed.until > Date.now() ? dismissed.until : null;
}

function CopyLine({ text, label }: { text: string; label: string }) {
  return <div className="sign-in-copy">
    <code title={text}>{text}</code>
    <button className="link-button" aria-label={label} onClick={() => void navigator.clipboard.writeText(text)}>Copy</button>
  </div>;
}

function ProviderRow({ provider, named }: { provider: SignInProvider; named?: boolean }) {
  const hint = provider.hostHint;
  return <div className="sign-in-provider">
    {named && <strong>{name(provider)}</strong>}
    {provider.hostStep === "old-profile-first"
      ? <p>Signed in. One step left on the host: in OpenClaw’s Models page, remove the old {name(provider)} sign-in or move the new one first.</p>
      : hint ? <>
        <CopyLine text={hint} label={`Copy the sign-in command for ${provider.id}`} />
        {hint === "openclaw models auth login --provider anthropic" && <p>Run this on the host. If it asks how to sign in, choose an API key.</p>}
      </> : <CopyLine text={`openclaw models auth login --provider ${provider.id}`} label={`Copy the sign-in command for ${provider.id}`} />}
  </div>;
}

export function SignInBanner({ snapshot }: { snapshot: Snapshot }) {
  const providers = snapshot.host?.signIn ?? [];
  const [, rerender] = useState(0);
  const unpaired = snapshot.pairing.state === "unpaired" || snapshot.pairing.state === "removed";
  useEffect(() => { if (unpaired) dismissed = null; }, [unpaired]);
  const until = providers.length ? hiddenUntil(providers) : null;
  useEffect(() => {
    if (until === null) return;
    const timer = setTimeout(() => rerender(n => n + 1), Math.min(until - Date.now() + 50, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [until]);
  if (!providers.length || until !== null) return null;
  const dismiss = () => {
    dismissed = { set: setKey(providers), until: Date.now() + dismissFor };
    rerender(n => n + 1);
  };
  return <div className="sign-in-banner" role="status">
    <div className="sign-in-banner-head">
      <p>{sentence(providers)}</p>
      <button className="icon-button" aria-label="Dismiss for 24 hours" title="Dismiss for 24 hours" onClick={dismiss}>×</button>
    </div>
    {providers.map(p => <ProviderRow key={p.id} provider={p} />)}
  </div>;
}

function Row({ label, value }: { label: string; value: string }) {
  return <div className="host-row"><dt>{label}</dt><dd>{value}</dd></div>;
}

export function Host({ host, status }: { host: HostView; status: string | null }) {
  return <>
    <h3>Host</h3>
    <dl className="host-list">
      {host.name && <Row label="Name" value={host.name} />}
      {host.agent && <Row label="Agent" value={host.agent} />}
      {host.hostVersion && <Row label="OpenClaw" value={host.hostVersion} />}
      {host.app && <Row label="Yorozu Plugin" value={host.app} />}
      <Row label="Status" value={status ?? "Connecting…"} />
      <Row label="Relay" value={host.relay} />
      <Row label="Host Fingerprint" value={host.fingerprint} />
      {host.pairedAt !== undefined && <Row label="Paired" value={new Date(host.pairedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })} />}
    </dl>
    {host.signIn && <>
      <h3>Model sign-in</h3>
      {host.signIn.length === 0 ? <p className="note">No sign-in problems found.</p> : host.signIn.map(p => <ProviderRow key={p.id} provider={p} named />)}
    </>}
  </>;
}
