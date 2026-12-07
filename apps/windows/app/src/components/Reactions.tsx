import { useEffect, useRef, useState } from "react";
import type { Reactions } from "../api";
import { useI18n } from "../i18n";
import { holdFocus, menuItemTabIndex, menuKey } from "./reactionPicker";

const quick = ["👍", "❤️", "😂", "😮", "😢", "🙏"];
const more = [
  "😀", "😃", "😄", "😁", "😆", "😅", "🤣", "🙂", "😉", "😊", "😇", "🥰", "😍", "🤩", "😘", "😋",
  "😜", "🤪", "🤔", "🤨", "😐", "😑", "😶", "🙄", "😏", "😬", "😌", "😴", "😷", "🤒", "🤯", "🥳",
  "😎", "🤓", "😕", "😟", "🙁", "😯", "😲", "😳", "🥺", "😭", "😱", "😖", "😤", "😡", "🤬", "💀",
  "👏", "🙌", "👋", "👌", "✌️", "🤞", "🤝", "💪", "👀", "🧠", "🫡", "🤗", "🤷", "🙈", "💯", "✅",
  "❌", "⚠️", "❓", "❗", "🔥", "✨", "⭐", "🎉", "🎊", "🎁", "🏆", "💡", "📌", "📎", "📝", "📅",
  "⏰", "🚀", "💰", "☕", "🍺", "🍕", "🍰", "🌸", "🌈", "☀️", "🌙", "⚡", "💔", "💙", "💚", "💛",
];
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function firstEmoji(text: string) {
  for (const { segment } of graphemes.segment(text)) {
    const scalars = [...segment];
    if (segment.length <= 32 && (/\p{Emoji_Presentation}/u.test(scalars[0]) || (/\p{Emoji}/u.test(scalars[0]) && scalars.length > 1))) return segment;
  }
  return undefined;
}

export function ReactionChips({ reactions, onReact, pending = false }: { reactions?: Reactions; onReact?: (emoji: string) => void; pending?: boolean }) {
  const { t } = useI18n();
  const { agent, user } = reactions ?? {};
  if (!agent && !user && !pending) return null;
  return <div className="reaction-chips" aria-busy={pending}>
    {agent && <span className="reaction-chip" role="img" aria-label={t("Agent reacted %@", agent)}>{agent}</span>}
    {user && <button type="button" className="reaction-chip mine" disabled={!onReact} title={t("Remove Reaction")} aria-label={t("You reacted %@", user)} onClick={() => onReact?.(user)}>{user}</button>}
    {pending && <span className="reaction-chip pending" role="status" aria-label={t("Sending reaction")}>…</span>}
  </div>;
}

export function ReactionMenu({ current, onReact, onClose }: { current?: string; onReact: (emoji: string) => void; onClose: (refocus: boolean) => void }) {
  const { t } = useI18n();
  const [choosing, setChoosing] = useState(false);
  const choosingRef = useRef(false);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => { menu.current?.querySelector("button")?.focus(); }, []);
  const dismiss = () => onClose(true);
  const pick = (emoji: string) => { onReact(emoji); dismiss(); };
  if (choosing) return <EmojiDialog onPick={pick} onCancel={dismiss} />;
  const choices = current && !quick.includes(current) ? [current, ...quick] : quick;
  return <div role="menu" aria-label={t("React")} className="reaction-menu" ref={menu}
    onKeyDown={e => {
      const items = Array.from(e.currentTarget.querySelectorAll("button"));
      const action = menuKey(e.key, items.indexOf(document.activeElement as HTMLButtonElement), items.length);
      if (action?.type === "dismiss") { e.stopPropagation(); dismiss(); }
      if (action?.type === "focus") { e.preventDefault(); items[action.index]?.focus(); }
    }}
    onMouseDown={holdFocus}
    onBlur={e => { if (!choosingRef.current && !e.currentTarget.contains(e.relatedTarget)) onClose(false); }}>
    {choices.map(emoji => <button key={emoji} type="button" role="menuitemradio" tabIndex={menuItemTabIndex} aria-checked={emoji === current} className={emoji === current ? "current" : undefined} onClick={() => pick(emoji)}>{emoji}</button>)}
    <button type="button" role="menuitem" tabIndex={menuItemTabIndex} className="more" onClick={() => { choosingRef.current = true; setChoosing(true); }}>{t("More…")}</button>
  </div>;
}

function EmojiDialog({ onPick, onCancel }: { onPick: (emoji: string) => void; onCancel: () => void }) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => { dialog.current?.showModal(); field.current?.focus(); }, []);
  const emojiLabel = t("Emoji");
  return <dialog ref={dialog} className="settings-dialog emoji-dialog" aria-labelledby="emoji-dialog-title" onCancel={e => { e.preventDefault(); onCancel(); }}>
    <header><h2 id="emoji-dialog-title">{t("Choose an Emoji")}</h2><button type="button" onClick={onCancel}>{t("Cancel")}</button></header>
    <input ref={field} aria-label={emojiLabel} placeholder={emojiLabel} onChange={e => { const emoji = firstEmoji(e.currentTarget.value); if (emoji) onPick(emoji); }} />
    <div className="emoji-grid" role="group" aria-label={emojiLabel}>
      {more.map(emoji => <button key={emoji} type="button" aria-label={emoji} onClick={() => onPick(emoji)}>{emoji}</button>)}
    </div>
  </dialog>;
}
