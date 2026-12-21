import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  fetchAttachment,
  listDownloads,
  onDownloadsChanged,
  openAttachment,
  removeDownloads,
  revealAttachment,
  saveAttachmentAs,
  startAttachmentDrag,
  type DownloadView,
} from "../api";
import { AttachmentIcon } from "../components/Attachments";
import { formatBytes } from "../components/attachmentsModel";
import { nativeDrag } from "../components/nativeDrag";
import { ChatHeader } from "../components/shared/ClientUI";
import { formatLocale } from "../formatLocale";
import { useI18n } from "../i18n";
import { asAttachment, availableFilter, DEFAULT_FILTER, filterDownloads, fileKind, formatTime, revealLabel, scopedDownloads, threads, type DownloadsFilter } from "./downloadsModel";
import "./downloads.css";

type Act = (task: Promise<void>) => void;

export function Downloads({ act, open, attachmentsAvailable, header }: {
  act: Act; open: (convId: string, messageId: string) => void; attachmentsAvailable: boolean;
  header: { navigation: ReactNode; actions: ReactNode };
}) {
  const { locale: language, t } = useI18n();
  const locale = formatLocale(language);
  const [list, setList] = useState<DownloadView[] | null>(null);
  const [filter, setFilter] = useState<DownloadsFilter>(DEFAULT_FILTER);
  const [copied, setCopied] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const requests = useRef(0);
  const reload = () => {
    const request = ++requests.current;
    setFailed(false);
    act(listDownloads().then(next => {
      if (request !== requests.current) return;
      setList(next);
      setFilter(current => availableFilter(next, current));
    }, error => {
      if (request === requests.current) setFailed(true);
      throw error;
    }));
  };
  useEffect(() => onDownloadsChanged(reload), []);
  const entries = list ?? [];
  const change = (patch: Partial<DownloadsFilter>) => setFilter(current => availableFilter(entries, { ...current, ...patch }));
  const scoped = scopedDownloads(entries, filter.includeMine);
  const shown = filterDownloads(entries, filter);
  const day = new Intl.DateTimeFormat(locale, { dateStyle: "long" });
  const time = new Intl.DateTimeFormat(locale, { timeStyle: "short" });
  const groups: { label: string; entries: DownloadView[] }[] = [];
  for (const entry of shown) {
    const label = formatTime(day, entry.downloadedAtMs);
    const last = groups[groups.length - 1];
    if (last?.label === label) last.entries.push(entry);
    else groups.push({ label, entries: [entry] });
  }
  const copyPath = (entry: DownloadView) => act(navigator.clipboard.writeText(entry.localPath).then(() => setCopied(entry.attachmentId)));
  const clearLabel = t("Clear List");
  const actions = <>
    <button type="button" className="downloads-clear" disabled={shown.length === 0}
      onClick={() => act(removeDownloads(shown.map(entry => entry.attachmentId)).then(reload))}>{clearLabel}</button>
    {header.actions}
  </>;
  return <section className="conversation downloads" aria-labelledby="downloads-title">
    <ChatHeader title={t("Downloads")} titleId="downloads-title" navigation={header.navigation} actions={actions} />
    <div className="transcript"><div className="reading-column">
      <div className="downloads-filters" role="search">
        <input type="search" placeholder={t("Search Downloads")} aria-label={t("Search Downloads")} value={filter.query}
          onChange={event => change({ query: event.target.value })} />
        <select aria-label={t("File Type")} value={filter.kind} onChange={event => change({ kind: event.target.value as DownloadsFilter["kind"] })}>
          <option value="all">{t("All Types")}</option>
          <option value="images">{t("Images")}</option>
          <option value="documents">{t("Documents")}</option>
          <option value="other">{t("Other")}</option>
        </select>
        <select aria-label={t("Conversation")} value={filter.convId} onChange={event => change({ convId: event.target.value })}>
          <option value="">{t("All Conversations")}</option>
          {threads(scoped).map(thread => <option key={thread.convId} value={thread.convId}>{thread.title || t("Untitled")}</option>)}
        </select>
        <label className="downloads-mine">
          <input type="checkbox" checked={filter.includeMine} onChange={event => change({ includeMine: event.target.checked })} />
          {t("Include My Files")}
        </label>
      </div>
      {list === null ? failed
        ? <div className="empty-chat" role="alert"><p>{t("Couldn’t read the downloads list.")}</p>
          <button type="button" className="attachment-action-btn" onClick={reload}>{t("Try Again")}</button></div>
        : <p className="empty-chat" role="status">{t("Loading…")}</p>
        : scoped.length === 0 ? <div className="empty-chat"><h2><AttachmentIcon name="download" /> {t("No downloads")}</h2><p>{t("Files the agent sends appear here once they download.")}</p></div>
          : shown.length === 0 ? <p className="empty-chat" role="status">{t("No matching downloads")}</p>
            : groups.map(group => <section key={group.label} className="downloads-day" aria-label={group.label}>
              <h2>{group.label}</h2>
              <ul className="downloads-list">{group.entries.map(entry => <DownloadRow key={entry.attachmentId} entry={entry}
                time={formatTime(time, entry.downloadedAtMs)} copied={copied === entry.attachmentId} attachmentsAvailable={attachmentsAvailable}
                act={act} open={open} copyPath={copyPath} remove={() => act(removeDownloads([entry.attachmentId]).then(reload))} />)}</ul>
            </section>)}
    </div></div>
  </section>;
}

