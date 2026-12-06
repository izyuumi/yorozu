import { useEffect, useState } from "react";
import { command as run, type HostView, type SignInProvider, type Snapshot } from "../api";
import { bannerProviders, command, copy, routeLabel, statusLabel } from "./hostLogic";
import type { Route } from "./localNetworkLogic";
import "./host.css";

const name = (p: SignInProvider) => p.id;
const sentence = (providers: SignInProvider[]) =>
  `The host can’t sign in to ${new Intl.ListFormat(undefined, { type: "conjunction" }).format(providers.map(name))}. Some replies or titles may be slow or fail.`;

function CopyLine({ text, label }: { text: string; label: string }) {
  const [failed, setFailed] = useState(false);
  const write = (t: string) => navigator.clipboard.writeText(t);
  return <div className="sign-in-copy-wrap">
    <div className="sign-in-copy">
      <code title={text} className={failed ? "sign-in-copy-failed" : undefined}>{text}</code>
      <button className="link-button" aria-label={label} onClick={() => void copy(text, write).then(ok => setFailed(!ok))}>Copy</button>
    </div>
    {failed && <p role="alert">Couldn’t copy. Select the command and copy it yourself.</p>}
  </div>;
}

function ProviderRow({ provider, named }: { provider: SignInProvider; named?: boolean }) {
  return <div className="sign-in-provider">
    {named && <strong>{name(provider)}</strong>}
    <CopyLine text={command(provider)} label={`Copy the sign-in command for ${provider.id}`} />
  </div>;
}

export function SignInBanner({ snapshot, act }: { snapshot: Snapshot; act: (task: Promise<void>) => void }) {
  const [, rerender] = useState(0);
  const until = snapshot.host?.signInHiddenUntil;
  useEffect(() => {
    if (until === undefined) return;
    const timer = setTimeout(() => rerender(n => n + 1), Math.min(Math.max(until - Date.now(), 0) + 50, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [until]);
  const providers = bannerProviders(snapshot.host, Date.now());
  if (!providers.length) return null;
  return <div className="sign-in-banner" role="status">
    <div className="sign-in-banner-head">
      <p>{sentence(providers)}</p>
      <button className="icon-button" aria-label="Dismiss for 24 hours" title="Dismiss for 24 hours" onClick={() => act(run("dismiss_sign_in", { ids: providers.map(name) }))}>×</button>
    </div>
    {providers.map(p => <ProviderRow key={p.id} provider={p} />)}
  </div>;
}

function Row({ label, value }: { label: string; value: string }) {
  return <div className="host-row"><dt>{label}</dt><dd>{value}</dd></div>;
}

export function Host({ host, status, via }: { host: HostView; status: string | null; via?: Route }) {
  const route = routeLabel(host, via);
  return <>
    <h3>Host</h3>
    <dl className="host-list">
      {host.name && <Row label="Name" value={host.name} />}
      {host.agent && <Row label="Agent" value={host.agent} />}
      {host.hostVersion && <Row label="OpenClaw" value={host.hostVersion} />}
      {host.app && <Row label="Yorozu Plugin" value={host.app} />}
      {host.capabilities && <Row label="Capabilities" value={host.capabilities.length ? host.capabilities.join(", ") : "None"} />}
      <Row label="Status" value={statusLabel(host, status)} />
      {route && <Row label="Connection" value={route} />}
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
