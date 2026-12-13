/**
 * Application-wide constants.
 *
 * This file contains named constants for magic numbers used throughout
 * the codebase. Each constant includes documentation explaining its purpose.
 */

/**
 * Confidence values indicate ABV source, not quality.
 * - 0.9 = ABV extracted from beer description parsing
 * - 0.7 = ABV from Perplexity API fallback
 *
 * These values are used to track provenance, not as acceptance thresholds.
 */
export const ABV_CONFIDENCE_FROM_DESCRIPTION = 0.9;
export const ABV_CONFIDENCE_FROM_PERPLEXITY = 0.7;
/** Confidence for an ABV read from an exactly matched Untappd page via Exa. */
export const ABV_CONFIDENCE_FROM_EXA = 0.8;

// =============================================================================
// Outbound Fetch Timeouts
// =============================================================================

/**
 * Timeout for Flying Saucer taplist fetches.
 * A hung upstream would otherwise pin the client request (or, in the cron,
 * stall the sequential per-store refresh). On timeout the existing error
 * paths take over: stale-cache fallback for GET /beers, skip for cron.
 * Tradeoff: a slow-but-alive upstream on a cold cache now yields a 502
 * instead of an unbounded wait.
 */
export const UPSTREAM_TAPLIST_TIMEOUT_MS = 10_000;

/**
 * Timeout for Perplexity chat-completion calls (sonar with web search can
 * legitimately take tens of seconds). Unlike env.AI.run, plain fetch supports
 * AbortSignal. A TimeoutError does not contain '429', so the consumer's rate-
 * limit branch is unaffected and the message takes the default retry path.
 */
export const PERPLEXITY_TIMEOUT_MS = 30_000;

/**
 * Bounded Sonar completion budget. Live Yuzu seltzer comparisons on
 * 2026-09-12 returned HTTP 400 at 100 tokens and 5.0% successfully at
 * both 256 and 512, with all other request fields unchanged. Leave
 * headroom for harder lookups; the answer still must be one ABV value.
 */
export const PERPLEXITY_MAX_COMPLETION_TOKENS = 512;

// =============================================================================
// ABV Validation Constants
// =============================================================================

/**
 * Maximum plausible beer ABV for validation.
 * The strongest beers (like Snake Venom) are around 67.5%.
 * Values above this are likely parsing errors.
 */
export const MAX_BEER_ABV = 70;

/**
 * Minimum valid ABV for beer.
 * Non-alcoholic beers can have trace amounts, so we allow 0.
 */
export const MIN_BEER_ABV = 0;

// =============================================================================
// Audit & Cleanup Constants
// =============================================================================

/**
 * How long to keep audit log entries (in days).
 */
export const AUDIT_RETENTION_DAYS = 30;

/**
 * Maximum audit_log rows deleted per reaper invocation. Bounded so a single
 * cron tick cannot blow the D1 time budget (mirrors RATE_LIMIT_REAP_LIMIT
 * below). Consolidated here from src/audit.ts as part of the Cloudflare
 * security review's constants cleanup (2026-09-01).
 */
export const AUDIT_REAP_LIMIT = 10_000;

/**
 * Maximum target identifiers recorded verbatim in an admin audit row's
 * details. Bounds row size for large batch operations (dlq replay/ack,
 * cleanup trigger); excess identifiers are dropped and `target_ids_truncated`
 * is set instead.
 */
export const ADMIN_AUDIT_MAX_TARGET_IDS = 100;

/** Longest User-Agent kept on a request context, and so stored in audit_log. */
export const MAX_USER_AGENT_LENGTH = 256;

/** Longest GET /admin/dlq cursor accepted; the cursors it issues are under 80. */
export const MAX_DLQ_CURSOR_LENGTH = 256;

/**
 * Maximum rate_limits rows deleted per reaper invocation. Bounded so a
 * single cron tick cannot blow the D1 time budget (mirrors AUDIT_REAP_LIMIT
 * above). Consolidated here from src/rate-limit.ts as part of the
 * Cloudflare security review's constants cleanup (2026-09-01).
 */
export const RATE_LIMIT_REAP_LIMIT = 10_000;

/**
 * Per-install usage rows (usage_daily, usage_installs) are kept this long:
 * usage_daily by the UTC day received, usage_installs by the last day an
 * install reported. See plans/usage-dashboards.md (Retention changes).
 */
export const USAGE_DAILY_RETENTION_DAYS = 730;