function DownloadRow({ entry, time, copied, attachmentsAvailable, act, open, copyPath, remove }: {
  entry: DownloadView; time: string; copied: boolean; attachmentsAvailable: boolean; act: Act;
  open: (convId: string, messageId: string) => void; copyPath: (entry: DownloadView) => void; remove: () => void;
}) {
  const { t } = useI18n();
  const attachment = asAttachment(entry);
  const present = entry.existsOnDisk;
  const meta = [formatBytes(entry.sizeBytes), time, entry.conversationTitle || t("Untitled"), entry.senderKind === "user" ? t("Sent by you") : ""]
    .filter(Boolean).join(" · ");
  const openFile = () => act(openAttachment(attachment).then(() => {}));
  return <li className={present ? "download-row" : "download-row missing"}>
    <button type="button" className="download-main" disabled={!present} title={entry.filename} onClick={openFile}
      {...(present ? nativeDrag(() => act(startAttachmentDrag(attachment))) : {})}>
      <span className="download-icon"><AttachmentIcon name={!present ? "warning" : fileKind(entry.mimeType) === "images" ? "photo" : "file"} /></span>
      <span className="download-copy">
        <span className="download-name">{entry.filename}</span>
        <span className="download-meta">{meta}</span>
        {!present && <span className="download-missing">{t("File missing")}</span>}
        {copied && <span className="download-meta" role="status">{t("Path copied")}</span>}
      </span>
    </button>
    <div className="download-actions">
      {present ? <>
        <button type="button" className="attachment-action-btn" onClick={openFile}>{t("Open")}</button>
        <button type="button" className="attachment-action-btn" onClick={() => act(revealAttachment(attachment))}>{t(revealLabel(navigator.userAgent))}</button>
        <button type="button" className="attachment-action-btn" onClick={() => copyPath(entry)}>{t("Copy Path")}</button>
        <button type="button" className="attachment-action-btn" onClick={() => act(saveAttachmentAs(attachment).then(() => {}))}>{t("Save As…")}</button>
      </> : <button type="button" className="attachment-action-btn" disabled={!attachmentsAvailable}
        onClick={() => act(fetchAttachment(attachment))}>{t("Download Again")}</button>}
      {entry.conversationId && <button type="button" className="attachment-action-btn" onClick={() => open(entry.conversationId, entry.messageId)}>{t("Go to Message")}</button>}
      <button type="button" className="attachment-action-btn" onClick={remove}>{t("Remove from List")}</button>
    </div>
  </li>;
}
