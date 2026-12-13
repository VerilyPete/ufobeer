-- ============================================================================
-- enriched_beers: Core table storing beer enrichment data
-- ============================================================================
-- Column names match Flying Saucer API / mobile app convention for consistency
-- id = Flying Saucer beer ID (global across all locations)
CREATE TABLE IF NOT EXISTS enriched_beers (
    id TEXT PRIMARY KEY,
    brew_name TEXT NOT NULL,
    brewer TEXT,
    abv REAL,
    confidence REAL DEFAULT 0.5,
    enrichment_source TEXT DEFAULT NULL,  -- 'description' | 'perplexity' | NULL (not yet enriched)
    updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000),
    last_seen_at INTEGER,                          -- When beer was last on a taplist
    last_verified_at INTEGER DEFAULT NULL,
    is_verified INTEGER DEFAULT 0,
    -- Description cleanup columns (LLM-based pipeline)
    brew_description_original TEXT,                -- Raw description from Flying Saucer API
    brew_description_cleaned TEXT,                 -- Cleaned version after LLM processing
    description_hash TEXT,                         -- SHA-256 hash (truncated) for change detection
    description_cleaned_at INTEGER,                -- Timestamp when cleanup was performed
    cleanup_source TEXT,                           -- 'deterministic' | 'fallback-*' | legacy 'workers-ai' | 'groq' | NULL (not yet cleaned)
    queued_for_cleanup_at INTEGER,                 -- When beer was queued for cleanup (prevents re-queueing)
    cleanup_version INTEGER,                       -- CLEANUP_VERSION that produced the cleaned text; NULL = legacy (migration 0011)
    enrichment_status TEXT NOT NULL DEFAULT 'pending'  -- 'pending' | 'enriched' | 'failed' | 'not_found' | 'skipped' (migration 0007)
);

CREATE INDEX IF NOT EXISTS idx_beer_name ON enriched_beers(brew_name);
CREATE INDEX IF NOT EXISTS idx_brewer ON enriched_beers(brewer);
CREATE INDEX IF NOT EXISTS idx_needs_enrichment ON enriched_beers(id) WHERE enrichment_status = 'pending';
CREATE INDEX IF NOT EXISTS idx_source_last_seen ON enriched_beers(enrichment_source, last_seen_at);

-- Partial index for recently queued beers (from migration 0004)
CREATE INDEX IF NOT EXISTS idx_enriched_beers_queued_cleanup
ON enriched_beers(queued_for_cleanup_at)
WHERE queued_for_cleanup_at IS NOT NULL;

-- ============================================================================
-- system_state: Key-value store for locks and configuration
-- ============================================================================
CREATE TABLE IF NOT EXISTS system_state (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
);

-- ============================================================================
-- store_taplist_cache: Per-store cache of the merged GET /beers response (migrations 0005, 0008, 0009)
-- ============================================================================
CREATE TABLE IF NOT EXISTS store_taplist_cache (
    store_id        TEXT PRIMARY KEY,
    response_json   TEXT NOT NULL,
    cached_at       INTEGER NOT NULL,
    content_hash    TEXT,
    enrichment_hash TEXT
);

-- ============================================================================
-- rate_limits: Tracks requests per client per minute
-- ============================================================================
CREATE TABLE IF NOT EXISTS rate_limits (
    client_identifier TEXT NOT NULL,
    minute_bucket INTEGER NOT NULL,
    request_count INTEGER NOT NULL DEFAULT 1,
    PRIMARY KEY (client_identifier, minute_bucket)
);

CREATE INDEX IF NOT EXISTS idx_rate_limits_bucket ON rate_limits(minute_bucket);

-- ============================================================================
-- audit_log: Request tracking for debugging and security
-- ============================================================================
CREATE TABLE IF NOT EXISTS audit_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    request_id TEXT NOT NULL,
    timestamp INTEGER NOT NULL,
    method TEXT NOT NULL,
    path TEXT NOT NULL,
    api_key_hash TEXT,
    client_ip TEXT,
    user_agent TEXT,
    status_code INTEGER,
    response_time_ms INTEGER,
    error TEXT
);

CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_log(timestamp);
CREATE INDEX IF NOT EXISTS idx_audit_request_id ON audit_log(request_id);

-- ============================================================================
-- enrichment_limits: Circuit breaker tracking for Perplexity API costs
-- ============================================================================
-- Tracks daily request counts to enforce spending limits
-- PRIMARY KEY on date creates an index automatically
CREATE TABLE IF NOT EXISTS enrichment_limits (
    date TEXT PRIMARY KEY,  -- "2025-01-15" format
    request_count INTEGER NOT NULL DEFAULT 0,
    last_updated INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
);

-- ============================================================================
-- abv_fallback_limits: Daily cap on Exa Untappd fallback calls (migration 0013)
-- ============================================================================
CREATE TABLE IF NOT EXISTS abv_fallback_limits (
    date TEXT PRIMARY KEY,
    request_count INTEGER NOT NULL DEFAULT 0,
    last_updated INTEGER NOT NULL DEFAULT (strftime('%s', 'now') * 1000)
);

