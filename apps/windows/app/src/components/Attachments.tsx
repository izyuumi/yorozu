import { useEffect, useState } from "react";
import {
  fetchAttachment,
  openAttachment,
  readAttachmentPreview,
  revealAttachment,
  saveAttachmentAs,
  startAttachmentDrag,
  type Attachment,
  type StagedAttachment,
  type TransferView,
} from "../api";
import { useI18n } from "../i18n";
import { revealLabel } from "../screens/downloadsModel";
import { nativeDrag } from "./nativeDrag";
import {
  attachmentDisplayState,
  attachmentLabels,
  formatBytes,
  formatPercent,
  isImageMime,
  pastedImageLabel,
  uploadChipStatus,
} from "./attachmentsModel";
import "./attachments.css";

type IconKind = "plus" | "file" | "photo" | "download" | "warning" | "upload";

export function AttachmentIcon({ name }: { name: IconKind }) {
  return <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
    {name === "plus" && <path d="M12 5v14M5 12h14" />}
    {name === "file" && <><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" /><path d="M14 3v5h5" /></>}
    {name === "photo" && <><rect x="3" y="5" width="18" height="14" rx="2" /><circle cx="8.5" cy="10" r="1.5" /><path d="m21 15-4.5-4.5L7 20" /></>}
    {name === "download" && <><circle cx="12" cy="12" r="9" /><path d="M12 8v8m-3.5-3.5L12 16l3.5-3.5" /></>}
    {name === "upload" && <><circle cx="12" cy="12" r="9" /><path d="M12 16V8m-3.5 3.5L12 8l3.5 3.5" /></>}
    {name === "warning" && <><path d="M12 3.5 2.5 20h19L12 3.5Z" /><path d="M12 10v4.5M12 17.2v.1" /></>}
  </svg>;
}

export function AttachButton({ disabled, onPick }: { disabled?: boolean; onPick: () => void }) {
  const { t } = useI18n();
  const label = t("Attach");
  return <button
    type="button"
    className="attach-button"
    disabled={disabled}
    aria-label={label}
    title={label}
    onClick={onPick}
  >
    <AttachmentIcon name="plus" />
  </button>;
}

export function StagedAttachments({
  staged,
  uploads,
  onRemoveStaged,
  onDismissUpload,
  onRetryUpload,
}: {
  staged: StagedAttachment[];
  uploads: TransferView[];
  onRemoveStaged: (id: string) => void;
  onRetryUpload: () => void;
  onDismissUpload: (attachmentId: string) => void;
}) {
  const { t } = useI18n();
  if (staged.length === 0 && uploads.length === 0) return null;
  const labels = attachmentLabels(t);
  return <div className="staged-strip" aria-label={t("Attach")}>
    {staged.map(file => {
      const name = pastedImageLabel(file.name, labels.pastedImage);
      const removeLabel = t("Remove %@", name);
      return file.isImage && file.previewUrl ? (
        <div key={file.id} className="staged-thumb" aria-label={name}>
          <img src={file.previewUrl} alt={name} />
          <span className="staged-thumb-size">{formatBytes(file.size)}</span>
          <button
            type="button"
            className="staged-chip-remove"
            aria-label={removeLabel}
            title={removeLabel}
            onClick={() => onRemoveStaged(file.id)}
          >×</button>
        </div>
      ) : (
        <div key={file.id} className="staged-chip">
          <AttachmentIcon name={file.isImage ? "photo" : "file"} />
          <span className="staged-chip-copy">
            <span className="staged-chip-name">{name}</span>
            <span className="staged-chip-meta">{formatBytes(file.size)}</span>
          </span>
          <button
            type="button"
            className="staged-chip-remove"
            aria-label={removeLabel}
            title={removeLabel}
            onClick={() => onRemoveStaged(file.id)}
          >×</button>
        </div>
      );
    })}
    {uploads.map(transfer => {
      const failed = transfer.status.state === "failed";
      const pct = formatPercent(transfer.progress);
      const name = pastedImageLabel(transfer.name, labels.pastedImage);
      const dismissLabel = t("Dismiss %@", name);
      return <div key={transfer.attachmentId} className={`staged-chip${failed ? " failed" : ""}`}>
        <AttachmentIcon name={failed ? "warning" : "upload"} />
        <span className="staged-chip-copy">
          <span className="staged-chip-name">{name}</span>
          <span className="staged-chip-meta">{uploadChipStatus(transfer, labels)}</span>
        </span>
        {!failed && <span className="staged-progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
          <span className="staged-progress-fill" style={{ width: `${pct}%` }} />
        </span>}
        {transfer.status.state === "paused" && <button type="button" className="attachment-action-btn" onClick={onRetryUpload}>{t("Retry")}</button>}
        {failed && <button
          type="button"
          className="staged-chip-remove"
          aria-label={dismissLabel}
          title={dismissLabel}
          onClick={() => onDismissUpload(transfer.attachmentId)}
        >×</button>}
      </div>;
    })}
  </div>;
}

export function AttachmentDropOverlay() {
  const { t } = useI18n();
  return <div className="drop-overlay" role="status" aria-live="polite">
    <div className="drop-overlay-card">
      <AttachmentIcon name="upload" />
      <span>{t("Drop files to attach")}</span>
    </div>
  </div>;
}

export function MessageAttachments({
  attachments,
  transfers,
  attachmentsAvailable,
  act,
}: {
  attachments: Attachment[];
  transfers: TransferView[];
  attachmentsAvailable: boolean;
  act: (task: Promise<void>) => void;
}) {
  if (attachments.length === 0) return null;
  return <div className="message-attachments">
    {attachments.map(attachment => {
      const transfer = transfers.find(t => t.attachmentId === attachment.id);
      return isImageMime(attachment.mime)
        ? <ImageAttachmentRow key={attachment.id} attachment={attachment} transfer={transfer} attachmentsAvailable={attachmentsAvailable} act={act} />
        : <FileAttachmentRow key={attachment.id} attachment={attachment} transfer={transfer} attachmentsAvailable={attachmentsAvailable} act={act} />;
    })}
  </div>;
}

function ImageAttachmentRow({
  attachment,
  transfer,
  attachmentsAvailable,
  act,
}: {
  attachment: Attachment;
  transfer: TransferView | undefined;
  attachmentsAvailable: boolean;
  act: (task: Promise<void>) => void;
}) {
  const { t } = useI18n();
  const [local, setLocal] = useState(false);
  const [dataUrl, setDataUrl] = useState<string | undefined>(undefined);
  const [broken, setBroken] = useState(false);
  const [requested, setRequested] = useState(false);
  const statusKey = transfer?.status.state ?? "none";

  useEffect(() => {
    let alive = true;
    void readAttachmentPreview(attachment, true).then(preview => {
      if (!alive) return;
      setLocal(preview.local);
      setDataUrl(preview.dataUrl);
      if (!preview.local && attachmentsAvailable && !transfer && !requested) {
        setRequested(true);
        act(fetchAttachment(attachment));
      }
    }).catch(() => {});
    return () => { alive = false; };
  }, [attachment.id, attachment.name, attachment.size, statusKey, attachmentsAvailable]);

  if (local && dataUrl && !broken) {
    return <div className="attachment-image-card">
      <button
        type="button"
        className="attachment-image-button"
        aria-label={t("Open %@", attachment.name)}
        title={attachment.name}
        onClick={() => act(openAttachment(attachment).then(() => {}))}
        {...nativeDrag(() => act(startAttachmentDrag(attachment)))}
      >
        <img src={dataUrl} alt={attachment.name} draggable={false} onError={() => setBroken(true)} />
      </button>
      <div className="attachment-actions-bar">
        <button type="button" className="attachment-action-btn" onClick={() => act(openAttachment(attachment).then(() => {}))}>{t("Open")}</button>
        <button type="button" className="attachment-action-btn" onClick={() => act(revealAttachment(attachment))}>{t(revealLabel(navigator.userAgent))}</button>
        <button type="button" className="attachment-action-btn" onClick={() => act(saveAttachmentAs(attachment).then(() => {}))}>{t("Save As…")}</button>
      </div>
    </div>;
  }

  return <FileAttachmentRow attachment={attachment} transfer={transfer} attachmentsAvailable={attachmentsAvailable} act={act} knownLocal={local} />;
}

function FileAttachmentRow({
  attachment,
  transfer,
  attachmentsAvailable,
  act,
  knownLocal,
}: {
  attachment: Attachment;
  transfer: TransferView | undefined;
  attachmentsAvailable: boolean;
  act: (task: Promise<void>) => void;
  knownLocal?: boolean;
}) {
  const { t } = useI18n();
  const [local, setLocal] = useState(knownLocal ?? false);
  const statusKey = transfer?.status.state ?? "none";

  useEffect(() => {
    if (knownLocal !== undefined) {
      setLocal(knownLocal);
      return;
    }
    let alive = true;
    void readAttachmentPreview(attachment, false).then(preview => {
      if (alive) setLocal(preview.local);
    }).catch(() => {});
    return () => { alive = false; };
  }, [attachment.id, attachment.name, attachment.size, statusKey, knownLocal]);

  const state = attachmentDisplayState(attachment, transfer, local, attachmentsAvailable, attachmentLabels(t));
  const pct = state.progress !== undefined ? formatPercent(state.progress) : undefined;

  const onPrimary = () => {
    if (state.canOpen) {
      act(openAttachment(attachment).then(() => {}));
    } else if (state.canDownload) {
      act(fetchAttachment(attachment));
    }
  };

  return <div className="attachment-file-row">
    <button
      type="button"
      className="attachment-file-main"
      disabled={!state.canOpen && !state.canDownload}
      aria-label={`${attachment.name}, ${state.detail}`}
      onClick={onPrimary}
      {...(state.canOpen ? nativeDrag(() => act(startAttachmentDrag(attachment))) : {})}
    >
      <span className={`attachment-file-icon${state.kind === "failed" ? " failed" : ""}`}>
        <AttachmentIcon name={
          state.kind === "failed" ? "warning"
            : state.kind === "remote" ? "download"
              : isImageMime(attachment.mime) ? "photo" : "file"
        } />
      </span>
      <span className="attachment-file-copy">
        <span className="attachment-file-name">{attachment.name}</span>
        <span className="attachment-file-detail">{state.detail}</span>
        {pct !== undefined && <span className="attachment-file-progress" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
          <span className="attachment-file-progress-fill" style={{ width: `${pct}%` }} />
        </span>}
      </span>
    </button>
    <div className="attachment-file-actions">
      {state.canOpen && <button type="button" className="attachment-action-btn" onClick={() => act(openAttachment(attachment).then(() => {}))}>{t("Open")}</button>}
      {state.canOpen && <button type="button" className="attachment-action-btn" onClick={() => act(revealAttachment(attachment))}>{t(revealLabel(navigator.userAgent))}</button>}
      {state.canSaveAs && <button type="button" className="attachment-action-btn" onClick={() => act(saveAttachmentAs(attachment).then(() => {}))}>{t("Save As…")}</button>}
    </div>
  </div>;
}
