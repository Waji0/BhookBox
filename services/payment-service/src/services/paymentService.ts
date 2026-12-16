import crypto from "crypto";
import { NotFoundError, ValidationError } from "@bhookbox/shared-utils";
import { createEventEnvelope, ROUTING_KEYS } from "@bhookbox/shared-events";
import { verifyStripeSignature } from "../utils/stripeSignature";
import type { PaymentEventPublisher, PaymentRepository } from "../store/types";

const PLATFORM_ACCOUNT_ID = "00000000-0000-0000-0000-000000000000";
const PLATFORM_COMMISSION_RATE = 0.15; // 15% platform commission, 85% restaurant payout

export class PaymentService {
  constructor(
    private readonly repo: PaymentRepository,
    private readonly publisher: PaymentEventPublisher,
    private readonly webhookSecret: string
  ) {}

  async createCheckoutSession(input: {
    orderId: string;
    userId: string;
    amountMinor: number;
    currency?: string;
    restaurantAccountId?: string;
    idempotencyKey: string;
  }) {
    const existing = await this.repo.findByIdempotencyKey(input.idempotencyKey);
    if (existing) {
      return {
        payment: existing,
        checkoutUrl: `https://checkout.stripe.com/c/pay/${existing.providerSessionId}`,
        deduplicated: true,
      };
    }

    const sessionId = `cs_test_${crypto.randomBytes(12).toString("hex")}`;
    const payment = await this.repo.createPayment({
      orderId: input.orderId,
      userId: input.userId,
      provider: "stripe",
      providerSessionId: sessionId,
      providerPaymentIntentId: null,
      amountMinor: input.amountMinor,
      currency: input.currency ?? "PKR",
      status: "pending",
      idempotencyKey: input.idempotencyKey,
      metadata: {
        restaurantAccountId: input.restaurantAccountId ?? PLATFORM_ACCOUNT_ID,
      },
    });

    return {
      payment,
      checkoutUrl: `https://checkout.stripe.com/c/pay/${sessionId}`,
      deduplicated: false,
    };
  }

  /**
   * Verified Inbound Stripe Webhook Handler:
   * 1. Verifies HMAC-SHA256 `Stripe-Signature` against raw request bytes.
   * 2. Deduplicates `event.id` via `payment_svc.webhook_events` (idempotent replays).
   * 3. Writes balanced double-entry ledger rows (DEBIT customer 100%, CREDIT platform 15%, CREDIT restaurant 85%).
   * 4. Publishes `payment.succeeded` / `payment.failed` to RabbitMQ for `order-service`.
   */
  async handleStripeWebhook(rawBody: Buffer | string, signatureHeader: string | undefined) {
    verifyStripeSignature(rawBody, signatureHeader, this.webhookSecret);

    const event = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : rawBody) as {
      id: string;
      type: string;
      data: {
        object: {
          payment_intent?: string;
          metadata?: { orderId?: string; restaurantAccountId?: string };
        };
      };
    };

    if (!event.id || !event.type) {
      throw new ValidationError("Invalid Stripe webhook event payload");
    }

    const isNew = await this.repo.recordWebhookEventIfNew(event.id, "stripe", event.type);
    if (!isNew) {
      return { received: true, deduplicated: true, eventId: event.id };
    }

    const orderId = event.data?.object?.metadata?.orderId;
    if (!orderId) {
      return { received: true, deduplicated: false, ignored: true };
    }

    if (event.type === "checkout.session.completed") {
      const payment = await this.repo.updatePaymentStatus(
        orderId,
        "succeeded",
        event.data.object.payment_intent
      );
      if (!payment) throw new NotFoundError(`Payment not found for order ${orderId}`);

      const platformFee = Math.round(payment.amountMinor * PLATFORM_COMMISSION_RATE);
      const restaurantPayout = payment.amountMinor - platformFee;
      const restaurantAccountId =
        String(payment.metadata?.restaurantAccountId ?? PLATFORM_ACCOUNT_ID);

      // Balanced Double-Entry Accounting in partitioned payment_svc.ledger_entries
      await this.repo.appendLedgerEntries([
        {
          orderId,
          accountType: "customer",
          accountId: payment.userId,
          direction: "DEBIT",
          amountMinor: payment.amountMinor,
          currency: payment.currency,
          idempotencyKey: `pay:${orderId}:customer:debit`,
        },
        {
          orderId,
          accountType: "platform",
          accountId: PLATFORM_ACCOUNT_ID,
          direction: "CREDIT",
          amountMinor: platformFee,
          currency: payment.currency,
          idempotencyKey: `pay:${orderId}:platform:credit`,
        },
        {
          orderId,
          accountType: "restaurant",
          accountId: restaurantAccountId,
          direction: "CREDIT",
          amountMinor: restaurantPayout,
          currency: payment.currency,
          idempotencyKey: `pay:${orderId}:restaurant:credit`,
        },
      ]);

      await this.publisher.publish(
        ROUTING_KEYS.PAYMENT_SUCCEEDED,
        createEventEnvelope({
          eventType: ROUTING_KEYS.PAYMENT_SUCCEEDED,
          producer: "payment-service",
          data: { orderId, paymentId: payment.id, amountMinor: payment.amountMinor },
        })
      );
      return { received: true, deduplicated: false, status: "succeeded" };
    }

    if (event.type === "payment_intent.payment_failed") {
      await this.repo.updatePaymentStatus(orderId, "failed");
      await this.publisher.publish(
        ROUTING_KEYS.PAYMENT_FAILED,
        createEventEnvelope({
          eventType: ROUTING_KEYS.PAYMENT_FAILED,
          producer: "payment-service",
          data: { orderId },
        })
      );
      return { received: true, deduplicated: false, status: "failed" };
    }

    return { received: true, deduplicated: false };
  }

  async refundPayment(orderId: string) {
    const payment = await this.repo.findByOrderId(orderId);
    if (!payment) throw new NotFoundError("Payment not found");
    if (payment.status !== "succeeded") {
      throw new ValidationError(`Cannot refund payment in status '${payment.status}'`);
    }

    const updated = await this.repo.updatePaymentStatus(orderId, "refunded");
    const platformFee = Math.round(payment.amountMinor * PLATFORM_COMMISSION_RATE);
    const restaurantPayout = payment.amountMinor - platformFee;
    const restaurantAccountId = String(payment.metadata?.restaurantAccountId ?? PLATFORM_ACCOUNT_ID);

    // Reversing Double-Entry Ledger Entries
    await this.repo.appendLedgerEntries([
      {
        orderId,
        accountType: "customer",
        accountId: payment.userId,
        direction: "CREDIT",
        amountMinor: payment.amountMinor,
        currency: payment.currency,
        idempotencyKey: `refund:${orderId}:customer:credit`,
      },
      {
        orderId,
        accountType: "platform",
        accountId: PLATFORM_ACCOUNT_ID,
        direction: "DEBIT",
        amountMinor: platformFee,
        currency: payment.currency,
        idempotencyKey: `refund:${orderId}:platform:debit`,
      },
      {
        orderId,
        accountType: "restaurant",
        accountId: restaurantAccountId,
        direction: "DEBIT",
        amountMinor: restaurantPayout,
        currency: payment.currency,
        idempotencyKey: `refund:${orderId}:restaurant:debit`,
      },
    ]);

    return updated;
  }

  async listLedger(orderId?: string) {
    return this.repo.listLedgerEntries(orderId);
  }
}
