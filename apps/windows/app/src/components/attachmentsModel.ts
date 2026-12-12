import type { Attachment, CronJob, StageBatchResult, StagedAttachment, TransferView } from "../api";
import type { Translator } from "../i18n/core";
import { automationMessage, MESSAGE_LIMIT } from "../screens/automation.ts";

export const MAX_ATTACHMENTS = 32;
export const DEFAULT_MAX_BYTES = 128 * 1024 * 1024;

export type AttachmentLabels = {
  tooLong: string;
  attachmentsUnsupported: string;
  tooManyAttachments: string;
  pastedImage: string;
  transferring: string;
  queued: string;
  paused: string;
  clickToDownload: string;
  tryAgain: string;
  notSent: string;
  formatTooLarge?: (name: string, size: number, limit: number) => string;
  formatTooMany?: (limit: number) => string;
  formatNotSent?: (reason: string) => string;
  formatTransferring?: (size: string) => string;
  formatTransferringProgress?: (size: string, pct: number) => string;
};

export const defaultLabels: AttachmentLabels = {
  tooLong: "This message is too long. The limit is 60,000 characters.",
  attachmentsUnsupported: "Attachments are not supported by this host.",
  tooManyAttachments: `A message can carry up to ${MAX_ATTACHMENTS} attachments.`,
  pastedImage: "Pasted image",
  transferring: "Transferring…",
  queued: "Queued",
  paused: "Paused",
  clickToDownload: "Click to download",
  tryAgain: "Click to try again.",
  notSent: "Not sent",
};

export function attachmentLabels(t: Translator): AttachmentLabels {
  return {
    tooLong: t("This message is too long. The limit is 60,000 characters."),
    attachmentsUnsupported: t("Attachments are not supported by this host."),
    tooManyAttachments: formatTooMany(MAX_ATTACHMENTS, t),
    pastedImage: t("Pasted image"),
    transferring: t("Transferring…"),
    queued: t("Queued"),
    paused: t("Paused"),
    clickToDownload: t("Click to download"),
    tryAgain: t("Click to try again."),
    notSent: t("Not sent"),
    formatTooLarge: (name, size, limit) => formatTooLarge(name, size, limit, t),
    formatTooMany: limit => formatTooMany(limit, t),
    formatNotSent: reason => t("Not sent: %@", reason),
    formatTransferring: size => t("%@ · Transferring…", size),
    formatTransferringProgress: (size, pct) => t("%@ · Transferring… %lld%%", size, pct),
  };
}

export function formatBytes(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : 0;
  const kb = 1024;
  const mb = 1024 * 1024;
  const gb = 1024 * 1024 * 1024;
  if (safe < kb) return `${safe} B`;
  if (safe < mb) return `${formatUnit(safe / kb)} KB`;
  if (safe < gb) return `${formatUnit(safe / mb)} MB`;
  return `${formatUnit(safe / gb)} GB`;
}

