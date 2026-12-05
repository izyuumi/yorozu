import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { command, SEARCH_MAX, type SearchHit, type SearchResults, type Snapshot } from "../api";
import "../components/conversations.css";

type Conv = Snapshot["list"][number];
type Act = (task: Promise<void>) => void;
export type SearchField = { query: string; setQuery: (query: string) => void };

export function useConversationSearch(act: Act): SearchField {
  const [query, setQuery] = useState("");
  const sent = useRef("");
  useEffect(() => {
    if (query === sent.current) return;
    const timer = setTimeout(() => { sent.current = query; act(command("search_conversations", { query })); }, query.trim() ? 200 : 0);
    return () => clearTimeout(timer);
  }, [query]);
  return { query, setQuery };
}

function highlight({ snippet, highlights }: SearchHit) {
  const parts: ReactNode[] = [];
  let at = 0;
  for (const [start, end] of highlights) {
    parts.push(snippet.slice(at, start), <mark key={start}>{snippet.slice(start, end)}</mark>);
    at = end;
  }
  parts.push(snippet.slice(at));
  return parts;
}
function time(ms: number) {
  const date = new Date(ms);
  return date.toDateString() === new Date().toDateString()
    ? date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : date.toLocaleDateString([], { year: "numeric", month: "short", day: "numeric" });
}

function Menu({ conv, x, y, canPatch, close, rename, archive, remove }: {
  conv: Conv; x: number; y: number; canPatch: boolean; close: () => void; rename: () => void; archive: () => void; remove: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState({ left: x, top: y });
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const box = menu.getBoundingClientRect();
    setAt({ left: Math.max(0, Math.min(x, innerWidth - box.width)), top: Math.max(0, Math.min(y, innerHeight - box.height)) });
    menu.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
  }, [x, y]);
  const keys = (e: KeyboardEvent) => {
    const items = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
    const index = items.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape" || e.key === "Tab") { e.preventDefault(); close(); }
    else if (e.key === "ArrowDown") { e.preventDefault(); items[(index + 1) % items.length]?.focus(); }
    else if (e.key === "ArrowUp") { e.preventDefault(); items[(index - 1 + items.length) % items.length]?.focus(); }
  };
  const pick = (action: () => void) => () => { close(); action(); };
  return <div className="conv-menu-layer" onClick={close} onContextMenu={e => { e.preventDefault(); close(); }}>
    <div ref={ref} role="menu" aria-label={conv.title} className="conv-menu" style={at} onClick={e => e.stopPropagation()} onKeyDown={keys}>
      <button role="menuitem" disabled={!canPatch} onClick={pick(rename)}>Rename…</button>
      <button role="menuitem" disabled={!canPatch} onClick={pick(archive)}>{conv.archived ? "Unarchive" : "Archive"}</button>
      {conv.archived && <>
        <hr />
        <button role="menuitem" className="destructive" disabled={!canPatch} onClick={pick(remove)}>Delete…</button>
      </>}
    </div>
  </div>;
}

