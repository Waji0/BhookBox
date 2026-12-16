import crypto from "crypto";
import type { LedgerEntryRecord, PaymentRecord, PaymentRepository, PaymentStatus } from "./types";

export class MemoryPaymentRepository implements PaymentRepository {
  private payments = new Map<string, PaymentRecord>();
  private webhookEvents = new Set<string>();
  private ledger: LedgerEntryRecord[] = [];

  async findByIdempotencyKey(key: string): Promise<PaymentRecord | null> {
    for (const p of this.payments.values()) {
      if (p.idempotencyKey === key) return { ...p };
    }
    return null;
  }

  async findByOrderId(orderId: string): Promise<PaymentRecord | null> {
    for (const p of this.payments.values()) {
      if (p.orderId === orderId) return { ...p };
    }
    return null;
  }

  async createPayment(input: Omit<PaymentRecord, "id" | "createdAt" | "updatedAt">): Promise<PaymentRecord> {
    const now = new Date();
    const rec: PaymentRecord = { ...input, id: crypto.randomUUID(), createdAt: now, updatedAt: now };
    this.payments.set(rec.id, rec);
    return { ...rec };
  }

  async updatePaymentStatus(
    orderId: string,
    status: PaymentStatus,
    providerPaymentIntentId?: string
  ): Promise<PaymentRecord | null> {
    for (const p of this.payments.values()) {
      if (p.orderId === orderId) {
        p.status = status;
        if (providerPaymentIntentId) p.providerPaymentIntentId = providerPaymentIntentId;
        p.updatedAt = new Date();
        return { ...p };
      }
    }
    return null;
  }

  async recordWebhookEventIfNew(eventId: string): Promise<boolean> {
    if (this.webhookEvents.has(eventId)) return false;
    this.webhookEvents.add(eventId);
    return true;
  }

  async appendLedgerEntries(
    entries: Array<Omit<LedgerEntryRecord, "id" | "createdAt">>
  ): Promise<LedgerEntryRecord[]> {
    const inserted: LedgerEntryRecord[] = [];
    for (const e of entries) {
      if (this.ledger.some((existing) => existing.idempotencyKey === e.idempotencyKey)) continue;
      const rec: LedgerEntryRecord = { ...e, id: crypto.randomUUID(), createdAt: new Date() };
      this.ledger.push(rec);
      inserted.push(rec);
    }
    return inserted;
  }

  async listLedgerEntries(orderId?: string): Promise<LedgerEntryRecord[]> {
    return orderId ? this.ledger.filter((e) => e.orderId === orderId) : [...this.ledger];
  }
}
