import { ThreadFilter } from "./ThreadFilter";
import { messageGroups, senderBadge, type Mode } from "./threadGroups";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  command,
  discardStagedAttachment,
  onAttachmentDrag,
  stageDroppedAttachments,
  type CronJob,
  type DeviceInfo,
  type OpenConv,
  type StagedAttachment,
  type TransferView,
} from "../api";
import { AttachmentDropOverlay } from "../components/Attachments";
import { MAX_ATTACHMENTS, applyAttachmentBatch, formatTooMany, updateComposerDraft } from "../components/attachmentsModel";
import { Composer } from "../components/Composer";
import { Message } from "../components/Message";
import { ChatHeader } from "../components/shared/ClientUI";
import "../components/liveness.css";
import { useI18n } from "../i18n";
import { seekStep } from "./search";
import { historyControls, itemKey, pageFlight, transcript } from "./transcript";

type ReadingPosition = { id?: string; offset: number; top: number; follows: boolean };
export type ConversationMemory = { draft: string; draftListeners?: Set<() => void>; scroll?: ReadingPosition; automation?: CronJob; attachments?: StagedAttachment[]; attachmentError?: string; sending?: boolean };

export function Conversation({ devices = [], conversation: c, canReact, transfers, attachmentsAvailable, mediaMaxBytes, memory, act, actions, status, navigation, target, reached }: {
  devices?: DeviceInfo[];
  conversation: OpenConv; canReact: boolean; transfers: TransferView[]; attachmentsAvailable: boolean; mediaMaxBytes: number; memory: ConversationMemory; act: (task: Promise<void>) => void; actions: ReactNode; status: ReactNode; navigation: ReactNode;
  target?: { messageId: string; nonce: number }; reached?: () => void;
}) {
  const { t } = useI18n();
  const centeredHit = useRef<{ nonce: number; row: HTMLElement } | undefined>(undefined);
  const seekFrom = useRef<string | undefined>(undefined);
  const scroll = useRef<HTMLDivElement>(null);
  const dropSurface = useRef<HTMLElement>(null);
  const opened = useRef(false);
  const previous = useRef<{ first?: string; last?: string; height: number; bottom: boolean; offset: number }>({ height: 0, bottom: true, offset: 0 });
  const [loading, setLoading] = useState(false);
  const [showLatest, setShowLatest] = useState(false);
  const [dragging, setDragging] = useState(false);
  const anchor = useRef<{ id: string; top: number } | undefined>(undefined);
  const [page] = useState(() => pageFlight(() => setLoading(false)));
  const [mode, setMode] = useState<Mode>("all");
  const view = transcript(c.items, c.typing);
  const groups = messageGroups(view.rows, mode, devices);
  const history = historyControls({ visible: view.rows.length, olderMore: c.olderMore, fresh: !!c.fresh, typing: c.typing, retry: c.retry });
  useEffect(() => page.finish, []);
  useEffect(() => {
    if (!attachmentsAvailable) {
      setDragging(false);
      return;
    }
    return onAttachmentDrag(event => {
      if (document.querySelector("dialog[open]")) {
        setDragging(false);
        return;
      }
      const scale = window.devicePixelRatio;
      const hit = event.x == null || event.y == null ? null
        : document.elementFromPoint(event.x / scale, event.y / scale);
      const overChat = hit !== null && dropSurface.current?.contains(hit);
      if (event.type === "enter" || event.type === "over") {
        setDragging(!!overChat);
      } else if (event.type === "leave") {
        setDragging(false);
      } else if (event.type === "drop") {
        setDragging(false);
        if (!overChat || !event.dropId) return;
        const remaining = Math.max(0, MAX_ATTACHMENTS - (memory.attachments?.length ?? 0));
        if (remaining === 0) {
          updateComposerDraft(memory, { attachmentError: formatTooMany(MAX_ATTACHMENTS, t) });
          return;
        }
        void stageDroppedAttachments(event.dropId, remaining).then(result => {
          applyAttachmentBatch(memory, result, mediaMaxBytes, t, discardStagedAttachment);
        }, error => {
          updateComposerDraft(memory, { attachmentError: String(error) });
        });
      }
    });
  }, [attachmentsAvailable, mediaMaxBytes, memory, t]);
  const takeAnchor = () => {
    const viewport = scroll.current;
    if (viewport) {
      const row = Array.from(viewport.querySelectorAll<HTMLElement>("[data-message-anchor]"))
        .find(el => el.getBoundingClientRect().bottom > viewport.getBoundingClientRect().top);
      if (row) anchor.current = { id: row.dataset.messageAnchor!, top: row.getBoundingClientRect().top };
    }
  };
  const loadEarlier = () => {
    if (!history.older || !page.start()) return;
    takeAnchor();
    setLoading(true);
    act(command("load_older", { convId: c.convId }).catch(error => { page.finish(); throw error; }));
  };
  const storeReadingPosition = (node: HTMLDivElement) => {
    if (!view.rows.length) return;
    const edge = node.getBoundingClientRect().top;
    const row = Array.from(node.querySelectorAll<HTMLElement>("[data-message-anchor]")).find(el => el.getBoundingClientRect().bottom > edge);
    memory.scroll = { id: row?.dataset.messageAnchor, offset: row ? row.getBoundingClientRect().top - edge : 0,
      top: node.scrollTop, follows: node.scrollHeight - node.scrollTop - node.clientHeight < 48 };
  };
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node) return;
    const first = view.pageEdge, last = view.last;
    const old = previous.current;
    const prepended = !!old.first && first !== old.first && c.items.some(item => itemKey(item) === old.first);
    if (!opened.current && view.rows.length) {
      opened.current = true;
      const saved = memory.scroll;
      const same = saved?.id && Array.from(node.querySelectorAll<HTMLElement>("[data-message-anchor]")).find(row => row.dataset.messageAnchor === saved.id);
      if (saved && !saved.follows) node.scrollTop = same ? same.getBoundingClientRect().top - node.getBoundingClientRect().top + node.scrollTop - saved.offset : saved.top;
      else node.scrollTop = node.scrollHeight;
    } else if (prepended) {
      const mark = anchor.current;
      const element = mark && Array.from(node.querySelectorAll<HTMLElement>("[data-message-anchor]")).find(row => row.dataset.messageAnchor === mark.id);
      node.scrollTop += element && mark ? element.getBoundingClientRect().top - mark.top : node.scrollHeight - old.height;
      anchor.current = undefined;
    } else if (old.bottom && (last !== old.last || c.typing)) node.scrollTop = node.scrollHeight;
    if ((prepended || !c.olderMore) && page.active()) page.finish();
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
    previous.current = { first, last, height: node.scrollHeight, bottom: distance < 48, offset: node.scrollTop };
    setShowLatest(distance >= 140);
    storeReadingPosition(node);
  }, [c.items, c.olderMore, c.typing]);
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!target || !node) return;
    const row = Array.from(node.querySelectorAll<HTMLElement>("[data-message-anchor]")).find(el => el.dataset.messageAnchor === target.messageId);
    const first = `${target.nonce}:${view.pageEdge}`;
    const centered = centeredHit.current?.nonce === target.nonce && centeredHit.current.row === row;
    const step = seekStep({ items: c.items.length, found: !!row, fresh: !!c.fresh, olderMore: c.olderMore, loading,
      stalled: seekFrom.current === first, centered, abandoned: c.openingRefreshUnavailable });
    if (row && step.startsWith("scroll")) {
      centeredHit.current = { nonce: target.nonce, row };
      row.scrollIntoView({ block: "center" });
      const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
      previous.current.offset = node.scrollTop;
      previous.current.bottom = distance < 48;
      setShowLatest(distance >= 140);
      storeReadingPosition(node);
    }
    if (step === "scroll-done" || step === "done") reached?.();
    else if (step === "load") { seekFrom.current = first; loadEarlier(); }
  }, [target, c.items, c.olderMore, c.fresh, c.openingRefreshUnavailable, loading]);
  return <section ref={dropSurface} className="conversation" aria-label={c.title} data-awaiting={c.awaiting ? "true" : undefined}>
    {dragging && <AttachmentDropOverlay />}
    <ChatHeader title={c.title || t("New conversation")} status={status} actions={actions} navigation={navigation} />
    <ThreadFilter devices={devices} mode={mode} change={setMode} />
    {c.stalled && <div className="status-banner" role="status">
      <svg className="status-banner-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M5 22h14M5 2h14M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2" />
      </svg>
      <span>{t("The agent hasn’t responded in 5 minutes.")}</span>
    </div>}
    <div className="transcript" ref={scroll} tabIndex={0} role="region" aria-label={t("Message history")} onScroll={e => {
      const node = e.currentTarget, top = node.scrollTop;
      if (target && Math.abs(top - previous.current.offset) > 1) reached?.();
      if (page.active()) takeAnchor();
      else if (top < previous.current.offset && top < 80) loadEarlier();
      const distance = node.scrollHeight - top - node.clientHeight;
      previous.current.bottom = distance < 48;
      previous.current.offset = top;
      setShowLatest(distance >= 140);
      storeReadingPosition(node);
    }}>
      <div className="reading-column">
        {history.older && <div className="history-control"><button disabled={loading} onClick={() => { if (target) reached?.(); loadEarlier(); }}>{loading ? t("Loading earlier messages…") : t("Load earlier messages")}</button></div>}
        {history.empty && <div className="empty-chat"><h2>{t("Start a chat")}</h2><p>{t("Write a message to your Yorozu assistant.")}</p></div>}
        {groups.map(group => <div key={group.id ?? ""}>
          {group.title && <h3 className="device-heading">{group.title}</h3>}
          <ol aria-label={group.title ?? t("Messages")}>{group.rows.map(item => <Message senderBadge={senderBadge(devices, item)} key={`${item.kind}:${item.id}`} item={item} convId={c.convId} act={act} canReact={canReact} latest={item === view.latestAgent} hasErrorRow={item.kind === "user" && view.errorTargets.has(item.id)} transfers={transfers} attachmentsAvailable={attachmentsAvailable} />)}</ol>
        </div>)}
        {c.typing && <p className="typing-indicator" role="status" aria-label={t("The agent is typing")}>
          <svg aria-hidden="true" width="2em" height="1.5em" viewBox="0 0 24 18" fill="currentColor">
            <circle cx="4" cy="9" r="2.5" />
            <circle cx="12" cy="9" r="2.5" />
            <circle cx="20" cy="9" r="2.5" />
          </svg>
        </p>}
      </div>
    </div>
    <div className="composer-area"><div className="reading-column">
      {showLatest && <button type="button" className="latest" aria-label={t("Jump to Latest")} onClick={() => {
        if (scroll.current) {
          if (target) reached?.();
          scroll.current.scrollTop = scroll.current.scrollHeight;
          scroll.current.focus({ preventScroll: true });
        }
      }}>↓</button>}
      <Composer convId={c.convId} memory={memory} transfers={transfers} attachmentsAvailable={attachmentsAvailable} mediaMaxBytes={mediaMaxBytes} act={act} />
    </div></div>
  </section>;
}
