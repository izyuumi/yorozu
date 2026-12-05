import { useState } from "react";
import { command, type Item } from "../api";
import { strings } from "../strings";
import { ReactionChips, ReactionMenu } from "./Reactions";
import { TextMessage } from "./shared/ClientUI";
export function Message({ item, convId, act, canReact = false, latest = false }: { item: Item; convId: string; act: (task: Promise<void>) => void; canReact?: boolean; latest?: boolean }) {
  const [reacting, setReacting] = useState(false);
  if (item.kind === "reset") return <li className="session-divider">{strings.newSession}</li>;
  if (item.kind === "tools") return <li className="tools"><ul>{item.tools.map(tool => <li key={tool.callId}>{tool.name}: {tool.status}</li>)}</ul></li>;
  const mark = item.mark;
  const react = canReact ? (emoji: string) => act(command("react", { convId, messageId: item.id, emoji })) : undefined;
  const menu = react && reacting && <ReactionMenu current={item.reactions?.user} onReact={react} onClose={() => setReacting(false)} />;
  return <TextMessage kind={item.kind} text={item.text} itemId={item.id} onContextMenu={react && item.kind === "user" ? e => { e.preventDefault(); setReacting(true); } : undefined}>
    <ReactionChips reactions={item.reactions} onReact={react} />
    {item.kind === "user" && menu}
    {item.kind === "agent" && react && item.text && <div className={`message-actions${latest || reacting ? " shown" : ""}`}>
      <button type="button" className="icon-button" title="React" aria-label="React" aria-haspopup="menu" aria-expanded={reacting} onMouseDown={e => e.preventDefault()} onClick={() => setReacting(!reacting)}>☺︎</button>
      {menu}
    </div>}
    {mark && <div className="mark">{mark.state === "failed" ? <>
      <span>Not delivered: {mark.reason}</span>{" "}<button onClick={() => act(command("retry_message", { convId, messageId: item.id }))}>{strings.retry}</button>
    </> : <span aria-label={mark.state}>{mark.state === "sent" ? "✓" : mark.state === "delivered" ? "✓✓" : mark.state === "read" ? strings.read : ""}</span>}</div>}
    {item.runFailed && <p role="status">{strings.runFailed}</p>}
  </TextMessage>;
}