/**
 * First UTC day of the usage_ingest_daily posts history: the oldest row in
 * production when retention went to 730 days (telemetry went on that day).
 * The usage report treats posts on earlier days as unknown, not zero.
 */
export const USAGE_POSTS_SINCE = '2026-11-10';

/**
 * First full UTC day the usage_ingest_daily drop counters were written
 * (migration 0014 deployed during 2026-11-11 UTC). The usage report treats
 * drops on earlier days as unknown, not zero: a DEFAULT 0 column can't say
 * a day had no drops.
 */
export const USAGE_DROP_COUNTERS_SINCE = '2026-11-12';

/**
 * Each usage_ingest_daily drop counter stops at this value per UTC day, so a
 * saturated counter costs no further row writes under a flood. A value at
 * the ceiling means "at least this many". Below it, each dropped post costs
 * one row write on top of the limiter and audit writes it already causes.
 */
export const USAGE_DROP_COUNTER_DAILY_CEILING = 10_000;

/**
 * usage_batches dedup window. Compliant clients delete a pending batch after
 * 7 days, so one extra day covers a resend frozen just before expiry.
 */
export const USAGE_BATCH_RETENTION_DAYS = 8;

/**
 * usage_ingest_daily rows carry today's post budget and the daily post
 * history, so they are kept as long as usage_daily: the posts history and
 * the usage counts cover the same days.
 */
export const USAGE_INGEST_RETENTION_DAYS = 730;

/**
 * Maximum rows deleted per usage table per cron tick. At the growth budget
 * usage_daily gains at most 500 posts x 32 events = 16,000 rows a day; 72
 * ticks a day x 5,000 = 360,000 a day, many times worst-case ingest.
 * Recompute when events are added or the post cap changes.
 */
export const USAGE_REAP_LIMIT = 5_000;

/**
 * UTC hour of the once-a-day usage health check (the cron tick in its first
 * 20 minutes). Once a day keeps the usage_daily COUNT(*) scan cheap.
 */
export const USAGE_HEALTH_CHECK_UTC_HOUR = 17;

/**
 * usage_daily row count that raises an alert: about 300 MB at the measured
 * worst case of 300 bytes a row (table plus both indexes), 3% of D1's 10 GB
 * limit. 100 installs a day writing 7 event rows each reach about 511,000
 * rows over the 730-day window, so real beta traffic stays under it; a
 * flood of invented installs at the post cap (16,000 rows a day) crosses it
 * in about 63 days. The post-cap alert fires on the flood's first day.
 */
export const USAGE_DAILY_ROW_ALERT = 1_000_000;

/** Alert when a usage table's oldest expired row is overdue by more than this. */
export const USAGE_REAP_BACKLOG_ALERT_MS = 24 * 60 * 60 * 1000;

/**
 * Install IDs first seen per UTC day. Install IDs are client-chosen, so
 * this bounds how fast an invented-ID flood can grow usage_installs and
 * usage_daily. Posts from installs already known keep counting. The daily
 * usage health check alerts on a day that reached it.
 */
export const USAGE_NEW_INSTALL_DAILY_CAP = 100;

/**
 * Usage posts written per UTC day across all installs. Invented install IDs
 * can be reused on later days, so this cap is what bounds usage_daily: at
 * most 500 posts x 32 events = 16,000 rows a day, about 11.7 million rows
 * (roughly 3.5 GB at 300 bytes a row) over the 730-day window. The daily
 * usage health check alerts on a day that reached it.
 */
export const USAGE_POST_DAILY_CAP = 500;

/**
 * GET /reports/usage reads per minute, in one bucket for the single client
 * holding USAGE_REPORT_TOKEN (Grafana). Checked only after the token is
 * verified, so callers holding just the app's API key cannot spend it, and
 * outside the shared per-API-key limiter, so dashboards never use /beers
 * capacity. Each IP is still held to PRE_AUTH_RPM.
 */
export const USAGE_REPORT_RATE_LIMIT_RPM = 60;

/** Days a usage report covers when the query gives no `from`. */
export const USAGE_REPORT_DEFAULT_DAYS = 90;

/**
 * POST /usage requests per minute per client IP, in their own bucket
 * outside the shared per-API-key limiter. Every install shares one API key,
 * so a per-key limit would throttle the whole fleet; a normal client sends
 * about one post per session.
 */
export const USAGE_RATE_LIMIT_RPM = 6;

// =============================================================================
// D1 Batching Constants
// =============================================================================