-- ============================================================================
-- dlq_messages: Dead Letter Queue message storage for admin inspection
-- ============================================================================
-- Stores messages that failed enrichment after exhausting retries
-- Enables persistent history, filtering, and manual replay/acknowledgment
CREATE TABLE IF NOT EXISTS dlq_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,

    -- Message identification
    message_id TEXT NOT NULL UNIQUE,       -- Original queue message ID

    -- Beer data from message body
    beer_id TEXT NOT NULL,
    beer_name TEXT,
    brewer TEXT,

    -- Failure metadata
    failed_at INTEGER NOT NULL,            -- Timestamp when message hit DLQ (ms)
    failure_count INTEGER DEFAULT 3,       -- Number of retries before DLQ (from message.attempts)
    failure_reason TEXT,                   -- Last error message if captured

    -- Source tracking
    source_queue TEXT NOT NULL DEFAULT 'beer-enrichment',  -- Queue that sent to DLQ

    -- Status tracking
    -- pending: awaiting action
    -- replaying: optimistic status during replay (prevents race conditions)
    -- replayed: successfully sent back to main queue
    -- acknowledged: manually dismissed
    status TEXT NOT NULL DEFAULT 'pending',

    -- Replay tracking
    replay_count INTEGER DEFAULT 0,        -- Number of times message has been replayed
    replay_claim TEXT,                     -- Token of the replay request holding the claim (migration 0015)
    replay_claimed_at INTEGER,             -- When that claim was taken; the cron releases stale claims

    -- Action timestamps (NULL until action taken)
    replayed_at INTEGER,                   -- When message was replayed to main queue
    acknowledged_at INTEGER,               -- When message was acknowledged/dismissed

    -- Full message for debugging
    raw_message TEXT                       -- JSON stringified original message body
);

-- Indexes for common query patterns
CREATE INDEX IF NOT EXISTS idx_dlq_status ON dlq_messages(status);
CREATE INDEX IF NOT EXISTS idx_dlq_beer_id ON dlq_messages(beer_id);
CREATE INDEX IF NOT EXISTS idx_dlq_failed_at ON dlq_messages(failed_at);
CREATE INDEX IF NOT EXISTS idx_dlq_status_failed ON dlq_messages(status, failed_at);

-- Indexes for cleanup queries (important for efficient DELETE operations)
CREATE INDEX IF NOT EXISTS idx_dlq_acknowledged_at ON dlq_messages(acknowledged_at);
CREATE INDEX IF NOT EXISTS idx_dlq_replayed_at ON dlq_messages(replayed_at);

-- Index for cursor-based pagination
CREATE INDEX IF NOT EXISTS idx_dlq_status_failed_id ON dlq_messages(status, failed_at, id);

-- ============================================================================
-- Usage telemetry (POST /usage, migration 0012)
-- ============================================================================
-- Unverified per-install daily feature counts. See plans/usage-telemetry.md.
CREATE TABLE IF NOT EXISTS usage_daily (
  day         TEXT    NOT NULL,
  install_id  TEXT    NOT NULL,
  event       TEXT    NOT NULL,
  app_version TEXT    NOT NULL,
  ai_status   TEXT    NOT NULL,
  os_major    INTEGER NOT NULL,
  count       INTEGER NOT NULL,
  PRIMARY KEY (day, install_id, event, app_version, ai_status, os_major)
);
CREATE INDEX IF NOT EXISTS idx_usage_daily_install ON usage_daily (install_id, day);

CREATE TABLE IF NOT EXISTS usage_installs (
  install_id     TEXT NOT NULL PRIMARY KEY,
  first_seen_day TEXT NOT NULL,
  last_seen_day  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_installs_first_seen ON usage_installs (first_seen_day);
CREATE INDEX IF NOT EXISTS idx_usage_installs_last_seen  ON usage_installs (last_seen_day);

CREATE TABLE IF NOT EXISTS usage_batches (
  install_id  TEXT    NOT NULL,
  batch_id    TEXT    NOT NULL,
  request_id  TEXT    NOT NULL,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (install_id, batch_id)
);
CREATE INDEX IF NOT EXISTS idx_usage_batches_received ON usage_batches (received_at);

CREATE TABLE IF NOT EXISTS usage_ingest_daily (
  day                 TEXT    NOT NULL PRIMARY KEY,
  posts               INTEGER NOT NULL,
  -- Drop counters (migration 0014), each saturating at
  -- USAGE_DROP_COUNTER_DAILY_CEILING a day. The first four count reports;
  -- dropped_events counts event entries dropped from stored reports.
  duplicates          INTEGER NOT NULL DEFAULT 0,
  dropped_post_cap    INTEGER NOT NULL DEFAULT 0,
  dropped_new_install INTEGER NOT NULL DEFAULT 0,
  dropped_all_events  INTEGER NOT NULL DEFAULT 0,
  dropped_events      INTEGER NOT NULL DEFAULT 0
);

-- ============================================================================
-- Description Cleanup Columns (added to enriched_beers)
-- ============================================================================
-- These columns support the LLM-based description cleanup pipeline.
-- brew_description_original: Raw description from Flying Saucer API
-- brew_description_cleaned: Cleaned version after LLM processing
-- description_hash: SHA-256 hash for change detection
-- description_cleaned_at: Timestamp when cleanup was performed
-- cleanup_source: 'deterministic' | 'fallback-*' | legacy 'workers-ai' | 'groq' | NULL (not yet cleaned)

-- Note: Run these ALTER TABLE statements manually for existing databases:
-- ALTER TABLE enriched_beers ADD COLUMN brew_description_original TEXT;
-- ALTER TABLE enriched_beers ADD COLUMN brew_description_cleaned TEXT;
-- ALTER TABLE enriched_beers ADD COLUMN description_hash TEXT;
-- ALTER TABLE enriched_beers ADD COLUMN description_cleaned_at INTEGER;
-- ALTER TABLE enriched_beers ADD COLUMN cleanup_source TEXT;