function formatUnit(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

export function formatTooLarge(name: string, size: number, limit: number, t?: Translator): string {
  const sizeText = formatBytes(size);
  const limitText = formatBytes(limit);
  return t
    ? t("“%@” is %@. Yorozu sends files up to %@.", name, sizeText, limitText)
    : `“${name}” is ${sizeText}. Yorozu sends files up to ${limitText}.`;
}

export function formatTooMany(limit = MAX_ATTACHMENTS, t?: Translator): string {
  return t
    ? t("A message can carry up to %lld attachments.", limit)
    : `A message can carry up to ${limit} attachments.`;
}

export function formatUnreadable(name: string, t?: Translator): string {
  return t ? t("Couldn’t read “%@”.", name) : `Couldn’t read “${name}”.`;
}

export function isImageMime(mime: string): boolean {
  return mime.trim().toLowerCase().startsWith("image/");
}

export function formatPercent(progress: number): number {
  if (!Number.isFinite(progress)) return 0;
  return Math.max(0, Math.min(100, Math.round(progress * 100)));
}

export function mergeStagedAttachments(
  current: StagedAttachment[],
  incoming: StagedAttachment[],
  incomingErrors: string[],
  maxBytes: number,
  maxCount = MAX_ATTACHMENTS,
  t?: Translator,
): { attachments: StagedAttachment[]; error?: string; droppedIds: string[] } {
  const next = [...current];
  const seen = new Set(current.map(a => a.id));
  const errors = [...incomingErrors];
  const droppedIds: string[] = [];
  let overflowed = false;

  for (const item of incoming) {
    if (seen.has(item.id)) continue;
    if (item.size > maxBytes) {
      errors.push(formatTooLarge(item.name, item.size, maxBytes, t));
      droppedIds.push(item.id);
      continue;
    }
    if (next.length >= maxCount) {
      overflowed = true;
      droppedIds.push(item.id);
      continue;
    }
    seen.add(item.id);
    next.push(item);
  }

  if (overflowed) {
    const msg = formatTooMany(maxCount, t);
    if (!errors.includes(msg)) errors.push(msg);
  }

  return {
    attachments: next,
    error: errors.length ? errors.join("\n") : undefined,
    droppedIds,
  };
}

export function applyAttachmentBatch(
  memory: ComposerDraftMemory,
  result: StageBatchResult,
  mediaMaxBytes: number,
  t: Translator,
  discard: (id: string) => Promise<void>,
) {
  const merged = mergeStagedAttachments(
    memory.attachments ?? [],
    result.staged,
    result.errors,
    mediaMaxBytes,
    MAX_ATTACHMENTS,
    t,
  );
  for (const id of merged.droppedIds) {
    void discard(id).catch(() => {});
  }
  updateComposerDraft(memory, {
    attachments: merged.attachments,
    attachmentError: merged.error,
  });
}

export function removeStagedAttachment(current: StagedAttachment[], id: string): StagedAttachment[] {
  return current.filter(item => item.id !== id);
}

export type ComposerAttachmentState = {
  message: string;
  empty: boolean;
  tooLong: boolean;
  tooMany: boolean;
  oversized: StagedAttachment[];
  unsupported: boolean;
  limitMessage?: string;
  canSend: boolean;
};

export function composerAttachmentState(
  text: string,
  automation: CronJob | undefined,
  attachments: StagedAttachment[],
  maxBytes: number,
  attachmentsAvailable: boolean,
  labels: AttachmentLabels = defaultLabels,
  maxCount = MAX_ATTACHMENTS,
): ComposerAttachmentState {
  const message = automationMessage(text, automation);
  const tooLong = message.length > MESSAGE_LIMIT;
  const unsupported = attachments.length > 0 && !attachmentsAvailable;
  const tooMany = attachments.length > maxCount;
  const oversized = attachments.filter(item => item.size > maxBytes);
  const empty = !message.trim() && attachments.length === 0;

  let limitMessage: string | undefined;
  if (tooLong) {
    limitMessage = labels.tooLong;
  } else if (unsupported) {
    limitMessage = labels.attachmentsUnsupported;
  } else if (tooMany) {
    limitMessage = labels.formatTooMany
      ? labels.formatTooMany(maxCount)
      : maxCount === MAX_ATTACHMENTS ? labels.tooManyAttachments : formatTooMany(maxCount);
  } else if (oversized.length > 0) {
    const first = oversized[0];
    limitMessage = labels.formatTooLarge
      ? labels.formatTooLarge(first.name, first.size, maxBytes)
      : formatTooLarge(first.name, first.size, maxBytes);
  }

  return {
    message,
    empty,
    tooLong,
    tooMany,
    oversized,
    unsupported,
    limitMessage,
    canSend: !empty && !tooLong && !unsupported && !tooMany && oversized.length === 0,
  };
}

export function activeUploadTransfers(
  transfers: TransferView[] | undefined,
  dismissedIds: ReadonlySet<string>,
): TransferView[] {
  if (!transfers?.length) return [];
  return transfers.filter(item => {
    if (item.direction !== "upload") return false;
    if (item.status.state === "completed") return false;
    if (item.status.state === "failed" && dismissedIds.has(item.attachmentId)) return false;
    return true;
  });
}

export function uploadChipStatus(
  transfer: TransferView,
  labels: AttachmentLabels = defaultLabels,
): string {
  const size = formatBytes(transfer.size);
  switch (transfer.status.state) {
    case "queued":
      return `${size} · ${labels.queued}`;
    case "transferring": {
      const pct = formatPercent(transfer.progress);
      return pct > 0
        ? (labels.formatTransferringProgress ? labels.formatTransferringProgress(size, pct) : `${size} · ${labels.transferring} ${pct}%`)
        : (labels.formatTransferring ? labels.formatTransferring(size) : `${size} · ${labels.transferring}`);
    }
    case "paused": {
      const pct = formatPercent(transfer.progress);
      return pct > 0 ? `${size} · ${labels.paused} ${pct}%` : `${size} · ${labels.paused}`;
    }
    case "failed":
      return labels.formatNotSent
        ? labels.formatNotSent(transfer.status.reason)
        : `${labels.notSent}: ${transfer.status.reason}`;
    case "completed":
      return size;
  }
}

export type AttachmentDisplayState = {
  kind: "local" | "queued" | "transferring" | "paused" | "failed" | "remote";
  detail: string;
  progress?: number;
  canOpen: boolean;
  canDownload: boolean;
  canSaveAs: boolean;
};

export function attachmentDisplayState(
  attachment: Attachment,
  transfer: TransferView | undefined,
  isLocal: boolean,
  attachmentsAvailable: boolean,
  labels: AttachmentLabels = defaultLabels,
): AttachmentDisplayState {
  const size = formatBytes(attachment.size);
  if (transfer) {
    switch (transfer.status.state) {
      case "queued":
        return {
          kind: "queued",
          detail: `${size} · ${labels.queued}`,
          progress: 0,
          canOpen: false,
          canDownload: false,
          canSaveAs: attachmentsAvailable,
        };
      case "transferring": {
        const pct = formatPercent(transfer.progress);
        return {
          kind: "transferring",
          detail: pct > 0
            ? (labels.formatTransferringProgress ? labels.formatTransferringProgress(size, pct) : `${size} · ${labels.transferring} ${pct}%`)
            : (labels.formatTransferring ? labels.formatTransferring(size) : `${size} · ${labels.transferring}`),
          progress: transfer.progress,
          canOpen: false,
          canDownload: false,
          canSaveAs: attachmentsAvailable,
        };
      }
      case "paused": {
        const pct = formatPercent(transfer.progress);
        return {
          kind: "paused",
          detail: pct > 0 ? `${size} · ${labels.paused} ${pct}%` : `${size} · ${labels.paused}`,
          progress: transfer.progress,
          canOpen: false,
          canDownload: false,
          canSaveAs: attachmentsAvailable,
        };
      }
      case "completed":
        return {
          kind: "local",
          detail: size,
          canOpen: true,
          canDownload: false,
          canSaveAs: true,
        };
      case "failed":
        return {
          kind: "failed",
          detail: `${size} · ${transfer.status.reason} ${labels.tryAgain}`,
          canOpen: false,
          canDownload: attachmentsAvailable,
          canSaveAs: attachmentsAvailable,
        };
    }
  }
  if (isLocal) {
    return {
      kind: "local",
      detail: size,
      canOpen: true,
      canDownload: false,
      canSaveAs: true,
    };
  }
  return {
    kind: "remote",
    detail: attachmentsAvailable ? `${size} · ${labels.clickToDownload}` : `${size} · ${labels.attachmentsUnsupported}`,
    canOpen: false,
    canDownload: attachmentsAvailable,
    canSaveAs: attachmentsAvailable,
  };
}

export type ClipboardFileLike = { name: string; type: string; size: number };
export type ClipboardItemLike = { kind: string; type: string; getAsFile(): ClipboardFileLike | null };
export type ClipboardDataLike = {
  items?: ArrayLike<ClipboardItemLike> | null;
  files?: ArrayLike<ClipboardFileLike> | null;
  types?: ArrayLike<string> | null;
  getData?: (format: string) => string;
};

export function extractPastedImages<T extends ClipboardFileLike>(
  clipboard: {
    items?: ArrayLike<{ kind: string; type: string; getAsFile(): T | null }> | null;
    files?: ArrayLike<T> | null;
    types?: ArrayLike<string> | null;
    getData?: (format: string) => string;
  } | null | undefined,
): T[] {
  if (!clipboard) return [];
  const images: T[] = [];
  if (clipboard.items && clipboard.items.length > 0) {
    for (let i = 0; i < clipboard.items.length; i++) {
      const item = clipboard.items[i];
      if (item.kind !== "file" || !isImageMime(item.type)) continue;
      const file = item.getAsFile();
      if (file) images.push(file);
    }
  } else if (clipboard.files && clipboard.files.length > 0) {
    for (let i = 0; i < clipboard.files.length; i++) {
      const file = clipboard.files[i];
      if (isImageMime(file.type)) images.push(file);
    }
  }
  if (images.length === 0) return [];

  const plain = clipboard.getData?.("text/plain")?.trim() ?? "";
  const types = clipboard.types ? Array.from(clipboard.types) : [];
  const hasHtml = types.includes("text/html") || types.includes("text/rtf");
  if (plain.length > 0 && hasHtml) {
    const matchesFilename = images.some(img => img.name && img.name.trim() === plain);
    if (!matchesFilename) return [];
  }
  return images;
}

const MIME_EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
  "image/tiff": "tiff",
  "image/avif": "avif",
  "image/heic": "heic",
};

