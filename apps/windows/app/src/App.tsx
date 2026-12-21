import { useEffect, useRef, useState } from "react";
import { command, discardStagedAttachment, fetchSnapshot, onChanged, onNotificationOpen, type Snapshot, type TransferView } from "./api";
import { DEFAULT_MAX_BYTES } from "./components/attachmentsModel";
import { Pairing } from "./screens/Pairing";
import { Status } from "./screens/Status";
import { Host, SignInBanner } from "./screens/Host";
import { Removed } from "./screens/Removed";
import { List, useConversationSearch } from "./screens/List";
import { Crons } from "./screens/Crons";
import { Downloads } from "./screens/Downloads";
import { startAutomationChat } from "./screens/automation";
import { forgetErased } from "./screens/erased";
import { Devices } from "./screens/Devices";
import { LocalNetworkExplainer, LocalNetworkToggle } from "./screens/LocalNetwork";
import { Conversation, type ConversationMemory } from "./screens/Conversation";
import { ChatHeader, ClientIcon } from "./components/shared/ClientUI";
import "./components/chat.css";
import { useI18n } from "./i18n";

const EMPTY_TRANSFERS: TransferView[] = [];

export function App() {
  const { t } = useI18n();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [dismissed, setDismissed] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const mobileChats = useRef<HTMLDialogElement>(null);
  const previousPairing = useRef<Snapshot["pairing"]["state"] | undefined>(undefined);
  const conversationMemory = useRef(new Map<string, ConversationMemory>());
  const erasedSeen = useRef(0);
  const settings = useRef<HTMLDialogElement>(null);
  const [settingsSession, setSettingsSession] = useState(0);
  const [section, setSection] = useState<"chats" | "crons" | "downloads">("chats");
  const act = (task: Promise<void>) => { void task.catch(e => setError(String(e))); };
  const search = useConversationSearch(act);
  const [target, setTarget] = useState<{ convId: string; messageId: string; nonce: number } | null>(null);
  const searchSelection = useRef(0);
  const reveal = (convId: string, messageId?: string) =>
    setTarget(messageId ? { convId, messageId, nonce: ++searchSelection.current } : null);
  useEffect(() => {
    let active = true;
    let request = 0;
    const refresh = () => { const id = ++request; void fetchSnapshot().then(value => {
      if (active && id === request) setSnapshot(value);
    }).catch(e => { if (active) setError(String(e)); }); };
    const stop = onChanged(refresh); refresh();
    return () => { active = false; stop(); };
  }, []);
  useEffect(() => onNotificationOpen(() => {
    settings.current?.close();
    mobileChats.current?.close();
    setSection("chats");
    setTarget(null);
  }), []);
  useEffect(() => {
    if (snapshot && snapshot.pairing.state !== "paired") {
      conversationMemory.current.clear();
      search.setQuery("");
      setTarget(null);
    }
    if (previousPairing.current === "paired" && snapshot?.pairing.state === "unpaired") document.getElementById("pairing-link")?.focus();
    previousPairing.current = snapshot?.pairing.state;
  }, [snapshot?.pairing.state]);
  useEffect(() => {
    if (snapshot?.erased?.length) act(command("ack_erased", { seq: erasedSeen.current }));
  }, [snapshot]);
  useEffect(() => {
    const width = matchMedia("(max-width: 45rem)");
    const closeOnWide = () => { if (!width.matches) mobileChats.current?.close(); };
    width.addEventListener("change", closeOnWide);
    return () => width.removeEventListener("change", closeOnWide);
  }, []);
  if (!snapshot) return <p className="app-opening" role={error ? "alert" : "status"}>{error || t("Opening Yorozu…")}</p>;
  const actions = <>
    <button aria-haspopup="dialog" onClick={() => { setSettingsSession(value => value + 1); settings.current?.showModal(); }}>{t("Connection")}</button>
    <button className="icon-button" aria-label={t("Settings")} title={t("Settings")} onClick={() => act(command("open_settings"))}><ClientIcon name="settings" /></button>
  </>;
  const status = <p role="status">{snapshot.status || t("Connecting…")}</p>;
  const navigation = <button className="icon-button mobile-chats-toggle" aria-label={t("Show chats")}
    aria-haspopup="dialog" aria-controls="win-mobile-chats" onClick={() => mobileChats.current?.showModal()}><ClientIcon name="chats" /></button>;
  for (const entry of snapshot.erased ?? []) {
    if (entry.seq <= erasedSeen.current) continue;
    for (const file of conversationMemory.current.get(entry.convId)?.attachments ?? []) {
      void discardStagedAttachment(file.id).catch(() => {});
    }
  }
  erasedSeen.current = forgetErased(conversationMemory.current, snapshot.erased, erasedSeen.current);
  let memory = snapshot.open && conversationMemory.current.get(snapshot.open.convId);
  if (snapshot.open && !memory) {
    memory = { draft: "" };
    conversationMemory.current.set(snapshot.open.convId, memory);
  }
  const crons = snapshot.crons;
  const showCrons = section === "crons" && !!crons;
  const chatAct = (task: Promise<void>) => { setSection("chats"); act(task); };
  const showDownloads = section === "downloads";
  const activeId = showCrons || showDownloads ? undefined : snapshot.open?.convId;
  const searchProps = { canOrganize: !!snapshot.canOrganize, canPatch: snapshot.canPatch, search: snapshot.search, field: search, reveal };
  const automations = (close?: () => void) => crons && ({ current: showCrons, show: () => {
    close?.(); setSection("crons"); act(command("open_conversation", { convId: null }));
  } });
  const downloads = (close?: () => void) => ({ current: showDownloads, show: () => {
    close?.(); setSection("downloads"); act(command("open_conversation", { convId: null }));
  } });
  const openMessage = (convId: string, messageId: string) => { reveal(convId, messageId || undefined); chatAct(command("open_conversation", { convId })); };
  return <div className="app">
    <main>
      <SignInBanner snapshot={snapshot} act={act} />
      {snapshot.replaced && <div className="app-notice" role="status"><p>{snapshot.status}</p><button type="button" onClick={() => act(command("retry_connection"))}>{t("Retry")}</button></div>}
      {snapshot.notice && snapshot.notice.seq > dismissed && <div className="app-notice"><p role="status">{snapshot.notice.text}</p><button aria-label={t("Dismiss status")} onClick={() => setDismissed(snapshot.notice!.seq)}>×</button></div>}
      {error && <div className="app-notice"><p role="alert">{error}</p><button aria-label={t("Dismiss error")} onClick={() => setError(null)}>×</button></div>}
      <LocalNetworkExplainer due={!!snapshot.localNetwork?.explainer} act={act} />
      {snapshot.pairing.state === "removed" ? <Removed reason={snapshot.pairing.reason} act={act} /> : snapshot.pairing.state === "paired" ? <>
        <div className="chat">
          <aside id="win-sidebar">
            <List devices={snapshot.devices?.devices ?? []} conversations={snapshot.list} activeId={activeId} act={chatAct} automations={automations()} downloads={downloads()} {...searchProps} />
          </aside>
          <div className="chat-content">
            {showCrons ? <Crons crons={crons} ready={snapshot.status === null} offline={snapshot.status || t("Connecting…")}
              open={convId => chatAct(command("open_conversation", { convId }))}
              edit={job => chatAct(startAutomationChat(conversationMemory.current, job, () => crypto.randomUUID(), convId => command("new_conversation", { convId })))} act={act} header={{ navigation, actions }} /> :
            showDownloads ? <Downloads act={act} open={openMessage} attachmentsAvailable={snapshot.attachmentsAvailable !== false} header={{ navigation, actions }} /> :
            snapshot.open && memory ? <Conversation devices={snapshot.devices?.devices ?? []} key={snapshot.open.convId} conversation={snapshot.open} canReact={!!snapshot.reactions}
              transfers={snapshot.transfers ?? EMPTY_TRANSFERS} attachmentsAvailable={snapshot.attachmentsAvailable !== false} mediaMaxBytes={snapshot.mediaMaxBytes ?? DEFAULT_MAX_BYTES}
              memory={memory} act={act} actions={actions} status={status} navigation={navigation}
              target={target?.convId === snapshot.open.convId ? target : undefined} reached={() => setTarget(null)} /> :
              <section className="conversation">
                <ChatHeader title={t("Chats")} navigation={navigation} status={status} actions={actions} />
                <div className="empty-chat"><h2>{t("Start a chat")}</h2><p>{t("Pick a recent conversation or start a new one.")}</p>
                  <button className="primary-button" onClick={() => act(command("new_conversation"))}>{t("New Conversation")}</button>
                </div>
              </section>}
          </div>
        </div>
        <dialog ref={mobileChats} id="win-mobile-chats" aria-labelledby="windows-chats">
          <header><h2 id="windows-chats">{t("Chats")}</h2><form method="dialog"><button aria-label={t("Close chats")} className="icon-button">×</button></form></header>
          <SignInBanner snapshot={snapshot} act={act} />
          <List devices={snapshot.devices?.devices ?? []} conversations={snapshot.list} activeId={activeId} act={task => { mobileChats.current?.close(); chatAct(task); }}
            automations={automations(() => mobileChats.current?.close())} downloads={downloads(() => mobileChats.current?.close())} {...searchProps} />
        </dialog>
        <dialog ref={settings} className="settings-dialog" aria-labelledby="windows-settings">
          <header><h2 id="windows-settings">{t("Connection")}</h2><form method="dialog"><button aria-label={t("Close")} className="icon-button">×</button></form></header>
          {snapshot.host && <Host host={snapshot.host} status={snapshot.status} via={snapshot.route} />}
          {snapshot.localNetwork && <LocalNetworkToggle view={snapshot.localNetwork} act={act} />}
          <Status key={settingsSession} snapshot={snapshot} act={act} />
          {snapshot.devices && <Devices canOrganize={!!snapshot.canOrganize} key={`devices-${settingsSession}`} view={snapshot.devices} imported={!!snapshot.importedPairing} act={act} />}
          <p className="note">{t("Yorozu")} {snapshot.version} ({snapshot.build})</p>
        </dialog>
      </> : <>
        <div className="entry-brand client-brand"><span aria-hidden="true" />{t("Yorozu")}</div>
        <Pairing pairing={snapshot.pairing} deviceCode={snapshot.deviceCode} canImportMacPairing={!!snapshot.canImportMacPairing} canPairWithThisMac={snapshot.canPairWithThisMac} findingLocalHost={snapshot.findingLocalHost} act={act} />
        {snapshot.pairing.state === "pairing" && <Status snapshot={snapshot} act={act} />}
      </>}
    </main>
  </div>;
}
