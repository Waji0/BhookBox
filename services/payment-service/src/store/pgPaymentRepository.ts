import type { Pool } from "pg";
import type { LedgerEntryRecord, PaymentRecord, PaymentRepository, PaymentStatus } from "./types";

function mapPayment(r: any): PaymentRecord {
  return {
    id: r.id,
    orderId: r.order_id,
    userId: r.user_id,
    provider: r.provider,
    providerSessionId: r.provider_session_id,
    providerPaymentIntentId: r.provider_payment_intent_id,
    amountMinor: Number(r.amount_minor),
    currency: r.currency,
    status: r.status as PaymentStatus,
    idempotencyKey: r.idempotency_key,
    metadata: r.metadata ?? {},
    createdAt: new Date(r.created_at),
    updatedAt: new Date(r.updated_at),
  };
}

function mapLedger(r: any): LedgerEntryRecord {
  return {
    id: r.id,
    orderId: r.order_id,
    accountType: r.account_type,
    accountId: r.account_id,
    direction: r.direction,
    amountMinor: Number(r.amount_minor),
    currency: r.currency,
    idempotencyKey: r.idempotency_key,
    createdAt: new Date(r.created_at),
  };
}

export class PgPaymentRepository implements PaymentRepository {
  constructor(private readonly pool: Pool) {}

  async findByIdempotencyKey(key: string): Promise<PaymentRecord | null> {
    const res = await this.pool.query(
      "SELECT * FROM payment_svc.payments WHERE idempotency_key = $1 LIMIT 1",
      [key]
    );
    return res.rows[0] ? mapPayment(res.rows[0]) : null;
  }

  async findByOrderId(orderId: string): Promise<PaymentRecord | null> {
    const res = await this.pool.query(
      "SELECT * FROM payment_svc.payments WHERE order_id = $1 LIMIT 1",
      [orderId]
    );
    return res.rows[0] ? mapPayment(res.rows[0]) : null;
  }

  async createPayment(input: Omit<PaymentRecord, "id" | "createdAt" | "updatedAt">): Promise<PaymentRecord> {
    const res = await this.pool.query(
      `INSERT INTO payment_svc.payments
       (order_id, user_id, provider, provider_session_id, provider_payment_intent_id,
        amount_minor, currency, status, idempotency_key, metadata)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING *`,
      [
        input.orderId,
        input.userId,
        input.provider,
        input.providerSessionId,
        input.providerPaymentIntentId,
        input.amountMinor,
        input.currency,
        input.status,
        input.idempotencyKey,
        JSON.stringify(input.metadata),
      ]
    );
    return mapPayment(res.rows[0]);
  }

  async updatePaymentStatus(
    orderId: string,
    status: PaymentStatus,
    providerPaymentIntentId?: string
  ): Promise<PaymentRecord | null> {
    const res = await this.pool.query(
      `UPDATE payment_svc.payments
       SET status = $2,
           provider_payment_intent_id = COALESCE($3, provider_payment_intent_id),
           updated_at = NOW()
       WHERE order_id = $1
       RETURNING *`,
      [orderId, status, providerPaymentIntentId ?? null]
    );
    return res.rows[0] ? mapPayment(res.rows[0]) : null;
  }

  async recordWebhookEventIfNew(eventId: string, provider: string, eventType: string): Promise<boolean> {
    const res = await this.pool.query(
      `INSERT INTO payment_svc.webhook_events (event_id, provider, event_type)
       VALUES ($1, $2, $3)
       ON CONFLICT (event_id) DO NOTHING`,
      [eventId, provider, eventType]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async appendLedgerEntries(
    entries: Array<Omit<LedgerEntryRecord, "id" | "createdAt">>
  ): Promise<LedgerEntryRecord[]> {
    const inserted: LedgerEntryRecord[] = [];
    for (const e of entries) {
      const res = await this.pool.query(
        `INSERT INTO payment_svc.ledger_entries
         (order_id, account_type, account_id, direction, amount_minor, currency, idempotency_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT DO NOTHING
         RETURNING *`,
        [e.orderId, e.accountType, e.accountId, e.direction, e.amountMinor, e.currency, e.idempotencyKey]
      );
      if (res.rows[0]) inserted.push(mapLedger(res.rows[0]));
    }
    return inserted;
  }

  async listLedgerEntries(orderId?: string): Promise<LedgerEntryRecord[]> {
    const res = orderId
      ? await this.pool.query(
          "SELECT * FROM payment_svc.ledger_entries WHERE order_id = $1 ORDER BY created_at DESC",
          [orderId]
        )
      : await this.pool.query("SELECT * FROM payment_svc.ledger_entries ORDER BY created_at DESC LIMIT 100");
    return res.rows.map(mapLedger);
  }
}