const PASTED_IMAGE = "Pasted image";

const GENERIC_PASTE_NAMES =new Set(["", "image.png", "image.jpg", "image.jpeg", "image.gif", "image.webp", "blob"]);

export function pastedImageName(
  file: { name?: string; type: string },
  index: number,
  total: number,
): string {
  const raw = file.name?.trim() ?? "";
  const ext = MIME_EXTENSIONS[file.type.trim().toLowerCase()] ?? "png";
  if (raw && !GENERIC_PASTE_NAMES.has(raw.toLowerCase())) {
    return raw.includes(".") ? raw : `${raw}.${ext}`;
  }
  const suffix = total > 1 ? ` ${index + 1}` : "";
  return `${PASTED_IMAGE}${suffix}.${ext}`;
}

export function pastedImageLabel(name: string, label: string): string {
  const generated = /^Pasted image(?= \d+\.[a-z0-9]+$|\.[a-z0-9]+$)/;
  return name.replace(generated, label);
}

export function bytesToBase64(bytes: Uint8Array): string {
  const chunk = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export type ComposerDraftMemory = {
  draft: string;
  draftRevision?: number;
  automation?: CronJob;
  attachments?: StagedAttachment[];
  attachmentError?: string;
  sending?: boolean;
  draftListeners?: Set<() => void>;
};

export function updateComposerDraft(
  memory: ComposerDraftMemory,
  change: {
    draft?: string;
    automation?: CronJob | undefined;
    attachments?: StagedAttachment[];
    attachmentError?: string | undefined;
    sending?: boolean;
  },
): void {
  if ("draft" in change) {
    memory.draft = change.draft ?? "";
    memory.draftRevision = (memory.draftRevision ?? 0) + 1;
  }
  if ("automation" in change) memory.automation = change.automation;
  if ("attachments" in change) memory.attachments = change.attachments;
  if ("attachmentError" in change) memory.attachmentError = change.attachmentError;
  if ("sending" in change) memory.sending = change.sending;
  memory.draftListeners?.forEach(listener => listener());
}

export function submitComposerMessage(
  memory: ComposerDraftMemory,
  maxBytes: number,
  attachmentsAvailable: boolean,
  sendText: (message: string) => Promise<void>,
  sendWithAttachments: (message: string, stagedIds: string[]) => Promise<void>,
): Promise<void> | undefined {
  if (memory.sending) return undefined;
  const sentDraft = memory.draft;
  const sentRevision = memory.draftRevision;
  const sentAutomation = memory.automation;
  const sentAttachments = [...(memory.attachments ?? [])];
  const state = composerAttachmentState(
    sentDraft,
    sentAutomation,
    sentAttachments,
    maxBytes,
    attachmentsAvailable,
  );
  if (!state.canSend) return undefined;

  updateComposerDraft(memory, { sending: true, attachmentError: undefined });
  const sentIds = new Set(sentAttachments.map(a => a.id));
  const action = sentAttachments.length > 0
    ? () => sendWithAttachments(state.message, sentAttachments.map(a => a.id))
    : () => sendText(state.message);

  return new Promise<void>(resolve => resolve(action())).then(() => {
    const remainingAttachments = (memory.attachments ?? []).filter(a => !sentIds.has(a.id));
    const change: {
      draft?: string;
      automation?: CronJob | undefined;
      attachments: StagedAttachment[];
      sending: boolean;
    } = { sending: false, attachments: remainingAttachments };
    if (memory.draft === sentDraft && memory.draftRevision === sentRevision) change.draft = "";
    if (memory.automation === sentAutomation) change.automation = undefined;
    updateComposerDraft(memory, change);
  }, error => {
    updateComposerDraft(memory, { sending: false });
    throw error;
  });
}
