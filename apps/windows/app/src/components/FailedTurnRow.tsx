import { useEffect, useRef, useState } from "react";
import { command, type Item } from "../api";
import { useI18n } from "../i18n";

function WarningIcon() {
  return <svg className="failed-icon" aria-hidden="true" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
    <path d="M12 9v4m0 4h.01" />
  </svg>;
}

function ResendIcon() {
  return <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M21 12a9 9 0 1 1-2.64-6.36" />
    <path d="M21 3v6h-6" />
  </svg>;
}

export function FailedTurnRow({ item, convId, act }: { item: Item; convId: string; act: (task: Promise<void>) => void }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const failure = item.failure;
  if (failure?.resent) {
    return <li className="failed-row resent" data-message-anchor={item.id}>
      <ResendIcon /><span>{t("Resent")}</span>
    </li>;
  }
  const copyCommand = (text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 2000);
    }).catch(() => {});
  };
  return <li className="failed-row" data-message-anchor={item.id} data-reason={failure?.reason}>
    <div className="failed-label" role="status">
      <WarningIcon />
      <span className="failed-text">{item.text}</span>
    </div>
    {failure?.command && <div className="failed-command">
      <code>{failure.command}</code>
      <button type="button" className="failed-action" onClick={() => copyCommand(failure.command!)}>
        {copied ? t("Copied") : t("Copy")}
      </button>
    </div>}
    {failure?.rawMessage && <details className="failed-details">
      <summary>{t("Details")}</summary>
      <pre>{failure.rawMessage}</pre>
    </details>}
    {failure?.offersResend && <button type="button" className="failed-action failed-resend"
      disabled={!failure.canResend}
      onClick={() => act(command("resend_message", { convId, originalMessageId: failure.originalMessageId, itemId: item.id }))}>
      <ResendIcon /><span>{t("Resend")}</span>
    </button>}
  </li>;
}
