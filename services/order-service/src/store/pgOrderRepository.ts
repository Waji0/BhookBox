import fs from "fs";
import path from "path";
import type { Pool } from "pg";
import type {
  CouponRecord,
  OrderRecord,
  OrderRepository,
  OrderStatus,
  OutboxEventRecord,
  RestaurantSubOrderRecord,
} from "./types";

function mapSubOrder(row: any): RestaurantSubOrderRecord {
  return {
    id: row.id,
    orderId: row.order_id,
    restaurantId: row.restaurant_id,
    restaurantName: row.restaurant_name,
    subtotalMinor: Number(row.subtotal_minor),
    status: row.status as OrderStatus,
    items: row.items ?? [],
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

function mapOrder(row: any, subOrders: RestaurantSubOrderRecord[] = []): OrderRecord {
  return {
    id: row.id,
    userId: row.user_id,
    status: row.status as OrderStatus,
    paymentMethod: row.payment_method,
    subtotalMinor: Number(row.subtotal_minor),
    discountMinor: Number(row.discount_minor),
    deliveryFeeMinor: Number(row.delivery_fee_minor),
    grandTotalMinor: Number(row.grand_total_minor),
    currency: row.currency,
    couponCode: row.coupon_code ?? null,
    deliveryAddress: row.delivery_address,
    idempotencyKey: row.idempotency_key,
    subOrders,
    createdAt: new Date(row.created_at),
    updatedAt: new Date(row.updated_at),
  };
}

export async function runOrderPaymentMigrations(pool: Pool): Promise<void> {
  const init01 = path.resolve(__dirname, "..", "..", "..", "..", "infra", "db-init", "postgres", "01-init.sql");
  const init03 = path.resolve(__dirname, "..", "..", "..", "..", "infra", "db-init", "postgres", "03-order-payment-schema.sql");
  if (fs.existsSync(init01)) await pool.query(fs.readFileSync(init01, "utf8"));
  if (fs.existsSync(init03)) await pool.query(fs.readFileSync(init03, "utf8"));
}

export class PgOrderRepository implements OrderRepository {
  constructor(private readonly pool: Pool) {}

  private async fetchSubOrdersForOrders(orderIds: string[]): Promise<Map<string, RestaurantSubOrderRecord[]>> {
    const map = new Map<string, RestaurantSubOrderRecord[]>();
    if (orderIds.length === 0) return map;
    const res = await this.pool.query(
      "SELECT * FROM order_svc.restaurant_orders WHERE order_id = ANY($1::uuid[]) ORDER BY created_at ASC",
      [orderIds]
    );
    for (const row of res.rows) {
      const sub = mapSubOrder(row);
      const list = map.get(sub.orderId) ?? [];
      list.push(sub);
      map.set(sub.orderId, list);
    }
    return map;
  }

  async findOrderByIdempotencyKey(key: string): Promise<OrderRecord | null> {
    const res = await this.pool.query("SELECT * FROM order_svc.orders WHERE idempotency_key = $1 LIMIT 1", [key]);
    if (!res.rows[0]) return null;
    const subMap = await this.fetchSubOrdersForOrders([res.rows[0].id]);
    return mapOrder(res.rows[0], subMap.get(res.rows[0].id) ?? []);
  }

  async findOrderById(orderId: string): Promise<OrderRecord | null> {
    const res = await this.pool.query("SELECT * FROM order_svc.orders WHERE id = $1 LIMIT 1", [orderId]);
    if (!res.rows[0]) return null;
    const subMap = await this.fetchSubOrdersForOrders([orderId]);
    return mapOrder(res.rows[0], subMap.get(orderId) ?? []);
  }

  async findSubOrderById(subOrderId: string): Promise<RestaurantSubOrderRecord | null> {
    const res = await this.pool.query("SELECT * FROM order_svc.restaurant_orders WHERE id = $1 LIMIT 1", [subOrderId]);
    return res.rows[0] ? mapSubOrder(res.rows[0]) : null;
  }

  async createOrderWithOutbox(input: Parameters<OrderRepository["createOrderWithOutbox"]>[0]): Promise<OrderRecord> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");

      const orderRes = await client.query(
        `INSERT INTO order_svc.orders
         (user_id, status, payment_method, subtotal_minor, discount_minor, delivery_fee_minor,
          grand_total_minor, currency, coupon_code, delivery_address, idempotency_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         RETURNING *`,
        [
          input.userId,
          input.status,
          input.paymentMethod,
          input.subtotalMinor,
          input.discountMinor,
          input.deliveryFeeMinor,
          input.grandTotalMinor,
          input.currency,
          input.couponCode,
          JSON.stringify(input.deliveryAddress),
          input.idempotencyKey,
        ]
      );

      const orderRow = orderRes.rows[0];
      const subOrders: RestaurantSubOrderRecord[] = [];

      for (const s of input.subOrders) {
        const subRes = await client.query(
          `INSERT INTO order_svc.restaurant_orders
           (order_id, restaurant_id, restaurant_name, subtotal_minor, status, items)
           VALUES ($1,$2,$3,$4,$5,$6)
           RETURNING *`,
          [orderRow.id, s.restaurantId, s.restaurantName, s.subtotalMinor, input.status, JSON.stringify(s.items)]
        );
        subOrders.push(mapSubOrder(subRes.rows[0]));
      }

      // Transactional Outbox: guaranteed atomic insert in the exact same DB transaction!
      const outboxPayload = input.outboxEvent.payloadBuilder(orderRow.id);
      await client.query(
        `INSERT INTO order_svc.outbox_events (aggregate_type, aggregate_id, event_type, payload)
         VALUES ($1, $2, $3, $4)`,
        [input.outboxEvent.aggregateType, orderRow.id, input.outboxEvent.eventType, JSON.stringify(outboxPayload)]
      );

      await client.query("COMMIT");
      return mapOrder(orderRow, subOrders);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async updateOrderAndSubOrdersStatus(
    orderId: string,
    status: OrderStatus,
    outboxEvent?: { eventType: string; payload: unknown }
  ): Promise<OrderRecord | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const orderRes = await client.query(
        "UPDATE order_svc.orders SET status = $2, updated_at = NOW() WHERE id = $1 RETURNING *",
        [orderId, status]
      );
      if (!orderRes.rows[0]) {
        await client.query("ROLLBACK");
        return null;
      }
      await client.query(
        "UPDATE order_svc.restaurant_orders SET status = $2, updated_at = NOW() WHERE order_id = $1",
        [orderId, status]
      );
      if (outboxEvent) {
        await client.query(
          `INSERT INTO order_svc.outbox_events (aggregate_type, aggregate_id, event_type, payload)
           VALUES ('order', $1, $2, $3)`,
          [orderId, outboxEvent.eventType, JSON.stringify(outboxEvent.payload)]
        );
      }
      await client.query("COMMIT");
      const subMap = await this.fetchSubOrdersForOrders([orderId]);
      return mapOrder(orderRes.rows[0], subMap.get(orderId) ?? []);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async updateSubOrderStatus(
    subOrderId: string,
    status: OrderStatus,
    outboxEvent?: { eventType: string; payload: unknown }
  ): Promise<RestaurantSubOrderRecord | null> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const res = await client.query(
        "UPDATE order_svc.restaurant_orders SET status = $2, updated_at = NOW() WHERE id = $1 RETURNING *",
        [subOrderId, status]
      );
      if (!res.rows[0]) {
        await client.query("ROLLBACK");
        return null;
      }
      if (outboxEvent) {
        await client.query(
          `INSERT INTO order_svc.outbox_events (aggregate_type, aggregate_id, event_type, payload)
           VALUES ('restaurant_order', $1, $2, $3)`,
          [subOrderId, outboxEvent.eventType, JSON.stringify(outboxEvent.payload)]
        );
      }
      await client.query("COMMIT");
      return mapSubOrder(res.rows[0]);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  async listUserOrdersCursor(params: {
    userId: string;
    limit: number;
    cursor?: { createdAt: string; id: string };
  }): Promise<OrderRecord[]> {
    const values: unknown[] = [params.userId];
    let idx = 2;
    const cursorClause = params.cursor
      ? `AND (created_at, id) < ($${idx++}::timestamptz, $${idx++}::uuid)`
      : "";
    if (params.cursor) values.push(params.cursor.createdAt, params.cursor.id);
    values.push(params.limit);

    const res = await this.pool.query(
      `SELECT * FROM order_svc.orders WHERE user_id = $1 ${cursorClause} ORDER BY created_at DESC, id DESC LIMIT $${idx}`,
      values
    );
    const subMap = await this.fetchSubOrdersForOrders(res.rows.map((r) => r.id));
    return res.rows.map((r) => mapOrder(r, subMap.get(r.id) ?? []));
  }

  async listAllOrdersCursor(params: {
    limit: number;
    cursor?: { createdAt: string; id: string };
  }): Promise<OrderRecord[]> {
    const values: unknown[] = [];
    let idx = 1;
    const cursorClause = params.cursor
      ? `WHERE (created_at, id) < ($${idx++}::timestamptz, $${idx++}::uuid)`
      : "";
    if (params.cursor) values.push(params.cursor.createdAt, params.cursor.id);
    values.push(params.limit);

    const res = await this.pool.query(
      `SELECT * FROM order_svc.orders ${cursorClause} ORDER BY created_at DESC, id DESC LIMIT $${idx}`,
      values
    );
    const subMap = await this.fetchSubOrdersForOrders(res.rows.map((r) => r.id));
    return res.rows.map((r) => mapOrder(r, subMap.get(r.id) ?? []));
  }

  async listRestaurantSubOrdersCursor(params: {
    restaurantId: string;
    status?: OrderStatus;
    limit: number;
    cursor?: { createdAt: string; id: string };
  }): Promise<RestaurantSubOrderRecord[]> {
    const where = ["restaurant_id = $1"];
    const values: unknown[] = [params.restaurantId];
    let idx = 2;
    if (params.status) {
      where.push(`status = $${idx++}`);
      values.push(params.status);
    }
    if (params.cursor) {
      where.push(`(created_at, id) < ($${idx++}::timestamptz, $${idx++}::uuid)`);
      values.push(params.cursor.createdAt, params.cursor.id);
    }
    values.push(params.limit);

    const res = await this.pool.query(
      `SELECT * FROM order_svc.restaurant_orders WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT $${idx}`,
      values
    );
    return res.rows.map(mapSubOrder);
  }

  async findCoupon(code: string): Promise<CouponRecord | null> {
    const res = await this.pool.query("SELECT * FROM order_svc.coupons WHERE code = UPPER($1) LIMIT 1", [code]);
    if (!res.rows[0]) return null;
    const r = res.rows[0];
    return {
      code: r.code,
      discountType: r.discount_type,
      discountValue: Number(r.discount_value),
      minOrderMinor: Number(r.min_order_minor),
      maxUses: Number(r.max_uses),
      usedCount: Number(r.used_count),
      expiresAt: r.expires_at ? new Date(r.expires_at) : null,
      isActive: r.is_active,
    };
  }

  async incrementCouponUsage(code: string): Promise<boolean> {
    const res = await this.pool.query(
      `UPDATE order_svc.coupons
       SET used_count = used_count + 1
       WHERE code = UPPER($1) AND is_active = TRUE AND used_count < max_uses`,
      [code]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async fetchUnpublishedOutbox(limit: number): Promise<OutboxEventRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM order_svc.outbox_events WHERE published_at IS NULL ORDER BY created_at ASC LIMIT $1`,
      [limit]
    );
    return res.rows.map((r) => ({
      id: r.id,
      aggregateType: r.aggregate_type,
      aggregateId: r.aggregate_id,
      eventType: r.event_type,
      payload: r.payload,
      publishedAt: r.published_at ? new Date(r.published_at) : null,
      retryCount: Number(r.retry_count),
      createdAt: new Date(r.created_at),
    }));
  }

  async markOutboxPublished(id: string): Promise<void> {
    await this.pool.query("UPDATE order_svc.outbox_events SET published_at = NOW() WHERE id = $1", [id]);
  }
}
