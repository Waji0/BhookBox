export type PaymentStatus = "pending" | "succeeded" | "failed" | "refunded";

export interface PaymentRecord {
  id: string;
  orderId: string;
  userId: string;
  provider: "stripe" | "cod";
  providerSessionId: string | null;
  providerPaymentIntentId: string | null;
  amountMinor: number;
  currency: string;
  status: PaymentStatus;
  idempotencyKey: string;
  metadata: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

export interface LedgerEntryRecord {
  id: string;
  orderId: string;
  accountType: "platform" | "restaurant" | "rider" | "customer";
  accountId: string;
  direction: "DEBIT" | "CREDIT";
  amountMinor: number;
  currency: string;
  idempotencyKey: string;
  createdAt: Date;
}

export interface PaymentRepository {
  findByIdempotencyKey(key: string): Promise<PaymentRecord | null>;
  findByOrderId(orderId: string): Promise<PaymentRecord | null>;
  createPayment(input: Omit<PaymentRecord, "id" | "createdAt" | "updatedAt">): Promise<PaymentRecord>;
  updatePaymentStatus(
    orderId: string,
    status: PaymentStatus,
    providerPaymentIntentId?: string
  ): Promise<PaymentRecord | null>;

  recordWebhookEventIfNew(eventId: string, provider: string, eventType: string): Promise<boolean>;
  appendLedgerEntries(entries: Array<Omit<LedgerEntryRecord, "id" | "createdAt">>): Promise<LedgerEntryRecord[]>;
  listLedgerEntries(orderId?: string): Promise<LedgerEntryRecord[]>;
}

export interface PaymentEventPublisher {
  publish(routingKey: string, payload: unknown): Promise<void>;
}
