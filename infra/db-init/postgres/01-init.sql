-- =============================================================================
-- ForkSquare v2 — PostgreSQL 16 Initialization
-- Schemas, Extensions, Transactional Outbox & Partitioned Tables Blueprint
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Logical schema separation per bounded context (each microservice owns its schema)
CREATE SCHEMA IF NOT EXISTS auth_svc;
CREATE SCHEMA IF NOT EXISTS order_svc;
CREATE SCHEMA IF NOT EXISTS payment_svc;
CREATE SCHEMA IF NOT EXISTS webhook_svc;

-- -----------------------------------------------------------------------------
-- Transactional Outbox Pattern Table (shared pattern in order_svc & payment_svc)
-- Guarantees reliable RabbitMQ event publishing inside the same ACID DB transaction.
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS order_svc.outbox_events (
    id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    aggregate_type  VARCHAR(64) NOT NULL,
    aggregate_id    UUID NOT NULL,
    event_type      VARCHAR(128) NOT NULL,
    payload         JSONB NOT NULL,
    published_at    TIMESTAMPTZ,
    retry_count     INT NOT NULL DEFAULT 0,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Partial index: only unpublished outbox events are scanned by the relay worker
CREATE INDEX IF NOT EXISTS idx_order_outbox_unpublished
    ON order_svc.outbox_events (created_at ASC)
    WHERE published_at IS NULL;

-- -----------------------------------------------------------------------------
-- Demonstration of Declarative Range Partitioning (DB Sharding / Partitioning)
-- Audit / Ledger events partitioned monthly by created_at for fast pruning
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS payment_svc.ledger_entries (
    id              UUID NOT NULL DEFAULT uuid_generate_v4(),
    order_id        UUID NOT NULL,
    account_type    VARCHAR(32) NOT NULL, -- 'platform', 'restaurant', 'rider', 'customer'
    account_id      UUID NOT NULL,
    direction       VARCHAR(10) NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
    amount_minor    BIGINT NOT NULL CHECK (amount_minor >= 0),
    currency        CHAR(3) NOT NULL DEFAULT 'INR',
    idempotency_key VARCHAR(128) NOT NULL,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (id, created_at),
    UNIQUE (idempotency_key, created_at)
) PARTITION BY RANGE (created_at);

CREATE TABLE IF NOT EXISTS payment_svc.ledger_entries_2026_12
    PARTITION OF payment_svc.ledger_entries
    FOR VALUES FROM ('2026-12-01') TO ('2027-01-01');

CREATE TABLE IF NOT EXISTS payment_svc.ledger_entries_default
    PARTITION OF payment_svc.ledger_entries DEFAULT;

CREATE INDEX IF NOT EXISTS idx_ledger_account_created
    ON payment_svc.ledger_entries (account_type, account_id, created_at DESC);
