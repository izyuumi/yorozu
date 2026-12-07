import { useEffect, useState } from "react";
import { command as run, type HostView, type SignInProvider, type Snapshot } from "../api";
import { formatLocale } from "../formatLocale";
import { useI18n, type Translator } from "../i18n";
import { bannerProviders, command, copy, routeLabel, statusLabel } from "./hostLogic";
import type { Route } from "./localNetworkLogic";
import "./host.css";

const name = (p: SignInProvider) => p.id;
const sentence = (providers: SignInProvider[], t: Translator, locale: string) =>
  t(
    "The host can’t sign in to %@. Some replies or titles may be slow or fail.",
    new Intl.ListFormat(locale, { type: "conjunction" }).format(providers.map(name)),
  );

function CopyLine({ text, label }: { text: string; label: string }) {
  const { t } = useI18n();
  const [failed, setFailed] = useState(false);
  const write = (value: string) => navigator.clipboard.writeText(value);
  return <div className="sign-in-copy-wrap">
    <div className="sign-in-copy">
      <code title={text} className={failed ? "sign-in-copy-failed" : undefined}>{text}</code>
      <button className="link-button" aria-label={label} onClick={() => void copy(text, write).then(ok => setFailed(!ok))}>{t("Copy")}</button>
    </div>
    {failed && <p role="alert">{t("Couldn’t copy. Select the command and copy it yourself.")}</p>}
  </div>;
}

function ProviderRow({ provider, named }: { provider: SignInProvider; named?: boolean }) {
  const { t } = useI18n();
  return <div className="sign-in-provider">
    {named && <strong>{name(provider)}</strong>}
    <CopyLine text={command(provider)} label={t("Copy the sign-in command for %@", provider.id)} />
  </div>;
}

export function SignInBanner({ snapshot, act }: { snapshot: Snapshot; act: (task: Promise<void>) => void }) {
  const { locale: language, t } = useI18n();
  const locale = formatLocale(language);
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
      <p>{sentence(providers, t, locale)}</p>
      <button className="icon-button" aria-label={t("Dismiss for 24 hours")} title={t("Dismiss for 24 hours")} onClick={() => act(run("dismiss_sign_in", { ids: providers.map(name) }))}>×</button>
    </div>
    {providers.map(p => <ProviderRow key={p.id} provider={p} />)}
  </div>;
}

function Row({ label, value }: { label: string; value: string }) {
  return <div className="host-row"><dt>{label}</dt><dd>{value}</dd></div>;
}

export function Host({ host, status, via }: { host: HostView; status: string | null; via?: Route }) {
  const { locale: language, t } = useI18n();
  const locale = formatLocale(language);
  const route = routeLabel(host, via, t);
  return <>
    <h3>{t("Host")}</h3>
    <dl className="host-list">
      {host.name && <Row label={t("Name")} value={host.name} />}
      {host.agent && <Row label={t("Agent")} value={host.agent} />}
      {host.hostVersion && <Row label={t("OpenClaw")} value={host.hostVersion} />}
      {host.app && <Row label={t("Yorozu Plugin")} value={host.app} />}
      {host.capabilities && <Row label={t("Capabilities")} value={host.capabilities.length ? host.capabilities.join(", ") : t("None")} />}
      <Row label={t("Status")} value={statusLabel(host, status, t)} />
      {route && <Row label={t("Connection")} value={route} />}
      <Row label={t("Relay")} value={host.relay} />
      <Row label={t("Host Fingerprint")} value={host.fingerprint} />
      {host.pairedAt !== undefined && <Row label={t("Paired")} value={new Date(host.pairedAt).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })} />}
    </dl>
    {host.signIn && <>
      <h3>{t("Model sign-in")}</h3>
      {host.signIn.length === 0 ? <p className="note">{t("No sign-in problems found.")}</p> : host.signIn.map(p => <ProviderRow key={p.id} provider={p} named />)}
    </>}
  </>;
}
