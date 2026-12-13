# API Endpoints Reference

## Authentication

Send `X-API-Key` on every request except `GET /health` and `GET /livez`, which
need no credentials. Admin endpoints (`/admin/*`) need `X-API-Key` **and** the
admin secret in an `X-Admin-Secret` header; a missing or wrong secret is a 403.
`GET /reports/usage` also needs `Authorization: Bearer <USAGE_REPORT_TOKEN>`.

```bash
curl -H "X-API-Key: $API_KEY" "https://api.ufobeer.app/beers?sid=13879"
```

### Enrichment source negotiation (`X-Enrichment-Sources`)

`enrichment_source` is always one of `description`, `description-fallback`,
`perplexity`, `manual` or `null`, unless the client asks for more. A newer stored
source such as `exa` is sent only to a client that lists it, for example
`X-Enrichment-Sources: exa`. Every other client gets `null` for that beer, with
`enriched_abv` and `enrichment_confidence` unchanged.

- The header is comma-separated, case-insensitive and capped at 256 characters
  and eight sources. Malformed tokens are ignored.
- `GET /beers` gives each accepted-source set its own `ETag`; headerless ETags
  are unchanged. `GET /beers` and `POST /beers/batch` send
  `Vary: X-Enrichment-Sources`.
- The cache stores the real source. Labels are chosen per response
  (`src/utils/enrichmentSource.ts`).

---

## Public Endpoints

### GET /beers

Fetch beers from Flying Saucer with enrichment data.

**Query Parameters:**
- `sid` (required) - Flying Saucer store ID. Must be an enabled store
  (`ENABLED_STORE_IDS` in `src/config.ts`: `13879` Sugar Land, `13888`
  Charlotte). A missing or empty `sid` returns 400
  `Missing required parameter: sid`; any other unsupported ID returns 400
  `Invalid store ID`.

**Response:**
```json
{
  "beers": [
    {
      "id": "12345",
      "brew_name": "Hazy IPA",
      "brewer": "Local Brewery",
      "brew_description": "A juicy, hazy IPA with notes of citrus...",
      "enriched_abv": 6.5,
      "enrichment_confidence": 0.9,
      "enrichment_source": "description",
      "is_description_cleaned": true
    }
  ],
  "storeId": "13879",
  "requestId": "…",
  "source": "live",
  "cached_at": "2026-11-29T20:00:00.000Z"
}
```

### POST /beers/batch

Batch lookup enrichment data for multiple beers.

**Request Body:** (at most 100 ids, `BATCH_MAX_IDS`; more is a 400, not truncated)
```json
{
  "ids": ["12345", "12346"]
}
```

**Response:** `enrichments` is keyed by the ids found; `missing` lists the rest.
Shared `X-Enrichment-Sources` rules apply to `enrichment_source`.
```json
{
  "enrichments": {
    "12345": {
      "enriched_abv": 6.5,
      "enrichment_confidence": 0.9,
      "enrichment_source": "perplexity",
      "is_verified": false,
      "brew_description": "A juicy, hazy IPA with notes of citrus...",
      "has_cleaned_description": true
    }
  },
  "missing": ["12346"],
  "requested_count": 2,
  "truncated": false,
  "requestId": "…"
}
```

### POST /beers/sync

Records beers the mobile client saw that the API may not know yet (found via
`POST /beers/batch`). Each item is validated on its own; invalid items are
reported in `errors` and the rest are still written. Repeated ids collapse to
the last valid item, but every valid item counts toward `synced` unless its
beer's write failed.

- A **changed description** (text differs from the stored original) replaces
  the original and its hash together, clears the cleaned text, resets an
  unverified row to `pending`, and queues cleanup. It is written only if the
  row still holds the description this request read; otherwise it changes
  nothing and queues nothing.
- An **unchanged, empty or omitted description** updates the name, brewer
  and `last_seen_at`, never the stored text. A blocklisted, unverified
  pending row with no ABV is also marked `skipped`.