export function List({ conversations, activeId, act, canPatch = false, search, field, reveal, leave }: {
  conversations: Snapshot["list"]; activeId?: string; act: Act; canPatch?: boolean; search?: SearchResults; field?: SearchField;
  reveal?: (convId: string, messageId: string) => void; leave?: (convId: string) => void;
}) {
  const leaving = (convId: string) => { if (convId === activeId) leave?.(convId); };
  const id = useId();
  const [showArchived, setShowArchived] = useState(false);
  const [menu, setMenu] = useState<{ conv: Conv; x: number; y: number; from: HTMLElement | null } | null>(null);
  const [renaming, setRenaming] = useState<Conv | null>(null);
  const [deleting, setDeleting] = useState<Conv | null>(null);
  const [title, setTitle] = useState("");
  const renameDialog = useRef<HTMLDialogElement>(null);
  const deleteDialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { if (renaming) renameDialog.current?.showModal(); }, [renaming]);
  useEffect(() => { if (deleting) deleteDialog.current?.showModal(); }, [deleting]);
  const recent = conversations.filter(c => !c.archived), archived = conversations.filter(c => c.archived);
  const found = field?.query.trim() ? search : undefined;
  const open = (convId: string) => act(command("open_conversation", { convId }));
  const closeMenu = () => { menu?.from?.focus(); setMenu(null); };
  const row = (c: Conv) => <li key={c.convId} onContextMenu={e => { e.preventDefault(); setMenu({ conv: c, x: e.clientX, y: e.clientY, from: e.target instanceof HTMLElement ? e.target : null }); }}>
    <button aria-current={activeId === c.convId ? "true" : undefined} title={c.title} onClick={() => open(c.convId)}>{c.title || "Untitled chat"}</button>
    <button className="row-more" aria-label={`More actions for ${c.title || "Untitled chat"}`} aria-haspopup="menu" aria-expanded={menu?.conv.convId === c.convId} title="More"
      onClick={e => { const box = e.currentTarget.getBoundingClientRect(); setMenu({ conv: c, x: box.left, y: box.bottom, from: e.currentTarget }); }}>⋯</button>
  </li>;
  const submitRename = (e: FormEvent) => {
    e.preventDefault();
    if (renaming) act(command("patch_conversation", { convId: renaming.convId, title }));
    renameDialog.current?.close();
  };
  const submitDelete = (e: FormEvent) => {
    e.preventDefault();
    if (deleting) { leaving(deleting.convId); act(command("patch_conversation", { convId: deleting.convId, deleted: true })); }
    deleteDialog.current?.close();
  };
  return <nav className="conversations" aria-label="Conversations">
    <div className="client-brand"><span aria-hidden="true" />Yorozu</div>
    {field && <input type="search" className="conv-search" placeholder="Search Conversations" aria-label="Search Conversations" value={field.query}
      maxLength={SEARCH_MAX} onChange={e => field.setQuery(e.target.value)} onKeyDown={e => { if (e.key === "Escape" && field.query) { e.preventDefault(); field.setQuery(""); } }} />}
    {found ? <div className="search-results" role="region" aria-label="Search results">
      {found.groups.length === 0 ? <div className="search-empty"><h2>No Results for “{found.query.trim()}”</h2><p>Check the spelling or try a new search.</p></div>
        : found.groups.map(group => <section key={group.convId} aria-label={group.title}>
          <h2><span>{group.title}</span>{group.archived && <small>Archived</small>}</h2>
          <ul>{group.hits.map(hit => <li key={hit.messageId ?? hit.convId}>
            <button className="search-hit" aria-current={activeId === hit.convId && !hit.messageId ? "true" : undefined}
              onClick={() => { if (hit.messageId && reveal) reveal(hit.convId, hit.messageId); open(hit.convId); }}>
              <span>{highlight(hit)}</span><time>{time(hit.ts)}</time>
            </button>
          </li>)}</ul>
        </section>)}
    </div> : <>
      <button className="new-chat" onClick={() => act(command("new_conversation"))}><span aria-hidden="true">＋</span> New chat</button>
      <h2>Recent chats</h2>
      {recent.length === 0 && archived.length === 0 && <p>No chats yet.</p>}
      <ul>{recent.map(row)}</ul>
      {archived.length > 0 && <section className="archived" aria-label="Archived">
        <button className="archived-toggle" aria-expanded={showArchived} onClick={() => setShowArchived(shown => !shown)}>
          <span>Archived</span><span className="badge">{archived.length}</span>
        </button>
        {showArchived && <ul>{archived.map(row)}</ul>}
      </section>}
    </>}
    {menu && <Menu conv={menu.conv} x={menu.x} y={menu.y} canPatch={canPatch} close={closeMenu}
      rename={() => { setTitle(menu.conv.named ? menu.conv.title : ""); setRenaming(menu.conv); }}
      archive={() => { if (!menu.conv.archived) leaving(menu.conv.convId); act(command("patch_conversation", { convId: menu.conv.convId, archived: !menu.conv.archived })); }}
      remove={() => setDeleting(menu.conv)} />}
    <dialog ref={renameDialog} className="settings-dialog conv-dialog" aria-labelledby={`${id}-rename`} onClose={() => setRenaming(null)}>
      <form onSubmit={submitRename}>
        <h2 id={`${id}-rename`}>Rename Conversation</h2>
        <p>Leave it empty to use the automatic title.</p>
        <input aria-label="Title" placeholder="Title" value={title} onChange={e => setTitle(e.target.value)} autoFocus />
        <div className="dialog-actions">
          <button type="button" onClick={() => renameDialog.current?.close()}>Cancel</button>
          <button type="submit" className="primary-button" disabled={!canPatch}>Rename</button>
        </div>
      </form>
    </dialog>
    <dialog ref={deleteDialog} className="settings-dialog conv-dialog" aria-labelledby={`${id}-delete`} onClose={() => setDeleting(null)}>
      <form onSubmit={submitDelete}>
        <h2 id={`${id}-delete`}>Delete this conversation?</h2>
        <p>It is deleted on the host and on every device, with its history.</p>
        <div className="dialog-actions">
          <button type="button" autoFocus onClick={() => deleteDialog.current?.close()}>Cancel</button>
          <button type="submit" className="destructive" disabled={!canPatch}>Delete</button>
        </div>
      </form>
    </dialog>
  </nav>;
}
