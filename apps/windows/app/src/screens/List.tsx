import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { command, type SearchResults, type Snapshot } from "../api";
import { strings } from "../strings";
import { CronIcon } from "./Crons";
import { SEARCH_DELAY, SEARCH_MAX, highlightParts, hitTime, searchTerms } from "./search";
import "../components/conversations.css";

type Conv = Snapshot["list"][number];
type Act = (task: Promise<void>) => void;
export type SearchField = { query: string; setQuery: (query: string) => void };

export function useConversationSearch(act: Act): SearchField {
  const [query, setQuery] = useState("");
  const sent = useRef("");
  useEffect(() => {
    if (query === sent.current) return;
    const timer = setTimeout(() => { sent.current = query; act(command("search_conversations", { query })); }, searchTerms(query).length ? SEARCH_DELAY : 0);
    return () => clearTimeout(timer);
  }, [query]);
  return { query, setQuery };
}

function RenameMenu({ conv, x, y, enabled, close, rename }: { conv: Conv; x: number; y: number; enabled: boolean; close: () => void; rename: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState({ left: x, top: y });
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const box = menu.getBoundingClientRect();
    setAt({ left: Math.max(0, Math.min(x, innerWidth - box.width)), top: Math.max(0, Math.min(y, innerHeight - box.height)) });
    (menu.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? menu).focus();
  }, [x, y]);
  const keys = (e: KeyboardEvent) => {
    if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); close(); }
  };
  return <div className="conv-menu-layer" onClick={close} onContextMenu={e => { e.preventDefault(); close(); }}>
    <div ref={ref} role="menu" tabIndex={-1} aria-label={conv.title} className="conv-menu" style={at} onClick={e => e.stopPropagation()} onKeyDown={keys}>
      <button role="menuitem" disabled={!enabled} onClick={() => { close(); rename(); }}>Rename…</button>
    </div>
  </div>;
}

function Results({ found, activeId, open }: { found: SearchResults | undefined; activeId?: string; open: (convId: string, messageId: string | null) => void }) {
  if (!found) return <p role="status">Searching…</p>;
  if (found.groups.length === 0) return <div className="search-empty" role="status"><h2>No Results for “{found.query}”</h2><p>Check the spelling or try a new search.</p></div>;
  return <div className="search-results" role="region" aria-label="Search results">
    {found.groups.map(group => <section key={group.convId} aria-label={group.title}>
      <h2><span>{group.title}</span>{group.archived && <small>Archived</small>}</h2>
      <ul>{group.hits.map(hit => <li key={hit.messageId ?? hit.convId}>
        <button className="search-hit" aria-current={activeId === hit.convId && !hit.messageId ? "true" : undefined} onClick={() => open(hit.convId, hit.messageId)}>
          <span>{highlightParts(hit.snippet, hit.highlights).map((part, i) => part.mark ? <mark key={i}>{part.text}</mark> : part.text)}</span>
          <time>{hitTime(hit.ts)}</time>
        </button>
      </li>)}</ul>
    </section>)}
  </div>;
}

export function List({ conversations, activeId, act, automations, canPatch = false, search, field, reveal }: {
  conversations: Snapshot["list"]; activeId?: string; act: Act;
  automations?: { current: boolean; show: () => void };
  canPatch?: boolean; search?: SearchResults; field?: SearchField; reveal?: (convId: string, messageId: string) => void;
}) {
  const id = useId();
  const [menu, setMenu] = useState<{ conv: Conv; x: number; y: number; from: HTMLElement | null } | null>(null);
  const [renaming, setRenaming] = useState<Conv | null>(null);
  const [title, setTitle] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (renaming) dialog.current?.showModal(); }, [renaming]);
  const open = (convId: string) => act(command("open_conversation", { convId }));
  const searching = !!field && searchTerms(field.query).length > 0;
  const renamable = (conv: Conv) => canPatch && !!conversations.find(c => c.convId === conv.convId)?.renamable;
  const closeMenu = () => { menu?.from?.focus(); setMenu(null); };
  const showMenu = (c: Conv) => (e: MouseEvent<HTMLElement>) => {
    e.preventDefault();
    const box = e.currentTarget.getBoundingClientRect();
    const keyboard = e.clientX === 0 && e.clientY === 0;
    setMenu({ conv: c, x: keyboard ? box.left : e.clientX, y: keyboard ? box.bottom : e.clientY, from: e.currentTarget });
  };
  return <nav className="conversations" aria-label="Conversations">
    <div className="client-brand"><span aria-hidden="true" />Yorozu</div>
    {field && <input type="search" className="conv-search" placeholder="Search Conversations" aria-label="Search Conversations" value={field.query}
      maxLength={SEARCH_MAX} onChange={e => field.setQuery(e.target.value)}
      onKeyDown={e => { if (e.key === "Escape" && field.query) { e.preventDefault(); field.setQuery(""); } }} />}
    {searching ? <Results found={search} activeId={activeId} open={(convId, messageId) => { if (messageId) reveal?.(convId, messageId); open(convId); }} /> : <>
      <button className="new-chat" onClick={() => act(command("new_conversation"))}><span aria-hidden="true">＋</span> New chat</button>
      {automations && <button className="automations" aria-current={automations.current ? "page" : undefined}
        onClick={automations.show}><CronIcon name="clock" />Automations</button>}
      <h2>{automations ? "Chats" : "Recent chats"}</h2>
      {conversations.length === 0 && <p>No chats yet.</p>}
      <ul>{conversations.map(c => <li key={c.convId}><button className="conv-item" aria-current={activeId === c.convId ? "true" : undefined} aria-haspopup="menu"
        title={c.title} onClick={() => open(c.convId)} onContextMenu={showMenu(c)}>
        <span className="conv-title">{c.title || "Untitled chat"}</span>
        {c.needsAttention && <span className="attention-dot" role="img" aria-label={strings.needsAttention} title={strings.needsAttention} />}
      </button></li>)}</ul>
    </>}
    {menu && <RenameMenu conv={menu.conv} x={menu.x} y={menu.y} enabled={renamable(menu.conv)} close={closeMenu}
      rename={() => { setTitle(menu.conv.name ?? ""); setRenaming(menu.conv); }} />}
    <dialog ref={dialog} className="settings-dialog conv-dialog" aria-labelledby={`${id}-rename`} aria-describedby={`${id}-rename-note`} onClose={() => setRenaming(null)}>
      <form onSubmit={e => {
        e.preventDefault();
        if (renaming && renamable(renaming)) act(command("rename_conversation", { convId: renaming.convId, title }));
        dialog.current?.close();
      }}>
        <h2 id={`${id}-rename`}>Rename Conversation</h2>
        <p id={`${id}-rename-note`}>Leave it empty to use the automatic title.</p>
        <input aria-label="Title" placeholder="Title" value={title} onChange={e => setTitle(e.target.value)} autoFocus />
        <div className="dialog-actions">
          <button type="button" onClick={() => dialog.current?.close()}>Cancel</button>
          <button type="submit" className="primary-button" disabled={!renaming || !renamable(renaming)}>Rename</button>
        </div>
      </form>
    </dialog>
  </nav>;
}