- Any sighting of a row whose stored description is still uncleaned
  re-queues it for cleanup when the stored queue timestamp is absent or more
  than 24 hours old, first storing the hash of the stored text if the stored
  hash is missing or wrong. This is not a strict once-per-day guarantee:
  concurrent sightings or a failed mark can queue it twice.
- An omitted brewer keeps the stored one.

**Request Body:** (at most 50 beers, `SYNC_CONSTANTS.MAX_BATCH_SIZE`)
```json
{
  "beers": [
    { "id": "21720679", "brew_name": "Leo Carillo", "brewer": "Great Heights", "brew_description": "A crisp lager" }
  ]
}
```

**Response:**
```json
{
  "synced": 1,
  "queued_for_cleanup": 1,
  "requestId": "…"
}
```

### GET /reports/usage

Aggregate usage for the Grafana dashboard (`plans/usage-dashboards.md`).
Needs `X-API-Key` and `Authorization: Bearer <USAGE_REPORT_TOKEN>`; the token
is accepted nowhere else and `ADMIN_SECRET` is not accepted here.

**Query:** `view` is `daily`, `events`, `adoption`, `breakdown`, `retention`
or `ratios`. `from` and
`to` are inclusive UTC days, given as `YYYY-MM-DD` or as epoch milliseconds
(Grafana's `${__from}` and `${__to}`), which become their UTC day on the
server so the caller's timezone can't shift the range. `from` defaults to 89
days before today and must be on or after today minus 730 days; `to` defaults
to today and can't be later; `from` can't be after `to`.

**Views** (definitions: `plans/usage-dashboards.md`, Read endpoint):

| View | One row per | Fields |
|---|---|---|
| `daily` | day in the range, including days with nothing | `day, active_installs, new_installs, sessions, posts, duplicates, dropped_post_cap, dropped_new_install, dropped_all_events, dropped_events` |
| `events` | day and event used | `day, event, count, installs` |
| `adoption` | event used in the range | `event, installs_using, active_installs, share, avg_per_session` |
| `breakdown` | day and dimension value | `day, dimension, value, active_installs` |
| `retention` | cohort week and completed 7-day period since each install's first report | `cohort_week, weeks_since, cohort_installs, eligible_installs, retained_installs, share` |
| `ratios` | named ratio and scope (`all`, plus the ten app versions with the most installs) | `ratio, scope, numerator, denominator, value, installs, installs_with_numerator` |

In `daily`, `posts` is `null` before 2026-11-10 and the drop counters are
`null` before 2026-11-12, the days each began. `avg_per_session` is `null`
when the installs using an event reported no sessions. In `breakdown`, an
install that changed value during a day counts under each value.

`retention` and `ratios` are defined in `plans/usage-insights.md` (Parts A
and B). In `retention`, a period appears only once it is complete, so a
cohort with no complete first week has no rows. In `ratios`, every ratio is
returned for every scope; `value` is `null` when the denominator is 0, and
only `ai_fallback_share_of_published` is bounded at 1. `breakdown`, `retention`
and `ratios` are refused when the range holds more than 50,000 `usage_daily`
rows (`USAGE_REPORT_ROW_BUDGET`); `daily`, `events` and `adoption` have no row
budget.

Timed against production on 2026-12-06 (18 installs, a 30-day range), three
requests per view, from a browser through Grafana's data source proxy, so
each figure includes Grafana's own hop:

| View | Round trip |
|---|---|
| `daily` | 288–340 ms |
| `events` | 283–346 ms |
| `adoption` | 284–341 ms |
| `breakdown` | 307–321 ms |
| `retention` | 296–346 ms |
| `ratios` | 296–324 ms |

At this size the views can't be told apart; the time is mostly the two
network hops. The 50,000-row figures are in `plans/usage-insights.md`
(Measured).

**Responses:** `200` with a JSON array of flat rows and `Cache-Control:
no-store`; `400` with
`{"error": "Invalid report query", "detail": ...}`, or for `breakdown`, `retention` and
`ratios` over the row budget
`{"error": "Usage report over budget", "code": "usage_report_over_budget", "detail": ...}`
(narrow `from` and `to`; each refusal is logged with `console.error`); `401` without a valid
API key or report token; `429` over the report limit.

The token is in the macOS login Keychain on Pete's Mac:
`security find-generic-password -s ufobeer-usage-report-token -w`.

**Grafana** (`plans/usage-dashboards.md`, slice 5). Stack
`largefireplace1608.grafana.net`, set up 2026-11-11:

1. Data source **ufobeer usage reports** (Infinity): base URL
   `https://api.ufobeer.app/reports/usage`; custom headers `X-API-Key` (the
   app's key) and `Authorization` (`Bearer <token>`); allowed hosts
   `https://api.ufobeer.app`. Infinity's health check does not call the API,
   so a wrong header still "succeeds"; check a panel instead.
2. Dashboard: import `dashboards/usage.json` and pick that data source for
   `DS_UFOBEER`. Panels use the backend (JSONata) parser, which alerting needs.
3. **Bot Fight Mode is off for the `ufobeer.app` zone** (turned off
   2026-11-11). It answered Grafana's requests (Amazon ASN, Go HTTP client)
   with a managed challenge, so Grafana saw 403 and nothing reached the
   Worker; on the Free plan it can't be skipped for one path. The same
   setting caused the edge 403 on `OPTIONS` noted in `plans/remove-cors.md`.
   Turning it back on breaks the dashboard and its alerts. Diagnose with
   Security Events (`firewallEventsAdaptive`, `source: botFight`) and
   `audit_log` rows with user agent `Go-http-client`.
4. When a value field is filled, keep the browser's password manager out of
   it: these are password-type inputs, and autofill puts a saved password in
   the header (seen as `Invalid API key` or `Invalid report token` in
   `audit_log`).
5. Alerts: `dashboards/usage-alerts.json` is the rule group
   `beerselector-usage` (folder `BeerSelector`, evaluated hourly), with five
   rules. Each query returns the last two complete UTC days. No reports
   fires when `posts` is below 1 on both (reducer `max`; one empty day is
   normal at beta volume; no data or a query error also alerts). Each drop
   counter has its own rule on the last complete day (reducer `last`, above
   0; no data is OK, because counters are `null` before 2026-11-12). One rule per
   counter because Infinity returns a wide frame's numbers as unlabeled
   series, which Grafana alerting can't tell apart. Rules notify contact
   point **BeerSelector usage email**. On this plan an email contact point
   only accepts addresses of org members.
   To apply the file, use a Grafana service-account token (Editor role,
   in the Keychain: `security find-generic-password -s ufobeer-grafana-token -w`),
   replace `${DS_UFOBEER}` with the data source UID (`bg3xurzq82waod`) and
   `PUT /api/v1/provisioning/folder/beerselector/rule-groups/beerselector-usage`
   with header `X-Disable-Provenance: true` (keeps the rules editable in the
   UI), adding `folderUID` and `ruleGroup` to each rule. Test a rule with
   `POST /api/v1/eval` and its `data`: set up 2026-11-11, each rule was
   normal (or no data) as saved and firing with its threshold tripped.
   Re-applied 2026-11-28 for the two-day no-reports rule (#102); evaluated
   normal (`posts` 12 and 4 on 2026-11-26 and 27).

### POST /usage

Daily per-install feature counts from BeerSelector (beta usage telemetry).
Counts are **unverified**: the API key ships in the app and install IDs are
client-chosen, so use them for trends and ratios, not exact figures. Design:
`plans/usage-telemetry.md`; operations and queries: `.claude/usage-telemetry.md`.

**Request Body:**
```json
{
  "install_id": "3f2b8c1e-5d4a-4e7b-9c0f-1a2b3c4d5e6f",
  "batch_id": "9a8b7c6d-1e2f-4a3b-8c4d-5e6f7a8b9c0d",
  "app_version": "2.4.0",
  "ai_status": "apple_intelligence",
  "os_major": 26,
  "events": [
    { "name": "suggestions_opened", "count": 3 },
    { "name": "fallback_deadline_expired", "count": 1 }
  ]
}
```

- `install_id`, `batch_id`: UUIDs (lower-cased on receipt). A repeated
  `(install_id, batch_id)` is ignored, so the client resends a batch with the
  same `batch_id` until it gets a 204.
- `app_version`: `^\d{1,2}\.\d{1,3}\.\d{1,3}$`. `os_major`: integer 13–99.
- `ai_status`: any string; unknown values are stored as `other`.
- `events`: at most 40 items. Each item needs a known `name` (the
  `USAGE_EVENTS` list in `src/schemas/request.ts`) and an integer `count`
  of 1–500. Bad items are dropped, not rejected. Repeated names are summed
  and clamped to 500.

**Response:** `204` with no body in every accepted case: counted, duplicate
batch, `USAGE_ENABLED` not `"true"`, every event dropped, or a daily growth
budget spent. A 204 tells the client to delete the batch.

| Status | When |
|---|---|
| `400` | Malformed JSON or a bad envelope field |
| `413` / `415` | Body over 64 KiB, or not `application/json` |
| `429` | More than 6 posts a minute from one IP |
| `500` / `503` | Write failed, or the rate limiter is unavailable (client resends later) |

### GET /health

Health check with quota status. No credentials needed; it is still covered by
the 30/min pre-auth per-IP limit. `GET /livez` is a cheaper probe that skips the
health queries and returns `{"status": "ok"}`, but it still runs behind the same
D1-backed pre-auth limiter, so during a D1 outage either endpoint can return the
limiter's `503`.

**Response:** `200`, or `503` with
`{"status": "error", "database": "disconnected", "error": "Database connection failed"}`
when D1 is unreachable.
```json
{
  "status": "ok",
  "database": "connected",
  "enrichment": {
    "enabled": true,
    "daily": { "used": 45, "limit": 500, "remaining": 455 },
    "monthly": { "used": 1200, "limit": 2000, "remaining": 800 }
  }
}
```

---

## Admin Endpoints

All admin endpoints need `X-API-Key` and `X-Admin-Secret` (403 without a valid secret).

### POST /admin/enrich/trigger

Manually trigger enrichment processing for beers missing ABV.

JSON body (optional, may be empty; unknown fields are a 400):
- `limit` (optional) - Max beers to queue, 1-100 (default: 50)
- `exclude_failures` (optional) - Skip beers with a pending DLQ entry (default: false)
- `dry_run` (optional) - Run the quota checks and selection, report the number of beers
  that would be queued in `beers_queued`, and change nothing: no row is
  claimed or marked skipped and nothing is sent. The audit log records it as
  `attempted` (default: false)

**Response:** `skip_reason` appears only when nothing was queued for that reason:
`kill_switch`, `daily_limit`, `monthly_limit` or `no_eligible_beers`.
```json
{
  "success": true,
  "requestId": "…",
  "data": {
    "beers_queued": 25,
    "quota": {
      "daily": { "used": 45, "limit": 500, "remaining": 455 },
      "monthly": { "used": 1200, "limit": 2000, "remaining": 800 }
    },
    "enabled": true,
    "filters": { "exclude_failures": false },
    "dry_run": false
  }
}
```

### POST /admin/cleanup/trigger

Trigger description cleanup. One run every 5 minutes (dry runs are exempt). A run claims the window in one conditional `system_state` write just before it queues anything, so concurrent triggers cannot both run; a preview, a dry run, or a run that finds nothing to clean does not start it. A refused run gets 429 `OPERATION_IN_PROGRESS` with a `Retry-After` header and `error.retry_after_seconds`.

**JSON Body:**
- `mode` (required) - `missing`: beers never cleaned and not yet queued. `all`: beers with a nonempty original description whose cleanup version is NULL (legacy cleanup, or never cleaned) or older than `CLEANUP_VERSION`. Any current cleaned text keeps being served until the re-clean rewrites it.
- `limit` (optional) - Max beers per run, 1-500 (default: 500). Repeat `all` runs to work through the rest; re-cleaned beers stop matching.
- `dry_run` (optional) - Report counts without queueing
- `confirm` (required for `all` unless `dry_run`) - Without it, `all` returns `CONFIRMATION_REQUIRED` with `preview.beers_would_reset`

**Response:**
```json
{
  "success": true,
  "data": {
    "operation_id": "cleanup-trigger-1761750000000",
    "beers_queued": 500,
    "beers_reset": 500,
    "beers_remaining": 848,
    "mode": "all",
    "dry_run": false
  },
  "requestId": "..."
}
```

To re-clean every description after changing cleanup rules: bump `CLEANUP_VERSION` in `src/constants.ts`, deploy, then repeat `{"mode": "all", "confirm": true}` until `beers_remaining` is 0.

### GET /admin/dlq

List dead letter queue messages.

**Query Parameters:**
- `status` (optional) - `pending` (default), `replaying`, `replayed`, `acknowledged` or `all`
- `beer_id` (optional) - Only entries for this beer
- `limit` (optional) - Max messages, 1-100 (default: 50)
- `cursor` (optional) - `next_cursor` from the previous page
- `include_raw` (optional) - `true` adds each entry's `raw_message`

**Response:**
```json
{
  "success": true,
  "requestId": "…",
  "data": {
    "messages": [
      {
        "id": 1,
        "message_id": "abc123",
        "beer_id": "12345",
        "beer_name": "Failed Beer",
        "brewer": "Local Brewery",
        "failed_at": 1704067200000,
        "failure_count": 3,
        "failure_reason": "Perplexity API timeout",
        "source_queue": "beer-enrichment-dlq",
        "status": "pending",
        "replay_count": 0,
        "replayed_at": null,
        "acknowledged_at": null
      }
    ],
    "total_count": 15,
    "limit": 50,
    "next_cursor": null,
    "has_more": false
  }
}
```

### GET /admin/dlq/stats

Get DLQ statistics.

**Response:**
```json
{
  "success": true,
  "requestId": "…",
  "data": {
    "by_status": { "pending": 10, "replaying": 0, "replayed": 3, "acknowledged": 2 },
    "oldest_pending_age_hours": 4.5,
    "top_failing_brewers": [{ "brewer": "Local Brewery", "count": 3 }],
    "repeat_failures": [{ "beer_id": "12345", "beer_name": "Failed Beer", "replay_count": 2 }],
    "last_24h": { "replayed_24h": 1, "acknowledged_24h": 0, "new_failures_24h": 10 }
  }
}
```

### POST /admin/dlq/replay

Replay failed messages to the queue each one failed on (enrichment or cleanup).
An enrichment entry for a hand-verified beer (`is_verified = 1`) is not
replayed: its DLQ id is listed in `skipped_verified` and the entry stays
`pending`, so it can be replayed once a human clears the flag. An enrichment
entry whose beer already has an ABV or is `skipped` is not re-sent either (that
would pay for the lookup again): it is listed in `skipped_resolved` and stays
`pending` for you to acknowledge.

A replay claims its entries (`replaying`) under a lease: a random token and the
claim time. Every write it makes is guarded on that token. If a replay fails
before releasing its claim, the cron returns the entry to `pending` once the
claim is 10 minutes old (`DLQ_REPLAY_CLAIM_STALE_MS`), within 30 minutes; the
entry is not re-sent until you replay it again.

**Request Body:** (`ids` are DLQ row ids, at most 50; `delay_seconds` optional)
```json
{
  "ids": [12, 13, 14]
}
```

**Response:**
```json
{
  "success": true,
  "requestId": "…",
  "data": {
    "requested_count": 3,
    "claimed_count": 3,
    "replayed_count": 2,
    "failed_count": 0,
    "skipped_verified": [14],
    "skipped_resolved": [],
    "queued_to": "beer-enrichment",
    "queued_counts": { "enrichment": 2, "cleanup": 0 }
  }
}
```

### POST /admin/dlq/acknowledge

Acknowledge (dismiss) pending messages without replaying them. Only
`pending` entries change. `failed_count` is `requested_count` minus
`acknowledged_count`: ids that were not found or not pending, and repeats of an
id in the request (`[1, 1]` for one pending entry gives `acknowledged_count: 1`,
`failed_count: 1`).

**Request Body:** (`ids` are DLQ row ids, at most 100)
```json
{
  "ids": [12, 13]
}
```

**Response:**
```json
{
  "success": true,
  "requestId": "…",
  "data": {
    "acknowledged_count": 2,
    "requested_count": 2,
    "failed_count": 0
  }
}
```

---

## Error Responses

Public endpoints return a flat JSON error with `error` and, usually, `requestId`:

```json
{
  "error": "Rate limit exceeded",
  "requestId": "…"
}
```

Admin handlers mostly use a nested shape:

```json
{
  "success": false,
  "error": { "message": "Failed to retrieve DLQ messages", "code": "DB_ERROR" },
  "requestId": "…"
}
```

A failed admin authentication (status 403) is flat. Body problems depend on
where they fail:

- **Shared body reader** (`src/utils/body.ts`), used by `POST /beers/batch`,
  `POST /beers/sync`, `POST /usage` and every admin endpoint that takes a body.
  Its errors are always nested and carry `error.code`: `415`
  `UNSUPPORTED_MEDIA_TYPE` (`Content-Type` is not `application/json`), `413`
  `PAYLOAD_TOO_LARGE` (declared or streamed size over the limit) and `400`
  `INVALID_JSON` (empty, unreadable or malformed body). Malformed JSON is
  therefore nested on all of those routes. `POST /admin/enrich/trigger` alone
  treats a completely empty body as "no options" instead of `INVALID_JSON`.
  ```json
  {
    "success": false,
    "error": { "message": "Request body is not valid JSON", "code": "INVALID_JSON" },
    "requestId": "…"
  }
  ```
- **Schema failures after the body parsed** keep each route's own shape. Flat:
  `POST /beers/batch` (`{"error": "ids array required"}`), `POST /beers/sync`
  (`{"error": "beers array required"}`), `POST /usage`
  (`{"error": "Invalid usage report"}`) and `POST /admin/enrich/trigger`
  (`{"error": "Invalid request body"}`, for example for `{"limit": 0}`), each
  with `requestId`. Nested: `POST /admin/cleanup/trigger`, and
  `POST /admin/dlq/replay` and `/acknowledge` (`INVALID_REQUEST`), as is a bad
  `cursor` on `GET /admin/dlq`. One exception: an empty JSON array (`[]`) sent
  to `POST /admin/enrich/trigger` currently returns a nested 500
  `TRIGGER_ERROR` instead of the flat 400.

Check the `error` field's type before reading it.

### Common Status Codes
- `400` - Bad request (missing params, invalid input)
- `401` - Unauthorized (missing or invalid API key)
- `403` - Forbidden (missing or wrong `X-Admin-Secret` on admin endpoints; `fresh=true` on `GET /beers` without admin credentials)
- `429` - Rate limit exceeded
- `500` - Internal server error
- `503` - Temporarily unavailable (D1 or the rate limiter failed; retry later)

---

## Rate Limiting

- 60 requests per minute per client
- Tracked by API key hash (or IP if no key)
- `POST /usage` is outside that bucket: 6 per minute per IP, under its own
  `usage:{ip}` key. Every install shares one API key, so the per-key bucket
  is fleet-wide and telemetry must not spend it. The 30/min pre-auth per-IP
  limit still covers every route, `/usage` included.
- `GET /reports/usage` is outside it too: 60 per minute in one `reports:usage`
  bucket, checked only after the report token, so the app's API key alone
  can't spend it.
- `POST /beers/sync` has its own 10 per minute bucket
- Returns `429` with `Retry-After` header when exceeded
- Enrichment quota (not the request limit) is in the `/health` response