/**
 * Maximum parameters per D1 prepared statement.
 * D1 has a limit of 100, we use 90 for safety margin.
 */
export const D1_MAX_PARAMS_PER_STATEMENT = 90;

/**
 * Maximum statements per D1 batch() call.
 */
export const D1_MAX_STATEMENTS_PER_BATCH = 100;

// =============================================================================
// Cache Constants
// =============================================================================

/**
 * Time-to-live for store taplist cache entries.
 * Cached responses are served for this duration before triggering a fresh
 * upstream fetch. Pull-to-refresh bypasses this via fresh=true.
 */
export const CACHE_TTL_MS = 300_000; // 5 minutes

// =============================================================================
// Inbound JSON Body Limits
// =============================================================================

/**
 * Maximum accepted request body size for POST /beers/sync, in bytes.
 *
 * Derived from a worst-case contract fixture (kept live as a test in
 * test/constants.test.ts, "SYNC_BODY_MAX_BYTES fixture"): 50 beers (the
 * SyncBeersRequestOuterSchema cap), each with a max-length id (50 chars),
 * brew_name (200 chars), brewer (200 chars), and brew_description (2000
 * chars) -- every field filled with a triple-byte UTF-8 character (a BMP
 * CJK code point, outside the surrogate-pair range) to hit the worst-case
 * per-UTF-16-code-unit byte expansion that Zod's `.max()` (which counts
 * UTF-16 code units, not bytes) cannot see. That fixture serializes to
 * 370,461 bytes. 512 KiB (524,288 bytes) leaves roughly 41% operational
 * headroom above the measured worst case.
 */
export const SYNC_BODY_MAX_BYTES = 512 * 1024;

/**
 * Maximum accepted request body size for the smaller body-bearing JSON
 * routes: POST /beers/batch (<= 100 ids, each <= 50 chars), POST
 * /admin/dlq/replay and /admin/dlq/acknowledge (<= 50 / <= 100 numeric D1
 * row IDs plus a handful of scalar fields), and the admin enrichment and
 * cleanup trigger bodies (a handful of scalar flags, no arrays of
 * caller-supplied strings).
 *
 * Derived the same way as SYNC_BODY_MAX_BYTES (fixture kept live in
 * test/constants.test.ts, "SMALL_JSON_BODY_MAX_BYTES fixture"): the worst
 * case among these routes is /beers/batch's 100 ids at the 50-character id
 * bound, using the same triple-byte CJK worst case, which serializes to
 * 15,309 bytes. 64 KiB (65,536 bytes) leaves more than 4x headroom.
 */
export const SMALL_JSON_BODY_MAX_BYTES = 64 * 1024;

// =============================================================================
// Cron Schedule Constants
// =============================================================================

/**
 * Base interval between enrichment cron runs (2 hours).
 */
export const CRON_INTERVAL_MS = 2 * 60 * 60 * 1000;

/**
 * Maximum jitter applied to cron interval (±20 minutes).
 * Actual next-run = now + CRON_INTERVAL_MS + random(-CRON_JITTER_MS, +CRON_JITTER_MS)
 */
export const CRON_JITTER_MS = 20 * 60 * 1000;

/**
 * system_state key for storing the next scheduled cron run time.
 */
export const CRON_SCHEDULE_KEY = 'next_enrichment_cron_at';

/**
 * Operating hours for cron enrichment (Central Time).
 * Cron skips execution outside these hours since the bar is closed
 * and taplist data won't change.
 */
export const CRON_OPERATING_HOUR_START = 12; // noon CT
export const CRON_OPERATING_HOUR_END = 23;   // 11pm CT (last poll ~10:40pm)

// =============================================================================
// AI Cleanup Prompt / Output Bounds (Workers AI, src/queue/cleanup.ts)
// =============================================================================

/**
 * Hard cap on description length before cleanup. Applied regardless of
 * source -- request-schema bounds on
 * brew_description are a client-facing concern (src/schemas/request.ts) and
 * do not constrain descriptions that originate from Flying Saucer. Generous
 * relative to real beer descriptions (a few hundred characters).
 */
export const MAX_DESCRIPTION_LENGTH = 3000;

/**
 * Absolute cap on cleaned output length.
 */
export const MAX_CLEANED_OUTPUT_LENGTH = 3200;

// =============================================================================
// Perplexity API Constants (src/services/perplexity.ts)
// =============================================================================

