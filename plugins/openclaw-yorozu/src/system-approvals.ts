import { randomUUID } from "node:crypto";
import { isId } from "./envelope.js";


export type ApprovalDecision = "allow-once" | "deny";
export type ApprovalStatus = "pending" | "applying" | "applied" | "not-applied" | "denied" | "expired" | "cancelled";

export type ApprovalCard = {
  convId: string;
  cardId: string;
  revision: number;
  summary: string;
  expiresAtMs: number;
  status: ApprovalStatus;
};

type Binding = {
  card: ApprovalCard;
  approvalId: string;
  deciding: boolean;
};

const terminal = (status: ApprovalStatus) => status !== "pending" && status !== "applying";
const MAX_CARDS = 64;

export class SystemApprovalCards {
  private readonly bindings = new Map<string, Binding>();

  private readonly publish: (card: ApprovalCard) => void;
  private readonly now: () => number;

  constructor(publish: (card: ApprovalCard) => void, now: () => number = Date.now) {
    this.publish = publish;
    this.now = now;
  }

  offer(input: { approvalId: string; convId: string; summary: string; expiresAtMs: number }): ApprovalCard | undefined {
    if (!input.approvalId || input.approvalId.length > 160 || !isId(input.convId)
      || !input.summary.trim() || Buffer.byteLength(input.summary, "utf8") > 2048
      || !Number.isSafeInteger(input.expiresAtMs) || input.expiresAtMs <= this.now()) return;
    this.expire();
    const known = [...this.bindings.values()].find(row => row.approvalId === input.approvalId);
    if (known) return known.card.convId === input.convId ? known.card : undefined;
    if (this.bindings.size >= MAX_CARDS) {
      const oldest = [...this.bindings.entries()].find(([, row]) => terminal(row.card.status));
      if (!oldest) return;
      this.bindings.delete(oldest[0]);
    }
    const card: ApprovalCard = {
      convId: input.convId, cardId: randomUUID(), revision: 1,
      summary: input.summary, expiresAtMs: input.expiresAtMs, status: "pending",
    };
    this.bindings.set(card.cardId, { card, approvalId: input.approvalId, deciding: false });
    this.publish(card);
    return card;
  }

  sync(convId: string): ApprovalCard[] {
    this.expire();
    return [...this.bindings.values()].flatMap(row => row.card.convId === convId ? [row.card] : []);
  }

  finish(approvalId: string, result: Exclude<ApprovalStatus, "pending">): void {
    const row = [...this.bindings.values()].find(entry => entry.approvalId === approvalId);
    if (row && !terminal(row.card.status) && row.card.status !== result) this.update(row, result);
  }

  async decide(convId: string, cardId: string, decision: ApprovalDecision,
    resolve: (approvalId: string, decision: ApprovalDecision) => Promise<Exclude<ApprovalStatus, "pending"> | undefined>,
  ): Promise<ApprovalCard | undefined> {
    this.expire();
    const row = this.bindings.get(cardId);
    if (!row || row.card.convId !== convId || (decision !== "allow-once" && decision !== "deny")) return;
    if (row.card.status !== "pending" || row.deciding) return row.card;
    row.deciding = true;
    const result = await resolve(row.approvalId, decision);
    if (result) this.finish(row.approvalId, result);
    return row.card;
  }

  private expire(): void {
    for (const row of this.bindings.values()) {
      if (row.card.status === "pending" && !row.deciding && row.card.expiresAtMs <= this.now()) this.update(row, "expired");
    }
  }

  private update(row: Binding, status: ApprovalStatus): void {
    row.card = { ...row.card, status, revision: row.card.revision + 1 };
    this.publish(row.card);
  }
}
