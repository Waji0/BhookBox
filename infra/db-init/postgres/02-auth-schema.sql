-- =============================================================================
-- BhookBox — Phase 1: Auth & Identity Service Schema (auth_svc)
-- Normalized ACID tables + B-Tree, Unique, Composite & Partial Indexes
-- =============================================================================

CREATE SCHEMA IF NOT EXISTS auth_svc;

-- 1. Users Table
CREATE TABLE IF NOT EXISTS auth_svc.users (
    id              UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    full_name       VARCHAR(120) NOT NULL,
    email           VARCHAR(255) NOT NULL,
    password_hash   TEXT, -- nullable for OAuth-only accounts
    phone           VARCHAR(32),
    role            VARCHAR(20) NOT NULL DEFAULT 'customer'
                    CHECK (role IN ('customer', 'owner', 'rider', 'superAdmin')),
    avatar_url      TEXT NOT NULL DEFAULT '',
    is_verified     BOOLEAN NOT NULL DEFAULT FALSE,
    is_active       BOOLEAN NOT NULL DEFAULT TRUE,
    last_login_at   TIMESTAMPTZ,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Case-insensitive unique email index
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower
    ON auth_svc.users (LOWER(email));

-- Cursor pagination index for Admin User Management (newest first)
CREATE INDEX IF NOT EXISTS idx_users_cursor_created
    ON auth_svc.users (created_at DESC, id DESC);

-- Role filtering index
CREATE INDEX IF NOT EXISTS idx_users_role
    ON auth_svc.users (role)
    WHERE is_active = TRUE;

-- 2. OAuth Accounts (Google, GitHub, etc.)
CREATE TABLE IF NOT EXISTS auth_svc.oauth_accounts (
    id                UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id           UUID NOT NULL REFERENCES auth_svc.users(id) ON DELETE CASCADE,
    provider          VARCHAR(32) NOT NULL CHECK (provider IN ('google', 'github')),
    provider_user_id  VARCHAR(255) NOT NULL,
    email             VARCHAR(255) NOT NULL,
    created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (provider, provider_user_id)
);

CREATE INDEX IF NOT EXISTS idx_oauth_user_id
    ON auth_svc.oauth_accounts (user_id);

-- 3. Stateful Sessions (Refresh Token Rotation + Family Reuse Detection)
CREATE TABLE IF NOT EXISTS auth_svc.sessions (
    id                      UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id                 UUID NOT NULL REFERENCES auth_svc.users(id) ON DELETE CASCADE,
    family_id               UUID NOT NULL,
    refresh_token_hash      CHAR(64) NOT NULL UNIQUE,
    user_agent              TEXT DEFAULT '',
    ip_address              VARCHAR(64) DEFAULT '',
    expires_at              TIMESTAMPTZ NOT NULL,
    revoked_at              TIMESTAMPTZ,
    replaced_by_session_id  UUID REFERENCES auth_svc.sessions(id),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Partial index: only active (non-revoked) sessions
CREATE INDEX IF NOT EXISTS idx_sessions_active_user
    ON auth_svc.sessions (user_id, created_at DESC)
    WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_sessions_family
    ON auth_svc.sessions (family_id);

-- 4. Multi-Address Book (Customer Saved Delivery Addresses)
CREATE TABLE IF NOT EXISTS auth_svc.user_addresses (
    id            UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id       UUID NOT NULL REFERENCES auth_svc.users(id) ON DELETE CASCADE,
    label         VARCHAR(32) NOT NULL DEFAULT 'Home',
    address_text  TEXT NOT NULL,
    city          VARCHAR(80) NOT NULL,
    country       VARCHAR(80) NOT NULL DEFAULT 'Pakistan',
    lat           DOUBLE PRECISION NOT NULL,
    lon           DOUBLE PRECISION NOT NULL,
    is_default    BOOLEAN NOT NULL DEFAULT FALSE,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_user_addresses_user
    ON auth_svc.user_addresses (user_id, is_default DESC);

-- 5. Email Verification & Password Reset Tokens (stored as SHA-256 hashes)
CREATE TABLE IF NOT EXISTS auth_svc.verification_tokens (
    id          UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id     UUID NOT NULL REFERENCES auth_svc.users(id) ON DELETE CASCADE,
    type        VARCHAR(32) NOT NULL CHECK (type IN ('email_verify', 'password_reset')),
    token_hash  CHAR(64) NOT NULL UNIQUE,
    expires_at  TIMESTAMPTZ NOT NULL,
    used_at     TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