/**
 * Maximum length accepted for beerName/brewer before they are interpolated
 * into the Perplexity prompt. These fields can originate from
 * `/beers/sync`, which lets a caller with the extractable app key overwrite
 * them on an existing beer ID (see the Cloudflare security review's
 * "trusted-record poisoning" finding). Generous relative to any real beer
 * or brewery name.
 */
export const MAX_PROMPT_FIELD_LENGTH = 300;

/**
 * Perplexity chat-completion responses are short (max_tokens: 100 was
 * requested) — this is a defense-in-depth cap against a compromised or
 * misbehaving upstream returning something far larger than a legitimate
 * response could ever be, applied before JSON.parse.
 */
export const MAX_PERPLEXITY_RESPONSE_BYTES = 32 * 1024;

/**
 * Exa Untappd fallback (src/services/exa.ts). A live crawl can take several
 * seconds. Eight results of at most 1,500 text characters each measured
 * about 16 KB, so the byte cap leaves room without being unbounded.
 */
export const EXA_TIMEOUT_MS = 20_000;
export const MAX_EXA_RESPONSE_BYTES = 256 * 1024;
/** Default daily cap on Exa calls (about $0.007 each); override with EXA_DAILY_LIMIT. */
export const DEFAULT_EXA_DAILY_LIMIT = 50;

// =============================================================================
// DLQ Consumer Constants (src/queue/dlq.ts)
// =============================================================================

/**
 * Matches `max_retries` for both the `beer-enrichment-dlq` and
 * `description-cleanup-dlq` consumers in wrangler.jsonc (test/queue-config.test.ts
 * fails if either changes).
 */
export const DLQ_CONSUMER_MAX_RETRIES = 3;

/**
 * The DLQ consumers have finite retries but no further dead-letter
 * destination, so a message that exhausts retries here was previously
 * discarded silently. `message.attempts` starts at 1 and counts the current
 * delivery; Cloudflare Queues delivers once and then retries up to
 * `max_retries` times, so the final attempt is `max_retries + 1`. On that
 * attempt the terminal failure path logs loudly (for Tail Worker alerting,
 * which already keys off console.error -- see src/index.ts) and acks rather
 * than retrying into a loop the platform will silently end regardless.
 */
export const MAX_DLQ_CONSUMER_ATTEMPTS = DLQ_CONSUMER_MAX_RETRIES + 1;

/**
 * Age at which the cron returns a DLQ replay claim ('replaying') to pending.
 * A replay handles at most 50 entries and finishes in seconds, so a claim this
 * old belongs to a request that failed or died between claiming and
 * releasing. A request that outlives it loses the claim safely: every write it
 * makes is guarded on its claim token (src/handlers/dlq.ts).
 */
export const DLQ_REPLAY_CLAIM_STALE_MS = 10 * 60 * 1000;

// =============================================================================
// Flying Saucer Upstream Bounds (src/schemas/external.ts, src/handlers/beers.ts)
// =============================================================================
//
// Upstream (Flying Saucer, Perplexity) responses are materialized fully
// before schemas/external.ts's schemas run, so the bounds below cap
// *content* shape, not wire bytes. See src/utils/bounded-response.ts for
// the byte-level cap applied before JSON.parse, and
// FLYING_SAUCER_RESPONSE_MAX_BYTES below for the streaming cap applied in
// src/handlers/beers.ts before the upstream body is even fully read.

/**
 * Maximum length for any single known Flying Saucer text field (id,
 * brew_name, brewer, brew_description, container_type). Generous relative
 * to real taplist data (names/descriptions are a few hundred characters at
 * most) but bounds a compromised or misconfigured upstream from smuggling
 * an arbitrarily large string into a field this schema knows about.
 */
export const MAX_FLYING_SAUCER_FIELD_LENGTH = 5000;

/**
 * Ceiling on the number of items accepted from a single Flying Saucer
 * taplist response. Real taplists are at most a few hundred beers; this is
 * a generous safety ceiling, not a realistic count, so it never affects
 * legitimate traffic while still bounding unbounded memory growth from a
 * compromised or misbehaving upstream.
 */
export const MAX_FLYING_SAUCER_RESPONSE_ITEMS = 5000;

/**
 * Ceiling on a single beer record's *serialized* size, including
 * passthrough fields src/schemas/external.ts's FlyingSaucerBeerSchema does
 * not enumerate. See `isFlyingSaucerBeerRecordWithinSizeCap()` in that file
 * for why this cannot live inside the schema itself (`.passthrough()` plus
 * `.extend()` compatibility).
 */
