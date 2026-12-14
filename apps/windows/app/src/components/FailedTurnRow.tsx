import { useEffect, useState } from "react";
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

function CopyCommand({ text }: { text: string }) {
  const { t } = useI18n();
  const [state, setState] = useState<"idle" | "pending" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state !== "copied") return;
    const timer = setTimeout(() => setState("idle"), 2000);
    return () => clearTimeout(timer);
  }, [state]);
  const copy = async () => {
    setState("pending");
    try {
      await navigator.clipboard.writeText(text);
      setState("copied");
    } catch {
      setState("failed");
    }
  };
  return <>
    <div className="failed-command">
      <code>{text}</code>
      <button type="button" className="failed-action" disabled={state === "pending"} onClick={copy}>
        {state === "copied" ? t("Copied") : t("Copy")}
      </button>
    </div>
    {state === "failed" && <span role="alert">{t("Couldn’t copy. Select the command and copy it yourself.")}</span>}
  </>;
}

export function FailedTurnRow({ item, convId, act }: { item: Item; convId: string; act: (task: Promise<void>) => void }) {
  const { t } = useI18n();
  const failure = item.failure;
  if (failure?.resent) {
    return <li className="failed-row resent" data-message-anchor={item.id}>
      <ResendIcon /><span>{t("Resent")}</span>
    </li>;
  }
  return <li className="failed-row" data-message-anchor={item.id} data-reason={failure?.reason}>
    <div className="failed-label" role="status">
      <WarningIcon />
      <span className="failed-text">{item.text}</span>
    </div>
    {failure?.command && <CopyCommand key={failure.command} text={failure.command} />}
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
