# Usage telemetry: queries and monitoring

`POST /usage` stores daily per-install feature counts from BeerSelector.
Design and rationale: [`plans/usage-telemetry.md`](../plans/usage-telemetry.md).
Wire format: [`.claude/api-endpoints.md`](api-endpoints.md#post-usage).

**Counts are unverified.** The API key ships inside the app and install IDs
are client-chosen, so anyone can post invented counts. Use the data for
diagnostics, trends and ratios across real installs, not exact figures.

## What is stored

| Table | One row per | Kept |
|---|---|---|
| `usage_daily` | (UTC day received, install, event, `app_version`, `ai_status`, `os_major`) with a summed `count` | 730 days after the day received |
| `usage_installs` | install ID, with `first_seen_day` and `last_seen_day` | 730 days after last seen |
| `usage_batches` | (install, batch) already counted, for deduplication | 8 days |
| `usage_ingest_daily` | UTC day, with posts counted that day (the post budget and posts history) | 730 days |

`day` is the UTC day the server **received** the counts, not when they
happened. An install that was offline uploads old counts on the day it
reconnects, so daily figures are receipt-day totals.

## Running a query

Every query below is read-only. Run it against production with:

```bash
npx wrangler d1 execute beer-db --remote --command "<query>"
```

Add `--json` for machine-readable output. Replace `<install-id>` with a
lower-case UUID.

"Last 30 days" below means 30 receipt days including today:
`day >= date('now', '-29 days')`. Today's figures are partial until the
UTC day ends; add `AND day < date('now')` for completed days only.

## Example questions

### One install's profile over 30 days

"41 sessions, 88 list views, 23 check-ins queued, 2 rewards queued, 17
suggestion opens":

```sql
SELECT event, SUM(count) AS total
FROM usage_daily
WHERE install_id = '<install-id>' AND day >= date('now', '-29 days')
GROUP BY event
ORDER BY total DESC;
```

### Where to focus

For each event: how many of the installs active in the last 30 days used
it at least once, and how often per session among those that did.

```sql
WITH recent AS (
  SELECT * FROM usage_daily WHERE day >= date('now', '-29 days')
),
active AS (SELECT COUNT(DISTINCT install_id) AS installs FROM recent),
sessions AS (
  SELECT install_id, SUM(count) AS sessions
  FROM recent WHERE event = 'session_started' GROUP BY install_id
),
per_install AS (
  SELECT install_id, event, SUM(count) AS uses
  FROM recent GROUP BY install_id, event
)
SELECT p.event,
       COUNT(*) AS installs_using,
       ROUND(100.0 * COUNT(*) / (SELECT installs FROM active), 1) AS pct_of_active,
       ROUND(1.0 * SUM(p.uses) / NULLIF(SUM(COALESCE(s.sessions, 0)), 0), 2) AS per_session
FROM per_install p
LEFT JOIN sessions s USING (install_id)
GROUP BY p.event
ORDER BY pct_of_active DESC;
```

### Heavy users ("whales") vs typical users

Installs bucketed by sessions over 30 days, with each bucket's feature mix
as uses per install. Tune the bucket edges once real data arrives.

```sql
WITH recent AS (
  SELECT * FROM usage_daily WHERE day >= date('now', '-29 days')
),
buckets AS (
  SELECT install_id,
         CASE
           WHEN SUM(CASE WHEN event = 'session_started' THEN count ELSE 0 END) >= 20 THEN '1 whale (20+ sessions)'
           WHEN SUM(CASE WHEN event = 'session_started' THEN count ELSE 0 END) >= 5 THEN '2 regular (5-19)'
           ELSE '3 light (0-4)'
         END AS bucket
  FROM recent GROUP BY install_id
),
bucket_sizes AS (SELECT bucket, COUNT(*) AS installs FROM buckets GROUP BY bucket)
SELECT b.bucket, z.installs, r.event,
       ROUND(1.0 * SUM(r.count) / z.installs, 1) AS uses_per_install
FROM recent r
JOIN buckets b USING (install_id)
JOIN bucket_sizes z USING (bucket)
GROUP BY b.bucket, r.event
ORDER BY b.bucket, uses_per_install DESC;
```

### Apple Intelligence fallback rate per install

Attempts are Apple Intelligence results plus fallbacks. A device that uses
local matching from the start (any `ai_status` other than
`apple_intelligence`) is not a fallback, so it has no attempts and is left
out.

```sql
WITH per_install AS (
  SELECT install_id, ai_status,
         SUM(CASE WHEN event LIKE 'fallback\_%' ESCAPE '\' THEN count ELSE 0 END) AS fallbacks,
         SUM(CASE WHEN (event = 'apple_intelligence_used' OR event LIKE 'fallback\_%' ESCAPE '\') THEN count ELSE 0 END) AS attempts
  FROM usage_daily
  WHERE day >= date('now', '-29 days')
  GROUP BY install_id, ai_status
)
SELECT install_id, ai_status, fallbacks, attempts,
       ROUND(100.0 * fallbacks / attempts, 1) AS fallback_pct
FROM per_install
WHERE attempts > 0
ORDER BY fallback_pct DESC, attempts DESC;
```

The pooled rate for each `ai_status` hides an install that always falls
back behind installs that rarely do, so read it next to the per-install
rates:

```sql
SELECT ai_status,
       COUNT(DISTINCT install_id) AS installs,
       SUM(CASE WHEN event LIKE 'fallback\_%' ESCAPE '\' THEN count ELSE 0 END) AS fallbacks,
       ROUND(100.0 * SUM(CASE WHEN event LIKE 'fallback\_%' ESCAPE '\' THEN count ELSE 0 END)
             / NULLIF(SUM(CASE WHEN (event = 'apple_intelligence_used' OR event LIKE 'fallback\_%' ESCAPE '\') THEN count ELSE 0 END), 0), 1) AS fallback_pct
FROM usage_daily
WHERE day >= date('now', '-29 days')
GROUP BY ai_status
ORDER BY fallbacks DESC;
```

For the split by failure reason, group by `event` with
`WHERE event LIKE 'fallback\_%' ESCAPE '\'` instead.

### Installs reporting per day

```sql
SELECT day, COUNT(DISTINCT install_id) AS installs
FROM usage_daily
GROUP BY day
ORDER BY day DESC
LIMIT 30;
```

### One install's events by day and app version (diagnostics)

When a user reports a problem and shares the install ID from the app:

```sql
SELECT day, app_version, ai_status, os_major, event, count
FROM usage_daily
WHERE install_id = '<install-id>'
ORDER BY day DESC, app_version, event;
```

## Monitoring

### Daily health check and alerts

On the first cron tick of 17:00 UTC, `runUsageHealthCheck`
(`src/db/usage.ts`) logs a `usage_health` line with the `usage_daily` row
count and, for each usage table, how long its oldest expired row has been
waiting for cleanup (`overdueMs`). It raises an alert with `console.error`,
which the `ufobeer-error-alerts` tail worker emails, when:

- `usage_daily` has more than `USAGE_DAILY_ROW_ALERT` rows (1,000,000,
  about 300 MB at a measured worst case of 300 bytes a row including both
  indexes). 100 installs a day over the 730-day window reach about 511,000
  rows, so beta traffic stays under it. A flood of invented installs at the
  post cap (16,000 rows a day with 32 events) crosses it in about 63 days.
- The previous UTC day reached the post cap (`usage_ingest_daily.posts` at
  `USAGE_POST_DAILY_CAP`, 500) or the new-install cap (installs whose
  `first_seen_day` is that day at `USAGE_NEW_INSTALL_DAILY_CAP`, 100). It
  fires on reaching a cap exactly, even if no further post arrived to be
  dropped, so it means a cap was reached, not that anything was lost. Posts
  over a cap still get a 204 and log at info level; the per-reason drop
  counters under "Posts not counted" show whether any were dropped.
- The default 90-day report range holds at least 80% of the report row
  budget (40,000 of 50,000 `usage_daily` rows). Above the budget the
  `retention` and `ratios` views are refused; see "Retention and ratios"
  below.
- A table's oldest expired row is more than a day overdue
  (`USAGE_REAP_BACKLOG_ALERT_MS`), so cleanup is falling behind ingest. The
  reapers delete 5,000 rows per table per 20-minute tick, several times the
  worst-case ingest, so a backlog points at failing reaps (look for
  `[cron] <table> reap failed` errors) rather than volume.

To see the same figures by hand:

```sql
SELECT
  (SELECT COUNT(*) FROM usage_daily) AS daily_rows,
  (SELECT COUNT(*) FROM usage_daily WHERE day >= date('now', '-89 days')) AS report_range_rows,
  (SELECT MIN(day) FROM usage_daily) AS daily_oldest,
  (SELECT COUNT(*) FROM usage_installs) AS installs,
  (SELECT MIN(last_seen_day) FROM usage_installs) AS installs_oldest_last_seen,
  (SELECT datetime(MIN(received_at) / 1000, 'unixepoch') FROM usage_batches) AS batches_oldest,
  (SELECT MIN(day) FROM usage_ingest_daily) AS ingest_oldest;
```

### Posts not counted (drop reasons)

Since 2026-11-12 (`USAGE_DROP_COUNTERS_SINCE`) the same drops are also
counted in D1, per UTC day, on `usage_ingest_daily`. `duplicates`,
`dropped_post_cap`, `dropped_new_install` and `dropped_all_events` count
reports; `dropped_events` counts event entries dropped from reports whose
other events were stored. Each stops at 10,000 a day
(`USAGE_DROP_COUNTER_DAILY_CEILING`), so that value means "at least":

```sql
SELECT day, posts, duplicates, dropped_post_cap, dropped_new_install,
       dropped_all_events, dropped_events
FROM usage_ingest_daily ORDER BY day DESC LIMIT 30;
```

Every write's outcome goes to the `beer_enrichment_metrics` Analytics
Engine dataset with `blob7 = 'usage_ingest'` and the outcome in `blob5`:
`admitted`, `duplicate`, `daily_post_cap`, `new_install_cap`, or
`all_dropped` (a parsed report with no event this worker accepts; only its
drop counter is written). Steady
`duplicate`s are normal (lost responses resent). Any `daily_post_cap` or
`new_install_cap` means posts were dropped: an invented-install flood, or
real growth past the budgets in `src/constants.ts`.

Query it through the Analytics Engine SQL API with an API token that has
**Account Analytics: Read**:

```bash
curl -s "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/analytics_engine/sql" \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  --data "SELECT blob5 AS outcome, SUM(_sample_interval) AS posts
          FROM beer_enrichment_metrics
          WHERE blob7 = 'usage_ingest' AND timestamp > NOW() - INTERVAL '7' DAY
          GROUP BY outcome
          ORDER BY posts DESC"
```

`double2` on the same rows is the number of event items dropped by the
parser (unknown names or bad counts), for every parsed report including
`all_dropped` ones. A rise after an app release, or any `all_dropped`
posts, usually means the app sends an event this worker does not know yet.
Requests rejected before parsing (400, 413, 415, 429) are not in this
metric; they appear in `audit_log` and the request analytics.

### Switching ingestion off

Set `USAGE_ENABLED` to anything but `"true"` in `wrangler.jsonc` `vars`
and deploy. `/usage` then answers 204 without writing, so clients delete
their batches and do not pile up retries. Retention and the health check
keep running.

## Retention and ratios (`/reports/usage`)

Two report views added by `plans/usage-insights.md`; the definitions and
their limits are there (Parts A and B, and "What these numbers can and
can't say").

- `view=retention`: for installs first seen in the range, how many reported
  again in each 7-day period after their own first day. A period shows only
  once it is complete. It is "reported again", not "visited again": days are
  receipt days, and a reinstall is a new install.
- `view=ratios`: named ratios of received totals, for `all` and for the ten
  app versions with the most installs. Each is a pooled rate over the
  range, so only `ai_fallback_share_of_published` is bounded at 1. The five
  ratios over `session_tracked` and `checkin_tracked` stay at 0 with a
  `null` value until an app build sends those events.

### Reading the retention table

Read along one cohort's rows, top to bottom, not one cell.

- **Week 0 is always 100%.** It contains the first report. What varies is
  how many installs are eligible yet: `eligible_installs` below
  `cohort_installs` means part of the cohort hasn't finished that period.
  A period counts as finished through the earlier of the range's end and
  yesterday (UTC), so a historical range stops at its own end date.
- **From week 1, 0% is a real answer:** every eligible install had the whole
  period and none reported. A period nobody has finished has no row.
- **A low week 1 with steadier later weeks is normal.** Saucer visits are
  often less than weekly.
- **Small cohorts jump.** The share is `retained_installs /
  eligible_installs`. With 8 eligible installs, one more retained install
  moves it 12.5 points; with 4 eligible out of a cohort of 8, 25 points.
  Read the two counts before the percentage.
- **Edges are partial.** A range that starts or ends mid-week cuts installs
  out of the first or last cohort.

Days are the days the server received a report, so the table can be wrong
in either direction:

- **A late first report** moves the install's first day, and with it every
  one of its 7-day periods. It changes the cohort only if the delay crosses
  a Monday (UTC).
- **A long offline stretch** delivers several weeks of use in one later
  period: the weeks in between look empty and that one looks active.
- **A lost report hides a return only if it was the install's only report
  in that period.** Reports are lost in several ways: a frozen batch that
  expires on the device (7 days after freezing), which no drop counter
  records; a post refused by the daily post cap; a report whose events were
  all dropped; and anything sent while ingestion was switched off, which
  leaves a gap across every cohort at once. The new-install cap refuses only IDs
  the server hasn't seen, so it keeps an install out of a cohort that day;
  it doesn't hide a known install's return.
- **A reinstall** is one install that never returns plus one new install.
  So is an install that reports again after its row was deleted, which
  happens only once it has been silent for 2 years; a return before that
  stays in its original cohort.
- **Invented install IDs** used once look like installs that reported once
  and left. Reused on later days, they look like installs that came back.

### Reading each ratio

Every ratio compares two totals received in the range. The two sides are
summed separately, so a ratio does not say that one event followed another:
one install that only opened Suggestions and another that only reported a
suggested check-in give a ratio of 1. `installs` and
`installs_with_numerator` show how many installs have the denominator and
how many of those also have the numerator somewhere in the range. They
can't show which install supplied most of the numerator. Every value is
`null` (a dash) when its denominator is 0, and only the fallback share is
bounded at 1.

A session here is what the app recorded: it ends after 3 hours without the
app in the foreground and has no maximum length. It is not a taproom visit.

| Ratio | What it says | Watch for |
|---|---|---|
| `checkins_per_session_start` | Check-ins saved locally per session start | Above 1 is ordinary: one session, several beers |
| `suggested_checkins_per_suggestions_open` | Check-ins from Suggestions per time the sheet was opened | One open can lead to several check-ins |
| `suggested_checkins_per_checkin` | Roughly the share of check-ins that came from Suggestions | Can pass 1: older builds record the two counts separately and they can arrive on different days. A version row is a marketing version and can pool several builds, so it doesn't remove this |
| `retry_actions_per_checkin` | Confirmed Retry actions per check-in | A retry is counted before it is sent |
| `queue_deletes_per_session_start` | Deletes from the member's Saucer queue per session start | Not tied to check-ins made on this install |
| `pending_views_per_session_start` | Opens of the pending-operations screen per session start | |
| `missed_credit_views_per_session_start` | Opens of the missed-credit screen per session start | |
| `ai_fallback_share_of_published` | Share of published Apple Intelligence attempts that fell back to local matching | 0 to 1 whenever it has a value. Cancelled and superseded requests are in neither side |
| `checkin_flags_per_tracked_session` | Over a long range, near the share of sessions that included a check-in | Can pass 1 over a short range: sessions that started before the range can record their first check-in inside it, and a lost batch can separate the two counts. Even at or below 1 it isn't exact: a flag follows the order the app recorded events in, so a check-in can flag the session before the one it belonged to. That can count a session that had no check-in or miss one that did; the only guarantee is at most one flag per recorded session. In a version row, an upgrade mid-session puts the start and its flag under different versions |
| `suggestions_flags_per_tracked_session` | The same for opening Suggestions | As above |
| `delivered_per_tracked_checkin` | Check-ins accepted by Flying Saucer and cleared locally, per check-in saved | "Accepted" doesn't prove the beer is on the member's queue. A check-in saved before the range can be delivered inside it |
| `failed_attempts_per_tracked_checkin` | Delivery attempts the app saw fail, per check-in saved | Can pass 1: one check-in can fail several times. Not the same as a server rejection: it includes attempts that never reached the network, and ones the server accepted where the app then failed to clear its local copy. A cancelled attempt is not counted here but can still end in review |
| `review_endings_per_tracked_checkin` | Times an attempt ended with the check-in needing review, per check-in saved | Repeats for one check-in, which can still be delivered later. Not a subset of failed attempts: a cancelled attempt can end in review without a failed attempt, and a failed attempt isn't followed by a review ending when the app couldn't record the status change |

The last five read 0 with a dash until an app build sends
`session_tracked` and `checkin_tracked`. After that they count only builds
that send those events, so they need no version filter. The outcome counts
are not matched to their check-ins one for one, in either direction. A
crash between saving a check-in and recording it leaves a later outcome
with nothing under it. A crash between clearing a delivered check-in and
recording the delivery loses that delivery, and an older build can deliver
a check-in a newer build saved without counting it. So a low delivered
ratio is not the share still undelivered.

In a version row, an install that upgraded appears under each of its
versions with only that version's counts. So the install counts of the
version rows can overlap and aren't safe to add: an upgraded install can
count under two versions, and one with its denominator under one version
and its numerator under another counts in `installs_with_numerator` only
in `all`. The numerators and
denominators do add up to `all` when every version in the range is shown;
with more than ten versions, the ones left out still count in `all`. A
ratio for several versions together has to be worked out from the totals,
not averaged.

**`usage_report_over_budget` (HTTP 400).** The range holds more than 50,000
`usage_daily` rows, the size both views were benchmarked at. Narrow `from`
and `to` in Grafana. The daily health check also warns when the default
90-day range reaches 40,000 rows, but it samples once a day and only that
range, so a burst or a wider range in Grafana can be refused first. To raise the budget, repeat the benchmark
in the plan (Query budget) at the new size first: locally with
`USAGE_BENCH=1 npx vitest run test/benchmarks`, then on a hosted D1 test
database (create one, apply `migrations/`, run the `seed-*.sql` files with
`wrangler d1 execute --remote --file`, and delete it afterwards) with the
SQL written by
`USAGE_BENCH_SQL_DIR=<dir> npm run test:unit -- --run test/support/usageHostedBenchmark.test.ts`
(each batch in `bench.json` is run with `wrangler d1 execute --remote
--command`). Leave about 10 s between hosted runs: back-to-back runs were
refused with D1 error 7429 (overloaded).

### What Grafana receives

Grafana Cloud reads `/reports/usage` and so holds, for as long as it caches
a panel, the rows of each view:

| View | Fields |
|---|---|
| `daily` | day, active and new installs, sessions, posts, drop counters |
| `events` | day, event, count, installs |
| `adoption` | event, installs using it, active installs, share, uses per session |
| `breakdown` | day, dimension (app version, AI status, OS major), value, active installs |
| `retention` | cohort week, weeks since first report, cohort, eligible and retained installs, share |
| `ratios` | ratio, scope (`all` or an app version), numerator, denominator, value, two install counts |

None is an install ID, and no response from the endpoint contains one.

Retention is the one view that follows a group over time. A cohort with
one eligible install shows that install's week-by-week reporting, and a
narrow time range can single out one first day inside a larger cohort.
Someone who already knows which tester is the only install in a cohort can
read that tester's weekly pattern from it. Pete accepted this on 2026-11-30
(`plans/usage-insights.md`, Decisions made 1); the panel description says
it. This is separate from the App Store data category, which doesn't
change.

