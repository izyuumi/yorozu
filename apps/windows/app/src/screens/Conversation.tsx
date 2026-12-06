import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  command,
  discardStagedAttachment,
  onAttachmentDrag,
  stageDroppedAttachments,
  type CronJob,
  type OpenConv,
  type StagedAttachment,
  type TransferView,
} from "../api";
import { AttachmentDropOverlay } from "../components/Attachments";
import { MAX_ATTACHMENTS, formatTooMany, mergeStagedAttachments, updateComposerDraft } from "../components/attachmentsModel";
import { Composer } from "../components/Composer";
import { Message } from "../components/Message";
import { ChatHeader } from "../components/shared/ClientUI";
import "../components/liveness.css";
import { useI18n } from "../i18n";
import { seekStep } from "./search";
import { itemKey, transcript, transcriptStep } from "./transcript";

type ReadingPosition = { id?: string; offset: number; top: number; follows: boolean };
export type ConversationMemory = { draft: string; draftListeners?: Set<() => void>; scroll?: ReadingPosition; automation?: CronJob; attachments?: StagedAttachment[]; attachmentError?: string; sending?: boolean };

export function Conversation({ conversation: c, canReact, transfers, attachmentsAvailable, mediaMaxBytes, memory, act, actions, status, navigation, target, reached }: {
  conversation: OpenConv; canReact: boolean; transfers: TransferView[]; attachmentsAvailable: boolean; mediaMaxBytes: number; memory: ConversationMemory; act: (task: Promise<void>) => void; actions: ReactNode; status: ReactNode; navigation: ReactNode;
  target?: { messageId: string; nonce: number }; reached?: () => void;
}) {
  const { t } = useI18n();
  const seekFrom = useRef<string | undefined>(undefined);
  const fillFrom = useRef<string | undefined>(undefined);
  const scroll = useRef<HTMLDivElement>(null);
  const opened = useRef(false);
  const previous = useRef<{ first?: string; last?: string; height: number; bottom: boolean; offset: number }>({ height: 0, bottom: true, offset: 0 });
  const [loading, setLoading] = useState(false);
  const [showLatest, setShowLatest] = useState(false);
  const [dragging, setDragging] = useState(false);
  const anchor = useRef<{ id: string; top: number } | undefined>(undefined);
  const pageTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const view = transcript(c.items, c.typing);
  useEffect(() => () => clearTimeout(pageTimer.current), []);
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
      if (event.type === "enter" || event.type === "over") {
        setDragging(true);
      } else if (event.type === "leave") {
        setDragging(false);
      } else if (event.type === "drop") {
        setDragging(false);
        if (!event.dropId) return;
        const remaining = Math.max(0, MAX_ATTACHMENTS - (memory.attachments?.length ?? 0));
        if (remaining === 0) {
          updateComposerDraft(memory, { attachmentError: formatTooMany(MAX_ATTACHMENTS, t) });
          return;
        }
        void stageDroppedAttachments(event.dropId, remaining).then(result => {
          const merged = mergeStagedAttachments(
            memory.attachments ?? [],
            result.staged,
            result.errors,
            mediaMaxBytes,
            MAX_ATTACHMENTS,
            t,
          );
          for (const id of merged.droppedIds) {
            void discardStagedAttachment(id).catch(() => {});
          }
          updateComposerDraft(memory, {
            attachments: merged.attachments,
            attachmentError: merged.error,
          });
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
  const finishPage = () => {
    clearTimeout(pageTimer.current);
    pageTimer.current = undefined;
    setLoading(false);
  };
  const loadEarlier = () => {
    if (pageTimer.current || !c.olderMore) return;
    takeAnchor();
    setLoading(true);
    pageTimer.current = setTimeout(finishPage, 10_000);
    act(command("load_older", { convId: c.convId }).catch(error => { finishPage(); throw error; }));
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
    if ((prepended || !c.olderMore) && pageTimer.current) finishPage();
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
    const step = seekStep({ items: c.items.length, found: !!row, fresh: !!c.fresh, olderMore: c.olderMore, loading, stalled: seekFrom.current === first });
    if (row && step.startsWith("scroll")) row.scrollIntoView({ block: "center" });
    if (step === "scroll-done" || step === "done") reached?.();
    else if (step === "load") { seekFrom.current = first; loadEarlier(); }
  }, [target, c.items, c.olderMore, c.fresh, loading]);
  const step = transcriptStep({ items: c.items.length, visible: view.rows.length, olderMore: c.olderMore, typing: c.typing, fresh: !!c.fresh, loading, stalled: fillFrom.current === view.pageEdge });
  useEffect(() => {
    if (step !== "load") return;
    fillFrom.current = view.pageEdge;
    loadEarlier();
  }, [step, view.pageEdge]);
  return <section className="conversation" aria-label={c.title} data-awaiting={c.awaiting ? "true" : undefined}>
    {dragging && <AttachmentDropOverlay />}
    <ChatHeader title={c.title || t("New conversation")} status={status} actions={actions} navigation={navigation} />
    {c.stalled && <div className="status-banner" role="status">
      <svg className="status-banner-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M5 22h14M5 2h14M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2" />
      </svg>
      <span>{t("The agent hasn’t responded in 5 minutes.")}</span>
    </div>}
    <div className="transcript" ref={scroll} tabIndex={0} role="region" aria-label={t("Message history")} onScroll={e => {
      const node = e.currentTarget, top = node.scrollTop;
      if (pageTimer.current) takeAnchor();
      else if (top < previous.current.offset && top < 80) loadEarlier();
      const distance = node.scrollHeight - top - node.clientHeight;
      previous.current.bottom = distance < 48;
      previous.current.offset = top;
      setShowLatest(distance >= 140);
      storeReadingPosition(node);
    }}>
      <div className="reading-column">
        {c.olderMore && <div className="history-control"><button disabled={loading} onClick={loadEarlier}>{loading ? t("Loading earlier messages…") : t("Load earlier messages")}</button></div>}
        {step === "empty" && <div className="empty-chat"><h2>{t("Start a chat")}</h2><p>{t("Write a message to your Yorozu assistant.")}</p></div>}
        <ol aria-label={t("Messages")}>{view.rows.map(item => <Message key={`${item.kind}:${item.id}`} item={item} convId={c.convId} act={act} canReact={canReact} latest={item === view.latestAgent} hasErrorRow={item.kind === "user" && view.errorTargets.has(item.id)} transfers={transfers} attachmentsAvailable={attachmentsAvailable} />)}</ol>
        {c.typing && <p className="typing-indicator" role="status">{t("Typing…")}</p>}
      </div>
    </div>
    <div className="composer-area"><div className="reading-column">
      {showLatest && <button type="button" className="latest" aria-label={t("Jump to Latest")} onClick={() => {
        if (scroll.current) {
          scroll.current.scrollTop = scroll.current.scrollHeight;
          scroll.current.focus({ preventScroll: true });
        }
      }}>↓</button>}
      <Composer convId={c.convId} memory={memory} transfers={transfers} attachmentsAvailable={attachmentsAvailable} mediaMaxBytes={mediaMaxBytes} act={act} />
    </div></div>
  </section>;
}
