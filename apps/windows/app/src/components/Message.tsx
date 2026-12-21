import { useEffect, useReducer, useRef } from "react";
import { command, type TransferView } from "../api";
import type { VisibleItem } from "../screens/transcript";
import { useI18n } from "../i18n";
import { FailedTurnRow } from "./FailedTurnRow";
import { MessageAttachments } from "./Attachments";
import { closedPicker, picker } from "./reactionPicker";
import { ReactionChips, ReactionMenu } from "./Reactions";
import { TextMessage } from "./shared/ClientUI";
import { SharedLabelsProvider } from "./shared/labels";
import { sharedLabels } from "./LocalizedShared";
import { Card } from "./Card";

const EMPTY_TRANSFERS: TransferView[] = [];

export function Message({
  senderBadge,
  item,
  convId,
  act,
  canReact = false,
  latest = false,
  hasErrorRow,
  transfers = EMPTY_TRANSFERS,
  attachmentsAvailable = true,
}: {
  senderBadge?: string;
  item: VisibleItem;
  convId: string;
  act: (task: Promise<void>) => void;
  canReact?: boolean;
  latest?: boolean;
  hasErrorRow?: boolean;
  transfers?: TransferView[];
  attachmentsAvailable?: boolean;
}) {
  const { t } = useI18n();
  const [state, dispatch] = useReducer(picker, closedPicker);
  const reacting = state.open;
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => { dispatch({ type: "available", canReact }); }, [canReact]);
  useEffect(() => { if (state.refocus) trigger.current?.focus(); }, [state]);
  if (item.kind === "reset") return <li className="session-divider">{t("New session")}</li>;
  if (item.kind === "error") return <FailedTurnRow item={item} convId={convId} act={act} />;
  const mark = item.mark;
  const react = canReact ? (emoji: string) => act(command("react", { convId, messageId: item.id, emoji })) : undefined;
  const menu = react && reacting && <ReactionMenu current={item.reactions?.user} onReact={react} onClose={refocus => dispatch({ type: "close", refocus })} />;
  const attachmentsEl = item.attachments?.length
    ? <MessageAttachments attachments={item.attachments} transfers={transfers} attachmentsAvailable={attachmentsAvailable} act={act} />
    : null;
  const reactLabel = t("React");
  const readLabel = t("Read");
  const markLabel = mark && mark.state !== "failed"
    ? mark.state === "queued"
      ? t("Queued")
      : mark.state === "sent"
        ? t("Sent")
        : mark.state === "delivered"
          ? t("Delivered")
          : readLabel
    : undefined;
  return <SharedLabelsProvider value={sharedLabels(t)}><TextMessage kind={item.kind} text={item.text} itemId={item.id} before={item.kind === "user" ? attachmentsEl : undefined}>
    {item.presentation && <Card card={item.presentation} />}
    {item.kind === "agent" && attachmentsEl}
    <ReactionChips reactions={item.reactions} onReact={react} pending={item.reactionPending} />
    {react && (item.text || attachmentsEl) && <div className={`message-actions${(item.kind === "agent" && latest) || reacting ? " shown" : ""}`}>
      <button ref={trigger} type="button" className="icon-button" title={reactLabel} aria-label={reactLabel} aria-haspopup="menu" aria-expanded={reacting} onMouseDown={e => e.preventDefault()} onClick={() => dispatch({ type: "toggle" })}>☺︎</button>
      {menu}
    </div>}
    {senderBadge && <small className="sender-device">{senderBadge}</small>}
    {mark && <div className="mark">{mark.state === "failed" ? <>
      <span>{t("Not delivered")}: {mark.reason}</span>{" "}<button onClick={() => act(command("retry_message", { convId, messageId: item.id }))}>{t("Retry")}</button>
    </> : <span aria-label={markLabel}>{mark.state === "sent" ? "✓" : mark.state === "delivered" ? "✓✓" : mark.state === "read" ? readLabel : ""}</span>}</div>}
    {item.notice && <p className="message-notice">{item.notice}</p>}
    {item.runFailed && !hasErrorRow && <p role="status">{t("Run failed")}</p>}
  </TextMessage></SharedLabelsProvider>;
}
