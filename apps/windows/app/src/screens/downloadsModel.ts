import type { Attachment, DownloadView } from "../api";

export type FileKind = "images" | "documents" | "other";
export type DownloadsFilter = { query: string; kind: FileKind | "all"; convId: string; includeMine: boolean };
export const DEFAULT_FILTER: DownloadsFilter = { query: "", kind: "all", convId: "", includeMine: false };

const DOCUMENT_MIMES = ["application/pdf", "application/msword", "application/rtf", "application/json", "application/xml"];
const DOCUMENT_PARTS = ["officedocument", "opendocument", "ms-excel", "ms-powerpoint"];

export function fileKind(mime: string): FileKind {
  const type = mime.trim().toLowerCase();
  if (type.startsWith("image/")) return "images";
  if (type.startsWith("text/") || DOCUMENT_MIMES.includes(type) || DOCUMENT_PARTS.some(part => type.includes(part))) return "documents";
  return "other";
}

export function newestFirst(list: readonly DownloadView[]): DownloadView[] {
  return [...list].sort((a, b) => b.downloadedAtMs - a.downloadedAtMs || a.attachmentId.localeCompare(b.attachmentId));
}

export const scopedDownloads = (list: readonly DownloadView[], includeMine: boolean) =>
  list.filter(entry => includeMine || entry.senderKind === "agent");

export function availableFilter(list: readonly DownloadView[], filter: DownloadsFilter): DownloadsFilter {
  const kept = !filter.convId || threads(scopedDownloads(list, filter.includeMine)).some(thread => thread.convId === filter.convId);
  return kept ? filter : { ...filter, convId: "" };
}

export function filterDownloads(list: readonly DownloadView[], filter: DownloadsFilter): DownloadView[] {
  const query = filter.query.trim().toLocaleLowerCase();
  return newestFirst(list).filter(entry =>
    (filter.includeMine || entry.senderKind === "agent")
    && (filter.kind === "all" || fileKind(entry.mimeType) === filter.kind)
    && (!filter.convId || entry.conversationId === filter.convId)
    && (!query || entry.filename.toLocaleLowerCase().includes(query) || entry.conversationTitle.toLocaleLowerCase().includes(query)));
}

export function threads(list: readonly DownloadView[]): { convId: string; title: string }[] {
  const seen = new Map<string, string>();
  for (const entry of newestFirst(list)) {
    if (entry.conversationId && !seen.has(entry.conversationId)) seen.set(entry.conversationId, entry.conversationTitle);
  }
  return [...seen].map(([convId, title]) => ({ convId, title }));
}

export const asAttachment = (entry: DownloadView): Attachment =>
  ({ id: entry.attachmentId, name: entry.filename, mime: entry.mimeType, size: entry.sizeBytes });

export const formatTime = (format: Intl.DateTimeFormat, ms: number) =>
  Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? format.format(ms) : "";

export const revealLabel =(userAgent: string) => userAgent.includes("Mac") ? "Reveal in Finder" : "Show in Folder";
