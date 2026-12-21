import { useState, useSyncExternalStore, type ClipboardEvent } from "react";
import {
  command,
  discardStagedAttachment,
  pickAttachments,
  sendAttachments,
  stagePastedAttachments,
  type StageBatchResult,
  type StagedAttachment,
  type TransferView,
} from "../api";
import { useI18n } from "../i18n";
import { isMac, sendWithCtrlEnter, subscribeSendShortcut } from "../sendShortcut";
import type { ConversationMemory } from "../screens/Conversation";
import { AutomationChip } from "../screens/Crons";
import { subscribeDraft } from "../screens/automation";
import { AttachButton, StagedAttachments } from "./Attachments";
import {
  MAX_ATTACHMENTS,
  activeUploadTransfers,
  applyAttachmentBatch,
  attachmentLabels,
  bytesToBase64,
  composerAttachmentState,
  extractPastedFiles,
  formatTooLarge,
  formatTooMany,
  formatUnreadable,
  pastedImageLabel,
  pastedFileName,
  removeStagedAttachment,
  submitComposerMessage,
  updateComposerDraft,
} from "./attachmentsModel";
import { ComposerFields } from "./shared/ClientUI";
import { LocalizedShared } from "./LocalizedShared";

const EMPTY_ATTACHMENTS: StagedAttachment[] = [];

export function Composer({
  convId,
  memory,
  transfers,
  attachmentsAvailable,
  mediaMaxBytes,
  act,
}: {
  convId: string;
  memory: ConversationMemory;
  transfers: TransferView[];
  attachmentsAvailable: boolean;
  mediaMaxBytes: number;
  act: (task: Promise<void>) => void;
}) {
  const { t } = useI18n();
  const ctrlEnter = useSyncExternalStore(subscribeSendShortcut, sendWithCtrlEnter, sendWithCtrlEnter);
  const labels = attachmentLabels(t);
  const subscribe = (listener: () => void) => subscribeDraft(memory, listener);
  const text = useSyncExternalStore(subscribe, () => memory.draft);
  const automation = useSyncExternalStore(subscribe, () => memory.automation);
  const attachments = useSyncExternalStore(subscribe, () => memory.attachments ?? EMPTY_ATTACHMENTS);
  const attachmentError = useSyncExternalStore(subscribe, () => memory.attachmentError);
  const sending = useSyncExternalStore(subscribe, () => !!memory.sending);
  const [picking, setPicking] = useState(false);
  const [dismissedUploads, setDismissedUploads] = useState<Set<string>>(() => new Set());

  const state = composerAttachmentState(
    text,
    automation,
    attachments,
    mediaMaxBytes,
    attachmentsAvailable,
    labels,
  );
  const uploads = activeUploadTransfers(transfers, dismissedUploads, convId);

  const applyBatch = (result: StageBatchResult) => applyAttachmentBatch(memory, result, mediaMaxBytes, t, discardStagedAttachment);
  const remainingSlots = () => Math.max(0, MAX_ATTACHMENTS - (memory.attachments?.length ?? 0));

  const onPick = () => {
    if (picking || sending || !attachmentsAvailable) return;
    const remaining = remainingSlots();
    if (remaining === 0) {
      updateComposerDraft(memory, { attachmentError: formatTooMany(MAX_ATTACHMENTS, t) });
      return;
    }
    setPicking(true);
    void pickAttachments(remaining)
      .then(applyBatch, error => {
        updateComposerDraft(memory, { attachmentError: String(error) });
      })
      .finally(() => setPicking(false));
  };

  const pasteClipboardFiles = () => {
    if (isMac || !attachmentsAvailable || sending) return;
    void stagePastedAttachments({ kind: "clipboard", remaining: remainingSlots() }).then(result => {
      if (result.staged.length || result.errors.length) applyBatch(result);
    }, error => updateComposerDraft(memory, { attachmentError: String(error) }));
  };

  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!attachmentsAvailable || sending) return;
    if (!event.clipboardData) return pasteClipboardFiles();
    const files = extractPastedFiles(event.clipboardData);
    if (!files.length) {
      if (!event.clipboardData.getData("text/plain")) pasteClipboardFiles();
      return;
    }
    event.preventDefault();
    void (async () => {
      let remaining = remainingSlots();
      const staged: StagedAttachment[] = [];
      const errors: string[] = [];
      for (const [index, file] of files.entries()) {
        if (remaining <= 0) {
          errors.push(formatTooMany(MAX_ATTACHMENTS, t));
          break;
        }
        const name = pastedFileName(file, index, files.length);
        if (file.size > mediaMaxBytes) {
          errors.push(formatTooLarge(pastedImageLabel(name, labels.pastedImage), file.size, mediaMaxBytes, t));
          continue;
        }
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const result = await stagePastedAttachments({
            kind: "file", name, mime: file.type || "application/octet-stream", dataBase64: bytesToBase64(bytes),
          });
          staged.push(...result.staged);
          errors.push(...result.errors);
          remaining -= result.staged.length;
        } catch (error) {
          errors.push(error instanceof Error ? error.message : String(error) || formatUnreadable(name, t));
        }
      }
      applyBatch({ staged, errors });
    })();
  };

  const onRemoveStaged = (id: string) => {
    updateComposerDraft(memory, {
      attachments: removeStagedAttachment(memory.attachments ?? [], id),
      attachmentError: undefined,
    });
    void discardStagedAttachment(id).catch(() => {});
  };

  const onDismissUpload = (attachmentId: string) => {
    setDismissedUploads(prev => {
      const next = new Set(prev);
      next.add(attachmentId);
      return next;
    });
  };

  const dismissLabel = t("Dismiss");

  return <>
    {automation && <AutomationChip job={automation} remove={() => updateComposerDraft(memory, { automation: undefined })} />}
    <StagedAttachments
      staged={attachments}
      uploads={uploads}
      onRemoveStaged={onRemoveStaged}
      onDismissUpload={onDismissUpload}
      onRetryUpload={() => act(command("retry_upload"))}
    />
    {attachmentError && <div className="composer-attach-error" role="alert">
      <p>{t("Can’t attach")}: {attachmentError}</p>
      <button
        type="button"
        aria-label={dismissLabel}
        title={dismissLabel}
        onClick={() => updateComposerDraft(memory, { attachmentError: undefined })}
      >×</button>
    </div>}
    <LocalizedShared><ComposerFields
      rows={1}
      ctrlEnterOnly={isMac || ctrlEnter}
      label={t("Message")}
      sendLabel={t("Send")}
      value={text}
      leading={attachmentsAvailable ? <AttachButton disabled={picking || sending} onPick={onPick} /> : undefined}
      disabled={!state.canSend || sending}
      limit={state.limitMessage}
      onChange={e => updateComposerDraft(memory, { draft: e.target.value })}
      onPaste={onPaste}
      onMissingPaste={pasteClipboardFiles}
      onSubmit={e => {
        e.preventDefault();
        const task = submitComposerMessage(
          memory,
          mediaMaxBytes,
          attachmentsAvailable,
          message => command("send_message", { convId, text: message }),
          (message, stagedIds) => sendAttachments(convId, message, stagedIds),
        );
        if (task) act(task);
      }}
    /></LocalizedShared>
  </>;
}
