-- =============================================================================
-- BhookBox — Phase 3: Order Service & Payment Service Schemas
-- ACID Multi-Restaurant Split Orders, Coupons, Payments, Webhook Idempotency
-- Note: order_svc.outbox_events & payment_svc.ledger_entries were created in 01-init.sql
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS order_svc;
CREATE SCHEMA IF NOT EXISTS payment_svc;

-- 1. Promo Coupons
CREATE TABLE IF NOT EXISTS order_svc.coupons (
    code            VARCHAR(40) PRIMARY KEY,
    discount_type   VARCHAR(20) NOT NULL CHECK (discount_type IN ('PERCENT', 'FLAT_MINOR')),
    discount_value  INT NOT NULL CHECK (discount_value > 0),
    min_order_minor BIGINT NOT NULL DEFAULT 0,
    max_uses        INT NOT NULL DEFAULT 100,
    used_count      INT NOT NULL DEFAULT 0,
    expires_at      TIMESTAMPTZ,
    is_active       BOOLEAN NOT NULL DEFAULT TRUE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Main Orders
CREATE TABLE IF NOT EXISTS order_svc.orders (
    id                  UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id             UUID NOT NULL,
    status              VARCHAR(32) NOT NULL DEFAULT 'pending_payment'
                        CHECK (status IN (
                            'pending_payment', 'confirmed', 'preparing',
                            'ready_for_pickup', 'out_for_delivery', 'delivered', 'cancelled'
                        )),
    payment_method      VARCHAR(16) NOT NULL CHECK (payment_method IN ('COD', 'ONLINE')),
    subtotal_minor      BIGINT NOT NULL CHECK (subtotal_minor >= 0),
    discount_minor      BIGINT NOT NULL DEFAULT 0 CHECK (discount_minor >= 0),
    delivery_fee_minor  BIGINT NOT NULL DEFAULT 0 CHECK (delivery_fee_minor >= 0),
    grand_total_minor   BIGINT NOT NULL CHECK (grand_total_minor >= 0),
    currency            CHAR(3) NOT NULL DEFAULT 'PKR',
    coupon_code         VARCHAR(40),
    delivery_address    JSONB NOT NULL,
    idempotency_key     VARCHAR(128) NOT NULL UNIQUE,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_orders_user_cursor
    ON order_svc.orders (user_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_orders_all_cursor
    ON order_svc.orders (created_at DESC, id DESC);

-- 3. Restaurant Sub-Orders (Multi-Restaurant Split Orders)
CREATE TABLE IF NOT EXISTS order_svc.restaurant_orders (
    id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    order_id        UUID NOT NULL REFERENCES order_svc.orders(id) ON DELETE CASCADE,
    restaurant_id   VARCHAR(64) NOT NULL,
    restaurant_name VARCHAR(160) NOT NULL,
    subtotal_minor  BIGINT NOT NULL CHECK (subtotal_minor >= 0),
    status          VARCHAR(32) NOT NULL DEFAULT 'pending_payment'
                    CHECK (status IN (
                        'pending_payment', 'confirmed', 'preparing',
                        'ready_for_pickup', 'out_for_delivery', 'delivered', 'cancelled'
                    )),
    items           JSONB NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_res_orders_rest_status
    ON order_svc.restaurant_orders (restaurant_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_res_orders_order_id
    ON order_svc.restaurant_orders (order_id);

-- 4. Payments Table
CREATE TABLE IF NOT EXISTS payment_svc.payments (
    id                          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    order_id                    UUID NOT NULL UNIQUE,
    user_id                     UUID NOT NULL,
    provider                    VARCHAR(24) NOT NULL CHECK (provider IN ('stripe', 'cod')),
    provider_session_id         VARCHAR(160),
    provider_payment_intent_id  VARCHAR(160),
    amount_minor                BIGINT NOT NULL CHECK (amount_minor >= 0),
    currency                    CHAR(3) NOT NULL DEFAULT 'PKR',
    status                      VARCHAR(24) NOT NULL DEFAULT 'pending'
                                CHECK (status IN ('pending', 'succeeded', 'failed', 'refunded')),
    idempotency_key             VARCHAR(128) NOT NULL UNIQUE,
    metadata                    JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at                  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_payments_user_created
    ON payment_svc.payments (user_id, created_at DESC);

-- 5. Inbound Webhook Deduplication Table
CREATE TABLE IF NOT EXISTS payment_svc.webhook_events (
    event_id      VARCHAR(160) PRIMARY KEY,
    provider      VARCHAR(32) NOT NULL,
    event_type    VARCHAR(100) NOT NULL,
    processed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
