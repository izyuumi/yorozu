import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { command, type CronJob, type OpenConv } from "../api";
import { Composer } from "../components/Composer";
import { Message } from "../components/Message";
import { ChatHeader } from "../components/shared/ClientUI";
import "../components/liveness.css";
import { strings } from "../strings";
import { seekStep } from "./search";

type ReadingPosition = { id?: string; offset: number; top: number; follows: boolean };
export type ConversationMemory = { draft: string; draftListeners?: Set<() => void>; scroll?: ReadingPosition; automation?: CronJob; sending?: boolean };

export function Conversation({ conversation: c, canReact, memory, act, actions, status, navigation, target, reached }: {
  conversation: OpenConv; canReact: boolean; memory: ConversationMemory; act: (task: Promise<void>) => void; actions: ReactNode; status: ReactNode; navigation: ReactNode;
  target?: { messageId: string; nonce: number }; reached?: () => void;
}) {
  const seekFrom = useRef<string | undefined>(undefined);
  const scroll = useRef<HTMLDivElement>(null);
  const opened = useRef(false);
  const previous = useRef<{ first?: string; last?: string; height: number; bottom: boolean; offset: number }>({ height: 0, bottom: true, offset: 0 });
  const [loading, setLoading] = useState(false);
  const [showLatest, setShowLatest] = useState(false);
  const anchor = useRef<{ id: string; top: number } | undefined>(undefined);
  const pageTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(pageTimer.current), []);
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
    if (!c.items.length) return;
    const edge = node.getBoundingClientRect().top;
    const row = Array.from(node.querySelectorAll<HTMLElement>("[data-message-anchor]")).find(el => el.getBoundingClientRect().bottom > edge);
    memory.scroll = { id: row?.dataset.messageAnchor, offset: row ? row.getBoundingClientRect().top - edge : 0,
      top: node.scrollTop, follows: node.scrollHeight - node.scrollTop - node.clientHeight < 48 };
  };
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node) return;
    const first = c.items[0]?.id, last = c.items.at(-1)?.id;
    const old = previous.current;
    if (!opened.current && first) {
      opened.current = true;
      const saved = memory.scroll;
      const same = saved?.id && Array.from(node.querySelectorAll<HTMLElement>("[data-message-anchor]")).find(row => row.dataset.messageAnchor === saved.id);
      if (saved && !saved.follows) node.scrollTop = same ? same.getBoundingClientRect().top - node.getBoundingClientRect().top + node.scrollTop - saved.offset : saved.top;
      else node.scrollTop = node.scrollHeight;
    } else if (old.first && first !== old.first && c.items.some(item => item.id === old.first)) {
      const mark = anchor.current;
      const element = mark && Array.from(node.querySelectorAll<HTMLElement>("[data-message-anchor]")).find(row => row.dataset.messageAnchor === mark.id);
      node.scrollTop += element && mark ? element.getBoundingClientRect().top - mark.top : node.scrollHeight - old.height;
      anchor.current = undefined;
      if (pageTimer.current) finishPage();
    } else if (old.bottom && (last !== old.last || c.typing)) node.scrollTop = node.scrollHeight;
    if (!c.olderMore && pageTimer.current) finishPage();
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
    previous.current = { first, last, height: node.scrollHeight, bottom: distance < 48, offset: node.scrollTop };
    setShowLatest(distance >= 140);
    storeReadingPosition(node);
  }, [c.items, c.olderMore, c.typing]);
  const errorTargets = new Set(c.items.filter(i => i.kind === "error" && i.failure).map(i => i.failure!.originalMessageId));
  const lastAgent = c.typing ? undefined : [...c.items].reverse().find(item => item.kind === "agent");
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!target || !node) return;
    const row = Array.from(node.querySelectorAll<HTMLElement>("[data-message-anchor]")).find(el => el.dataset.messageAnchor === target.messageId);
    const first = `${target.nonce}:${c.items[0]?.id}`;
    const step = seekStep({ items: c.items.length, found: !!row, fresh: !!c.fresh, olderMore: c.olderMore, loading, stalled: seekFrom.current === first });
    if (row && step.startsWith("scroll")) row.scrollIntoView({ block: "center" });
    if (step === "scroll-done" || step === "done") reached?.();
    else if (step === "load") { seekFrom.current = first; loadEarlier(); }
  }, [target, c.items, c.olderMore, c.fresh, loading]);
  return <section className="conversation" aria-label={c.title} data-awaiting={c.awaiting ? "true" : undefined}>
    <ChatHeader title={c.title || "New chat"} status={status} actions={actions} navigation={navigation} />
    {c.stalled && <div className="status-banner" role="status">
      <svg className="status-banner-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M5 22h14M5 2h14M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2" />
      </svg>
      <span>{strings.stalled}</span>
    </div>}
    <div className="transcript" ref={scroll} tabIndex={0} role="region" aria-label="Message history" onScroll={e => {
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
        {c.olderMore && <div className="history-control"><button disabled={loading} onClick={loadEarlier}>{loading ? "Loading earlier messages…" : "Load earlier messages"}</button></div>}
        {c.items.length === 0 && <div className="empty-chat"><h2>Start a chat</h2><p>Write a message to your Yorozu assistant.</p></div>}
        <ol aria-label="Messages">{c.items.map(item => <Message key={`${item.kind}:${item.id}`} item={item} convId={c.convId} act={act} canReact={canReact} latest={item === lastAgent} hasErrorRow={item.kind === "user" && errorTargets.has(item.id)} />)}</ol>
        {c.typing && <p className="typing-indicator" role="status">{strings.typing}</p>}
      </div>
    </div>
    <div className="composer-area"><div className="reading-column">
      {showLatest && <button type="button" className="latest" aria-label="Jump to latest message" onClick={() => {
        if (scroll.current) {
          scroll.current.scrollTop = scroll.current.scrollHeight;
          scroll.current.focus({ preventScroll: true });
        }
      }}>↓</button>}
      <Composer convId={c.convId} memory={memory} act={act} />
    </div></div>
  </section>;
}