export const MAX_FLYING_SAUCER_RECORD_SERIALIZED_BYTES = 20_000;

/**
 * Byte cap applied to the raw Flying Saucer taplist response body via
 * `readBoundedText()` (src/utils/bounded-response.ts), enforced while
 * streaming and before `JSON.parse` ever runs -- independent of, and much
 * earlier than, the content-shape bounds above.
 *
 * Justified against a measured realistic fixture (see
 * "FLYING_SAUCER_RESPONSE_MAX_BYTES fixture" in test/constants.test.ts):
 * 500 beers (a store's real taplist is "at most a few hundred", per the
 * MAX_FLYING_SAUCER_RESPONSE_ITEMS doc above -- 500 already doubles that),
 * each with every known field (id, brew_name, brewer, brewer_loc,
 * brew_style, brew_container, review_count, review_rating, brew_description,
 * added_date) filled with a realistic-worst-case length using a triple-byte
 * UTF-8 character (matching the SYNC_BODY_MAX_BYTES fixture's methodology),
 * wrapped in the real `[{...meta}, {brewInStock: [...]}]` envelope. That
 * fixture serializes to 1,291,045 bytes. 4 MiB (4,194,304 bytes) leaves
 * roughly 3.2x headroom above the measured realistic-worst-case, while
 * still rejecting a 200 MB (or larger) hostile/compromised-upstream
 * response almost immediately.
 */
export const FLYING_SAUCER_RESPONSE_MAX_BYTES = 4 * 1024 * 1024;

/** Explicit provider unknowns may recover; retry through quota-checked sweeps. */
export const ABV_LOOKUP_MISS_RETRY_MS = 24 * 60 * 60 * 1000;
/** Avoid spending lookup quota on beers no longer present in recent taplists. */
export const ABV_LOOKUP_RECENTLY_SEEN_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Skipped-row recovery scan (src/db/skipRecovery.ts): rows read per keyset
 * page, and the most rows one cron run visits. Production holds about 42
 * skipped rows, so reaching the cap means something is wrong and is alerted.
 */
export const SKIP_RECHECK_PAGE_SIZE = 200;
export const SKIP_RECHECK_MAX_ROWS = 2000;

/**
 * Most edits the cleanup guard accepts from the model in one description.
 * Each edit is individually verified, but a model making many changes is
 * rewriting rather than fixing typos, so larger edit sets fall back.
 */
export const MAX_CLEANUP_GUARD_EDITS = 5;

/**
 * Version of the deterministic cleanup rules, stored with every cleaned
 * description. Bump it whenever cleanup output changes, then run the admin
 * cleanup trigger with mode 'all' to re-clean rows from older versions.
 *
 * 1: mojibake repair before sanitizing
 * 2: unclosed HTML element tags removed; linear-time tag stripping
 */
export const CLEANUP_VERSION = 2;

/**
 * Version of how GET /beers reshapes upstream fields, folded into the taplist
 * ETag. Bump it whenever served names or other upstream fields change shape,
 * so clients' ETags from the previous format stop matching.
 *
 * 1: beer names and brewers repaired with cleanBeerName
 */
export const TAPLIST_FORMAT_VERSION = 1;

/**
 * The last_seen_at throttle's period (plans/enriched-beers-write-paths.md,
 * slice 5): an unchanged sighting whose stored last_seen_at falls in the same
 * period (epoch-aligned, so clock hours) is not written. Because periods are
 * fixed, the count recordSeenBeers logs as `throttle_eligible` while every
 * sighting is still written equals the writes the throttle would skip: a
 * sighting is skipped exactly when an earlier one landed in the same hour.
 */
export const LAST_SEEN_REFRESH_MS = 60 * 60 * 1000;

/**
 * Most usage_daily rows a retention or ratios report may hold in its range.
 * A larger range is refused with usage_report_over_budget. This is the size
 * both reports were benchmarked at (plans/usage-insights.md, Query budget);
 * raise it only after repeating that benchmark at the new size.
 */
export const USAGE_REPORT_ROW_BUDGET = 50_000;

/** The daily usage health check warns when the default report range holds this share of the row budget. */
export const USAGE_REPORT_ROW_BUDGET_WARN_SHARE = 0.8;

/**
 * App versions that get their own rows in the ratios report: the ones with
 * the most distinct installs in the range. app_version is client-chosen, so
 * without a bound one day of posts could ask for 500 scopes.
 */
export const USAGE_RATIO_VERSION_SCOPES = 10;
