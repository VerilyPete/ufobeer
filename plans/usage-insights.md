# Plan: retention, ratios, per-session flags and check-in outcomes

Status: draft 10, 2026-12-02; slices 1, 2, 4 and 6 deployed on 2026-12-06
(PR #107); slice 3 (dashboard) implemented the same day after an import
trial (see Dashboard, "Import trial"); slice 5 (BeerSelector) is handed off
in BeerSelector's `plans/handoff-usage-insights-events.md`; slice 7 (docs)
was finished on 2026-12-06. Revised after eight adversarial reviews by
Codex; the eighth found no blocker or major issue
(see Review history). Not approved. Retention in Grafana was decided on
2026-11-30 (see Decisions made); the retention grain is still open.

## Goal

Make the usage dashboard answer four questions it can't answer today:

1. Do installs keep reporting after their first report? (retention)
2. How many tracked sessions include a check-in? (per-session flags)
3. How do Suggestions and the friction screens compare with check-ins?
   (ratios)
4. What happens to a check-in after it is queued? (outcome events)

Questions 1 and 3 need only new report views over data already stored.
Questions 2 and 4 need seven new events from BeerSelector.

Builds on `plans/usage-telemetry.md` (ingest) and `plans/usage-dashboards.md`
(report endpoint and Grafana). Rules from those plans still hold: counts are
unverified, days are UTC receipt days, no install ID leaves D1 through
`/reports/usage`, and the worker learns an event before the app sends it.

## What these numbers can and can't say

The data is daily counts by the day the server **received** them. That limits
every metric here, and each panel says so in its description:

- A session that runs past midnight UTC, or whose first send fails, is
  received on a later day than it happened. Counts recorded offline pile up in
  the app's live counters with no time limit and arrive together.
- Only a **frozen** batch expires (7 days after freezing). The server can't
  see that loss; the drop counters don't include it.
- So retention is "reported again in a later week after its first accepted
  report", not "visited again". A late first report shifts the cohort, and a
  long offline stretch can fold several weeks into one.
- A ratio divides two totals received in the range. It is a pooled rate, not
  a probability for one action. A numerator can arrive in the range while its
  denominator arrived before it.
- So no ratio here is bounded at 1 on received data, with one exception,
  even where the numerator is counted inside the denominator at the source.
  Two sessions can start before the range and record their first check-in
  inside it. The exception is the fallback share, whose numerator rows are
  part of its denominator. The Definitions tables give the bound for each
  ratio.
- A session ends after 3 hours without the app in the foreground; it has no
  maximum length. Nothing shows the user was in a taproom.

## Out of scope

- Search, filter and beer-detail events, dead-end events, and a store
  dimension. Each is a separate decision; a store dimension changes the
  `usage_daily` primary key.
- Failure events for `queueReward` and `deleteQueueEntry`.
- Sequences or timestamps of any kind.
- Any change to ingest, budgets, retention windows or the wire shape.

## Acceptance criteria

- [ ] `GET /reports/usage?view=retention` returns rows that never count a
      period an install could not yet have completed.
- [ ] `GET /reports/usage?view=ratios` returns each named ratio with its
      numerator, denominator and install counts, overall and for at most
      `USAGE_RATIO_VERSION_SCOPES` app versions.
- [ ] Both queries meet the budget in Query budget on a seeded database.
- [ ] `dashboards/usage.json` has the new panels, and
      `test/dashboards/usage-dashboard.test.ts` checks them against the views.
- [ ] `USAGE_EVENTS` has the seven new events, deployed before any app build
      sends them.
- [ ] BeerSelector sends the seven events, its golden fixtures include them,
      and the usage request contract passes against its `main`.
- [ ] Every ratio in `view=ratios` that uses a new event divides it by a new
      event that the same builds send, so old builds add nothing to either
      side. (`view=adoption` lists the new events too, with its own
      denominator; see Part E.)
- [ ] No response from either new view contains an install ID.

## Part A: `view=retention`

### Definition

- **Cohort:** installs whose `usage_installs.first_seen_day` falls in
  `[from, to]`, grouped by `cohort_week`, the Monday (UTC) of the week
  containing `first_seen_day`. `first_seen_day` is the first **stored**
  report in the install's current history, not necessarily its first ever:
  the reap deletes an install row 730 days after its last report, so an
  install that returns with the same ID after its row has been reaped
  enters a second cohort. One that returns just before the reap reaches it
  keeps its original first day.
- **Period k** for one install: the 7 days
  `first_seen_day + 7k … first_seen_day + 7k + 6`. Periods are relative to the
  install, so an install first seen on a Sunday is not "retained in week 1"
  by reporting the next day.
- **Reported in period k:** the install has any `usage_daily` row with `day`
  in that period, the same test `active_installs` uses.
- **Eligible for period k:** the period's last day is on or before
  `last_complete_day = min(to, today − 1)` (UTC). An install is counted in
  period k only when eligible, so a two-week-old cohort never shows 0% for
  week 5.

Rows, one per (`cohort_week`, `weeks_since`) with at least one eligible
install, ordered by both:

| Field | Meaning |
|---|---|
| `cohort_week` | Monday of the cohort's week, `YYYY-MM-DD` |
| `weeks_since` | k, starting at 0 |
| `cohort_installs` | Installs selected into this cohort by the range, eligible or not |
| `eligible_installs` | Of those, installs whose period k is complete |
| `retained_installs` | Of the eligible, installs that reported in period k |
| `share` | `retained_installs / eligible_installs` as REAL, 0–1 |

An eligible install always reported in period 0 (the first report creates the
install row and its `usage_daily` rows in one transaction), so week 0 is 100%
of the **eligible** installs. That can be fewer than the cohort: with first
reports on a Monday and the following Sunday, only the Monday install has a
complete week 0 until the next Sunday. A cohort with no complete week 0 has no
rows at all. `cohort_installs` is there so the dashboard can show the real
cohort size next to each cell.

A range that starts mid-week cuts the earlier days out of the first cohort,
and one that ends mid-week cuts the later days out of the last. Those rows
keep their Monday label; the panel description says edge cohorts are partial.

### Range semantics

`from` and `to` select **cohorts**, and reporting is read from
`first_seen_day` up to `last_complete_day`. Nothing after `to` is read.

### Clock

Before slice 1, the route called `parseUsageReportQuery(url.searchParams,
Date.now())` and the parser threw `today` away. Slice 1 takes one instant per
request: the parser returns `today` in its `ok`
result, `readUsageReport` passes it on, and every reader receives
`{ from, to, today }`. The four existing readers ignore `today`.

### Query shape

`readRetentionReport` in `src/db/usage-report.ts`. Eligibility is worked out
per first-seen **day**, never per install, so the cross product is at most
731 days × 105 periods:

1. `cohort_days`: `first_seen_day`, `cohort_week`, `COUNT(*) AS installs`
   from `usage_installs` where `first_seen_day BETWEEN from AND to`, grouped
   by day (`idx_usage_installs_first_seen`).
2. `cohort_totals`: `cohort_week`, `SUM(installs) AS cohort_installs` from
   `cohort_days`, **before** any eligibility filter, so the Sunday entrant
   still counts in the cohort size while only the Monday entrant is eligible.
3. `periods`: a recursive series of integers from 0 to
   `CAST(julianday(last_complete_day) − julianday(from) AS INTEGER) / 7`.
4. `eligible`: `cohort_days × periods` where
   `date(first_seen_day, '+' || (7 * k + 6) || ' days') <= last_complete_day`.
5. `reported`: distinct (`install_id`, `first_seen_day`, `k`) from
   `usage_installs` (same `first_seen_day BETWEEN from AND to` filter) joined
   to `usage_daily` on `install_id` with `day BETWEEN first_seen_day AND
   last_complete_day` (`idx_usage_daily_install`), then counted per
   (`first_seen_day`, `k`). `k` is
   `CAST(julianday(day) − julianday(first_seen_day) AS INTEGER) / 7`: the
   day difference is cast to an integer first, so the division is integer
   division and days 7 and 8 both give 1.
6. Final select: `eligible LEFT JOIN reported` on (`first_seen_day`, `k`), so
   an eligible period nobody reported in survives as 0, summed per
   (`cohort_week`, `k`) and joined to `cohort_totals`.

### Known distortions (in the panel description)

- Everything under "What these numbers can and can't say".
- A reinstall gets a new install ID: one lost install plus one new one.
- An install silent for more than 730 days is reaped. If it reports again
  after its row has gone, it is a new cohort entry, the same as a reinstall.
- A day lost to the post cap or the new-install cap looks like absence.
- Invented installs form cohorts that never return.
- Saucer visits are often less than weekly. A low week-1 share with a steady
  share in weeks 2 to 6 is normal; read the row, not one cell.

## Part B: `view=ratios`

### Why server-side

Grafana can divide two series from `view=events`, but it can't count the
distinct installs behind a ratio. That needs the per-install rows.

### Rows

One row for **every** ratio in `USAGE_RATIOS` under **every** returned scope,
whether or not any of its events arrived. `all` is always returned, so an
empty range gives one row per ratio with zero counts and a `null` value, and
a ratio whose events no build sends yet is present, not missing:

| Field | Meaning |
|---|---|
| `ratio` | Name from `USAGE_RATIOS` |
| `scope` | `all`, or an `app_version` value |
| `numerator` | Sum of the numerator events' counts, over every install in scope |
| `denominator` | Sum of the denominator events' counts, over every install in scope |
| `value` | `CAST(numerator AS REAL) / NULLIF(denominator, 0)` |
| `installs` | Distinct installs with a denominator count above 0 |
| `installs_with_numerator` | Of those, installs that also have a numerator count above 0 |

- `numerator` includes installs that have the numerator and no denominator.
  The totals are pooled over everything received.
- `installs_with_numerator / installs` is co-occurrence somewhere in the
  range, not a per-action rate. It is shown so one heavy install can't pass
  for a broad pattern.
- For `scope = 'all'`, an install's counts are summed across its versions
  first, then tested, so an install with the denominator under one version
  and the numerator under another counts in `installs_with_numerator`.
- Version scopes overlap (an install that upgraded counts under both) and
  don't sum to `all`. The panel says so.
- **Version scopes are bounded.** `app_version` is client-chosen, and 500
  accepted posts a day could carry 500 different versions. Only the
  `USAGE_RATIO_VERSION_SCOPES` (10) versions with the most distinct installs
  in the range get rows. Ties are broken by the higher version compared as
  numbers (major, then minor, then patch, each `CAST` to INTEGER, so `1.10.0`
  beats `1.9.0`), then by the raw string, descending under SQLite's default
  `BINARY` collation, so `1.1.0` ranks above `1.01.0`. The response is
  exactly (1 + returned versions) × the number of ratios, where returned
  versions is the smaller of 10 and the distinct versions in the range: at
  most 11 × 13 rows.

### Definitions

`USAGE_RATIOS` in `src/db/usage-report.ts` is a constant list of
`{ name, numerator: UsageEvent[], denominator: UsageEvent[] }`. Names say the
units, because several of these are not rates of one thing:

Slice 2 ships these, from existing events:

| Ratio | Numerator | Denominator | Reads as | Bound on received data |
|---|---|---|---|---|
| `checkins_per_session_start` | `checkin_queued` | `session_started` | local check-ins saved per reported session start | none |
| `suggested_checkins_per_suggestions_open` | `checkin_from_suggestion` | `suggestions_opened` | one open can lead to several check-ins | none |
| `suggested_checkins_per_checkin` | `checkin_from_suggestion` | `checkin_queued` | share of check-ins that came from Suggestions | none as displayed. The report pools every build, a version scope can mix builds too (`app_version` is the marketing version), and an older build records the two events in separate calls that can arrive on different days. Counts created by Part D's single write do keep suggested ≤ queued in each batch; that app invariant holds for a tuple that starts with suggested ≤ queued, and a count left unbalanced by an older build can break it once (Part D tests) |
| `retry_actions_per_checkin` | `operation_retried` | `checkin_queued` | confirmed, eligible Retry actions, recorded before dispatch. The screen disables Retry while offline, but a connectivity change after the confirmation can still stop the send | none |
| `queue_deletes_per_session_start` | `queue_entry_deleted` | `session_started` | deletes from the member's Saucer queue; not tied to this install's check-ins | none |
| `pending_views_per_session_start` | `view_pending_operations` | `session_started` | | none |
| `missed_credit_views_per_session_start` | `view_missed_credit` | `session_started` | | none |
| `ai_fallback_share_of_published` | the four `fallback_*` | `apple_intelligence_used` + the four `fallback_*` | share of published Apple Intelligence attempts that fell back; cancelled and superseded requests are in neither side | always 0–1 or `null`: the numerator's rows are part of the denominator in every range and scope |

Slice 6 adds these. Both sides are new events (Parts C and D), so only
builds that send them contribute:

None of these is bounded on received data.

| Ratio | Numerator | Denominator | Reads as |
|---|---|---|---|
| `checkin_flags_per_tracked_session` | `session_with_checkin` | `session_tracked` | first-check-in flags received per tracked session start received; near the share of sessions with a check-in over a long range, and can exceed 1 over a short one. Flags follow recorder order (Part C) |
| `suggestions_flags_per_tracked_session` | `session_with_suggestions` | `session_tracked` | the same for opening Suggestions |
| `delivered_per_tracked_checkin` | `checkin_delivered` | `checkin_tracked` | an observed flow: a check-in tracked before the range can be delivered inside it |
| `failed_attempts_per_tracked_checkin` | `checkin_attempt_failed` | `checkin_tracked` | can exceed 1 |
| `review_endings_per_tracked_checkin` | `checkin_needs_review` | `checkin_tracked` | attempts that left the check-in needing review; can exceed 1 |

### Query shape

No `UNION` per ratio and no join to a ratio table. Each ratio becomes two
generated columns, a numerator and a denominator, written as
`SUM(CASE WHEN event IN (…) THEN total ELSE 0 END)`. Event names come from
the `USAGE_EVENTS` union, and a test asserts every name matches `^[a-z_]+$`,
so nothing user-supplied reaches the SQL text and the 100-bound-parameter
limit isn't spent on the definitions. (The first implementation joined every
summed row to an inline `map(ratio, event, side)` table, as drafts 1 to 10
specified. It was correct but read up to 1.9 million rows for 50,000; see
Measured and review round 9.)

1. `per`: `install_id, app_version, event, SUM(count)` from `usage_daily`
   in the range (a range scan on the primary key's leading `day`; this query
   never touches `usage_installs`).
2. `top_versions`: the bounded version list (above), ranked over every
   event.
3. `scopes`: `'all'` plus `top_versions`, each with `is_all` and a rank.
   Crossed with the ratio names, this is the output row set.
4. `per_install_version`: one row per (`app_version`, `install_id`) among
   `top_versions`, holding every ratio's numerator and denominator.
5. `per_install_all`: the same per `install_id`, with `app_version` dropped,
   so an install's counts are summed across versions before they are tested.
   Steps 4 and 5 read only rows whose event some ratio uses; without that
   filter a range of other events builds an all-zero row per install.
6. `per_scope`: each of the two summed to one row per scope (one `UNION
   ALL`, two compound terms; D1 allows five and the existing `BREAKDOWN_SQL`
   uses three): totals, installs with a denominator, and of those installs
   with a numerator, per ratio.
7. Final select: ratio names × `scopes`, left-joined to `per_scope` on
   (`is_all`, `scope`), picking each ratio's columns. Missing counts become
   0 and `value` stays `null`. Joining on `is_all` keeps a version that is
   itself called `all` apart from the overall rows.

## Query budget

Storage capacity doesn't prove these reports can be served. Earlier drafts
benchmarked at the ingest cap (16,000 rows a day, 1.44 million in 90 days).
Production holds 176 `usage_daily` rows after 21 days (17 installs, 2026-12-02),
about 750 projected for 90 days, so a cap-sized fixture costs millions of D1
writes to model traffic 2,000 times the real figure.

This draft does the reverse: it fixes the size a report may read, enforces
that size in the endpoint, and benchmarks at exactly that size.

### Row budget

`USAGE_REPORT_ROW_BUDGET` is 50,000 `usage_daily` rows with `day` in
`[from, to]`, about 65 times the projected 90-day total. It applies to
`retention` and `ratios` only; the four existing views are unchanged.

The bounded count is:

```sql
SELECT COUNT(*) AS n FROM (
  SELECT 1 FROM usage_daily WHERE day BETWEEN ?1 AND ?2 LIMIT ?3
)
```

with `?3` the budget plus one, so it reads at most 50,001 primary-key
entries however much is stored.

**The count and the report must see the same rows.** Run as two separate
requests they don't: ingest picks its day label before it awaits D1
(`src/handlers/usage.ts:55–71`), so writes for today, and just after
midnight for yesterday, can land in between, and no fixed allowance covers
that. So each reader sends **one** `db.batch()` of two statements, which D1
runs as one transaction:

1. The bounded count, returned to the reader.
2. The report, with the same count as a `guard` CTE and, on its final
   `SELECT`, `LIMIT (SELECT CASE WHEN n > ?budget THEN 0 ELSE -1 END FROM
   guard)`: no rows when over the budget, no limit otherwise.

If statement 1 is over the budget the reader returns a refusal and ignores
statement 2. The `LIMIT 0` is what stops an over-budget report doing the
expensive work. A guard in the `WHERE` clauses does not: draft 8 specified
one, and a probe on local D1 showed SQLite still scanning the whole range
while it tested the value (15 reads against 4 for the bounded count alone),
and the `all` keys of `ratios` survive the final left join anyway. The same
probe with the outer `LIMIT` read 4. That was a reduced query, so the full
SQL of both views is tested: on a refused range, statement 2 returns zero
rows and its `meta.rows_read` equals statement 1's, locally and on the
hosted database. An admitted empty range must still return every `all` row
for `ratios`.

With one snapshot, a served report has at most 50,000 qualifying input
rows, and that is the size every fixture is seeded at. The budget counts
input rows, not reads: the two counts and the report each visit them, and
the report can visit a row more than once.

What the count bounds. `ratios` reads only `usage_daily` rows in
`[from, to]`. `retention` reads `usage_daily` rows of installs first seen in
`[from, to]`, on days from their first day to `last_complete_day`, which is
never after `to`: a subset of the same rows. Each install in the cohort has
at least one row in the range (its first report, today's included), so the
row bound is also a bound on cohort installs. It is **not** a bound on the
work per row, which is why the fixtures below fix more than the row count.

There is no separate maximum range. A request for the full 731-day window is
served while its rows fit the budget.

### Refusal

The readers return arrays today, the route wraps any resolved read in a 200,
and a thrown error becomes a generic 500 (`src/handlers/reports.ts:91–105`,
`src/index.ts:294–308`). So `readUsageReport` returns a typed result: the
rows, or a refusal with reason `over_budget`. The route maps the refusal to
a 400 with the error code `usage_report_over_budget` and a message to narrow
the range, through the same error helper as the existing range errors, so
it carries the request ID, the audit status and the report headers.

The worker logs each refusal with `console.error`. The error-alerts tail
worker keys its cooldown by outcome and first exception name and applies a
global mail cap (`workers/error-alerts/src/index.ts:13–16,30–41`), so a mail
for a refusal is likely but not promised; the log line is always there.

The daily usage health check (17:00 UTC) also runs the bounded count over
the default 90-day range and alerts when it is at or above 80% of the
budget. It is a once-a-day sample of one range: a burst can go from under
80% to a refusal before the next sample, and a longer range chosen in
Grafana can pass the budget while the default range is small. It is an
early warning for steady growth, not a guarantee.

The readers take the budget as a parameter, so tests pass a small one
instead of seeding 50,001 rows. Tests, in slice 1 and again for `ratios` in
slice 2:

- Reader, both views: a range holding exactly the budget is served; one
  more row is refused, statement 2 returns no rows and its `rows_read`
  equals the bounded count's; rows outside `[from, to]` don't count.
- HTTP, authenticated: the over-budget response is a 400 with the exact
  code, the narrowing hint, the request ID and the report headers, and its
  audit entry records 400; a real D1 failure still takes the existing error
  path; the four existing views are served over the same data.
- Health check: silent below 80% of the budget, alerts at exactly 80%.

### Fixtures

Every fixture holds exactly 50,000 `usage_daily` rows in its range, so the
reader admits it. The seed inserts rows straight into the tables as TEXT, so
slices 1 and 2 don't wait for slice 4 to add the seven names to the
allowlist. Each respects the ingest caps (100 new installs and 500 posts a
day), so it is a state production could reach. The generator script is
committed with slice 1.

**The clock is pinned.** Each fixture is generated for a fixed `today`, and
the benchmark passes that same instant to the reader. The 731-label range is
the only legal one of that length: `today − 730` through `today`. Retention
never reads today's rows, so a fixture with entrants on every label has
installs that count in the cohort and the budget but report in no period.
The figures below say which is which.

Equal row counts can hide very different work, so each fixture pushes named
stages to the most that 50,000 rows allow:

| Fixture | Day labels | Shape | Pushes |
|---|---|---|---|
| Dense | 31 (the dashboard default) | 1,562 posts of all 32 events and one post of the first 16 names in `USAGE_EVENTS`, about 50 posts a day; installs from inside the range return in every later period and move to the next of ten versions on each report | rows per period; many events per install and version |
| Singletons, unique versions | 731 (the full window) | one install per row, each reporting once: one `session_started` row under a version no other row uses. 69 a day on the first 292 labels, 68 a day on the other 439 | cohort installs and index probes; cohort days × periods; ranking 50,000 versions; install rows in the `all` branch |
| Singletons, ten versions | 500 | 100 new installs a day, each reporting once: one `session_started` row, the installs split evenly over ten versions | install rows **inside** the returned versions, on top of the `all` branch |
| Weekly repeaters | 731 | installs first seen in the first 7 labels, each sending one `session_started` row every 7 days under one fixed version; ten versions in all | distinct install-periods across every eligible period |

Asserted before any timing, against the seeded database and against the
intermediate stages of the query, not the raw seed, so a fixture that got
easier by accident fails and so does a report that reads today:

| Asserted | Dense | Singletons, unique | Singletons, ten | Weekly repeaters |
|---|---|---|---|---|
| Rows in range (the budget count) | 50,000 | 50,000 | 50,000 | 50,000 |
| Rows through `last_complete_day` | 47,120 | 49,932 | 49,900 | 49,974 |
| Cohort installs | 567 | 50,000 | 50,000 | 480 |
| Distinct cohort days | 31 | 731 | 500 | 7 |
| Eligible (cohort day, period) pairs | 54 | 37,804 | 17,608 | 724 |
| Distinct install-periods reported | 1,473 | 49,932 | 49,900 | 49,974 |
| Distinct versions | 10 | 50,000 | 10 | 10 |
| Install-version rows in the returned versions | 1,563 | 10 | 50,000 | 480 |
| Install rows in the `all` branch | 567 | 50,000 | 50,000 | 480 |
| Ratio rows returned (13 ratios) | 143 | 143 | 143 | 143 |
| Retention rows returned | 10 | 5,460 | 2,556 | 208 |

"From the script" means the generator computes the figure from its
parameters and the benchmark fails if the database or the query stage
disagrees; those figures are written into this file when slice 1 lands. In
`ratios`, repeat reports by one install under one version collapse to one
row, so the weekly repeaters are a retention fixture and a light one for
ratios.

Each timing run also asserts the returned row count, so a benchmark that
timed a refusal or an empty result fails.

### Budget

| Check | Budget |
|---|---|
| `EXPLAIN QUERY PLAN`, retention | `idx_usage_installs_first_seen` for the cohort; `idx_usage_daily_install` for the join, with **both** columns constrained: `install_id` by equality and `day` by range. The index name alone is not enough |
| `EXPLAIN QUERY PLAN`, ratios | a range scan on the `usage_daily` primary key; nothing read outside `[from, to]` |
| Duration, the whole batch, every fixture | under 5 s (D1's limit is 30 s, and D1 runs one query at a time per database, so a slow report delays `/beers`) |
| Response | under 1 MB serialized (D1's result limit is 50 MB) |
| Ratios scopes | 11 on all four fixtures (each has at least ten versions) |

**Where it is measured.** All four fixtures, both views, in both
environments: local D1 first, then a **hosted** D1 test database separate
from production, which is the figure that gates a release. The reader's SQL
is run there with `wrangler d1 execute --remote` before the slice that adds
or changes it is deployed. That applies to each revision of a reader: slice
1 (retention), slice 2 (eight ratios) and slice 6 (thirteen ratios, which
replaces a query the dashboard already uses). The database is seeded once
and kept for all three. Four fixtures are 200,000 rows, roughly 500,000
rows written with indexes, inside the allowance of the Workers Paid plan
the account is on. The timing against production in
slice 3 is a smoke check only.

If a fixture misses 5 s on the hosted database, the slice does not ship:
the query is optimized, or the budget is lowered and re-measured.

**Raising the budget** repeats the same matrix at the new size (four
fixtures, both views, both environments) and
then changes the constant. The measured figures go in this file when each
slice lands.

Both ratio panels read `view=ratios` through one query (see Dashboard), so
one dashboard load runs the batch once.

### Measured

**Slice 1, retention, 2026-12-02.** The fixtures are
`test/support/usageReportFixtures.ts`. Each has its own pinned `today` and
the ranges don't overlap, so all four sit in one database. The dense
fixture enters 18 installs on every label (24 on the first, 21 on the
25th), which gives the 1,563 posts and 31 cohort days. Local figures come
from `USAGE_BENCH=1 npx vitest run test/benchmarks`; hosted figures from the
test database `ufobeer-usage-bench`, running the reader's two statements as
one `wrangler d1 execute --remote --command`, three times each. Durations
are D1's own `meta.duration`, count plus report.

| Fixture | Local batch | Hosted batch (3 runs) | Rows read by the report | Response |
|---|---|---|---|---|
| Dense | 9 ms | 38, 32, 33 ms | 100,903 | 1.2 KB |
| Singletons, unique versions | 54 ms | 249, 212, 196 ms | 494,616 | 676 KB |
| Singletons, ten versions | 43 ms | 182, 148, 163 ms | 391,757 | 316 KB |
| Weekly repeaters | 25 ms | 232, 109, 114 ms | 155,984 | 26 KB |

Every run is inside the 5 s and 1 MB budgets. On each fixture, with the
budget set one row under its size, the report returned no rows and read
50,000 rows, the same as the count, locally and hosted. The query plan
checks run in the ordinary suite (`retention query plan`). Seeding the
hosted database wrote about 1.0 million rows, twice the estimate above,
because the two singleton fixtures add 100,000 install rows with three
indexes.

**Slice 2, ratios with eight ratios, 2026-12-02.** Same fixtures, database
and method.

| Fixture | Local batch | Hosted batch (3 runs) | Rows read by the report | Response |
|---|---|---|---|---|
| Dense | 118 ms | 414, 349, 351 ms | 580,076 | 13 KB |
| Singletons, unique versions | 265 ms | 800, 839, 827 ms | 1,502,964 | 13 KB |
| Singletons, ten versions | 378 ms | 1,167, 1,191, 1,263 ms | 1,930,470 | 13 KB |
| Weekly repeaters | 54 ms | 226, 192, 196 ms | 167,566 | 13 KB |

Every run is inside the budgets, returns 88 rows over 11 scopes, and the
refusal check holds as for retention. Two things the figures don't show:

- **D1 refused the benchmark itself once.** Running the batches back to
  back, the eighth query in about ten seconds failed with "D1 DB is
  overloaded. Too many resources consumed within a 10 second window"
  (code 7429). With 12 s between runs every query succeeded; the ten-version
  and weekly rows above were measured that way. A dashboard load sends one
  ratios batch, not eight, but at budget size several loads close together
  could hit the same limit, and the worker would answer 500.
- **The join to the ratio map is most of the cost.** The report reads up to
  1.9 million rows for 50,000 input rows, because each summed row is tested
  against all 17 map rows in both aggregate branches. A different shape,
  one numerator and one denominator column per ratio summed per install
  and then per scope, was tried locally and passes the same tests: 500,449
  rows read and 162 ms on the ten-version fixture, against 1,930,552 and
  378 ms. It was not adopted, because it changes the reviewed Query shape
  and the per-install group figures above. Pete then chose to adopt it; see
  "The shape that ships" below.

**Slice 6, ratios with thirteen ratios, 2026-12-02.** Same fixtures and
database, 12 s between runs. Only the dense fixture holds the newer events,
so its per-install groups rise to 20,313 in the returned versions and 7,371
in the `all` branch; the other three are unchanged.

| Fixture | Local batch | Hosted batch (3 runs) | Rows read by the report | Response |
|---|---|---|---|---|
| Dense | 140 ms | 447, 381, 390 ms | 683,356 | 22 KB |
| Singletons, unique versions | 274 ms | 839, 750, 679 ms | 1,503,104 | 21 KB |
| Singletons, ten versions | 389 ms | 1,268, 1,177, 1,274 ms | 1,930,610 | 21 KB |
| Weekly repeaters | 46 ms | 208, 211, 206 ms | 167,706 | 21 KB |

Every run is inside the budgets and returns 143 rows over 11 scopes; the
refusal check holds on all four.

**The shape that ships, 2026-12-02.** Pete chose the cheaper shape, and
Codex reviewed it first (round 9). The three tables above describe the first
implementation and are kept for comparison. Thirteen ratios, same fixtures
and database, 12 s between hosted runs:

| Fixture | Local batch | Hosted batch (3 runs) | Rows read by the report | Was |
|---|---|---|---|---|
| Dense | 86 ms | 345, 216, 266 ms | 414,719 | 683,356 |
| Singletons, unique versions | 199 ms | 670, 556, 490 ms | 750,614 | 1,503,104 |
| Singletons, ten versions | 239 ms | 797, 691, 709 ms | 500,664 | 1,930,610 |
| Weekly repeaters | 58 ms | 421, 206, 196 ms | 154,024 | 167,706 |

The rows returned are identical to the first implementation's on all four
fixtures (Codex compared them row for row). A fifth input, the ten-version
fixture with every row changed to an event no ratio uses, reads 350,395
rows in about 36 ms locally with the event filter of step 5, and 500,664 in
about 200 ms without it.

The hosted test database was deleted after these runs. To repeat them,
create a database, apply the migrations, and seed it as
`.claude/usage-telemetry.md` describes.

## Part C: tracked sessions and per-session flags (BeerSelector)

Three new events:

| Event | Fires |
|---|---|
| `session_tracked` | Once per session start, in the same write as `session_started` |
| `session_with_checkin` | At most once per tracked session, on its first `checkin_queued` |
| `session_with_suggestions` | At most once per tracked session, on its first `suggestions_opened` |

`session_tracked` exists so the flags have a denominator that only
flag-capable builds send. Dividing a flag by `session_started` would count
sessions from old builds, and no version cutoff can pair a flag with its
start across an upgrade. It also needs no marketing-version bump.

### Recorder change (`Core/UsageRecorder.swift`)

- `UsageState` gains `trackedFlags: Set<UsageEvent>?`. `nil` means the
  current session was **not** started by a flag-capable build; an empty set
  means a tracked session with no flags yet. The initialiser parameter has
  **no default**, so every place that builds a `UsageState` (`recording`,
  `expiring`, `freezing`, `active`, `acknowledging`, the snapshot reader) must
  pass it and a missed copy fails to compile.
- Starting a session sets `trackedFlags = []` and counts `session_started`
  and `session_tracked` in the same state, so one atomic write.
- Recording a trigger when `trackedFlags` is non-nil and lacks the flag adds
  the flag to the set and counts the flag event under the trigger's dimension
  tuple, in the same state as the trigger's own count.
- Recording a trigger when `trackedFlags` is `nil` counts no flag. That
  covers the session in progress when the app is upgraded, and a snapshot
  rewritten by an older build.
- `UsageSnapshot` gains an optional `trackedFlags: [String]?`; `schema` stays
  1. A snapshot without it loads as `nil`. An older build ignores the field
  and drops it when it next writes, which also drops the unknown event counts
  (existing behaviour), so after new → old → new the session is untracked
  until the next session start: flags are undercounted, never double-counted.

### A trigger recorded before the session decision

The `.active` transition stays the **only** place a session is decided.
`record` never runs the decision. (Draft 2 had `record` run it early; that
could continue a session a later activation would have ended, start a
session with no activation at all, and skip the activation's own
`lastActiveAt` update and session-start flush.)

A trigger applies to the tracked session that is stored when the recorder
processes it. The flags are defined by **recorder order**, not by the session
the user's tap belonged to:

- A trigger recorded while `pendingDecision` is true counts against the
  **previous** session's flags. For work that finishes after the user left,
  that is the right session.
- It can also be the wrong one, in both directions. Session A is tracked and
  has no check-in. More than 3 hours later the user returns, and a check-in
  from the new visit reaches the recorder before the activation does. A gets
  the flag. The activation then starts B, and a second check-in flags B: two
  flags for one session with check-ins. If A already had its flag, the early
  check-in adds nothing, and B goes unflagged unless another check-in
  follows.
- This can't be ruled out by auditing entry points. `UsageTelemetry` orders
  the calls it is given, and samples `active` (initially false) when `record`
  is called (`Core/UsageTelemetry.swift:41,54–65,83–87`). The activation is
  submitted from a SwiftUI observer (`App/BeerSelectorApp.swift:34–44`), and
  a check-in is recorded from a `Task` or after awaited validation, some way
  from the tap (`UI/BeerListScreen.swift:369`,
  `Core/RecommendationController.swift:321–347`).
- Accepted (Decisions made 3). The error is at most one flag of each type
  per session boundary, since both triggers can come before the same
  activation, and it needs a trigger in the gap between returning and the
  activation being processed. Attributing by tap would mean carrying a
  session identity through every path that records a trigger. The app doc
  and the panel description say the flags follow recorder order.
- **The report can't show this error.** Each stored session gives at most
  one flag of each type wherever the flag came from, so the A/B example
  yields two starts and two flags, the same as two honest sessions. A flag
  ratio above 1 comes from range edges or lost batches, not from this.

Both triggers fire from a user action (`AppModel.swift:26` for the
Suggestions sheet opening, `:830` straight after the local enqueue).
Non-trigger events and every existing session rule are unchanged.

### What still skews

- A mid-session upgrade or Apple Intelligence status change puts the flag
  under a different dimension tuple from its `session_tracked`. Only the
  upgrade moves it to a different version scope, which can then be off by
  that session; `all` is not. Either change can put the two counts in
  different batches, and so on different days.
- A frozen batch that expires can take a `session_tracked` with it while the
  flag is sent later, or the reverse.
- The range boundary effect described at the top.

### App tests

Two check-ins in one session count one flag; one in each of two sessions
counts two; a flag survives relaunch inside the session. Every state
replacement keeps the flags: trigger → `refreshActivity` → `nextBatch`
(freeze) → `acknowledge` → relaunch → same trigger counts nothing more;
expiry of a pending batch during a live session keeps them. A session start
after 3 hours resets them. A trigger while a decision is pending, on first launch (no
tracked session: no flag), on a return inside 3 hours and on a return after
3 hours, each with the old flag set and clear, each followed by a second
trigger after `.active`: the pending trigger never starts a session, never
moves `lastActiveAt`, and the activation still decides, updates
`lastActiveAt` and flushes exactly as today. The same cases driven through
`UsageTelemetry`, not only the recorder, including a trigger just under the
3-hour gap followed by an activation just over it (a new session), a trigger
with no activation afterwards (no session), and a background between trigger
and activation. The A/B case above with its totals: A unflagged, an early
check-in, activation after 3 hours, a second check-in gives 2
`session_tracked` and 2 `session_with_checkin`; the same with A already
flagged gives 2 and 1 when no second check-in follows. A check-in submitted
from an async task that spans the activation. Legacy state (`trackedFlags` absent): no flag until the next session
start. New → old → new snapshot round trip: no double count. A failed write
followed by a successful one keeps trigger and flag together; a failed write
followed by a relaunch loses both. The flag carries the trigger's tuple.
`Tests/UsageSessionTests.swift` session counts and flush ordering are
unchanged, but its two flush tests that expect the first batch to hold only
`session_started` (`:232`, `:248`) now expect `session_tracked` beside it.

## Part D: check-in outcome events (BeerSelector)

Four new events:

| Event | Fires when | Unit |
|---|---|---|
| `checkin_tracked` | With `checkin_queued`, in the same recorder write, when the enqueue stored the marker below | one per check-in saved by an outcome-capable build |
| `checkin_delivered` | A marked operation's row has been **deleted** after `addToQueue.php` returned without a rejection (after the `DELETE`, where `results[op.id] = .added` is set) | at most one per check-in |
| `checkin_attempt_failed` | On entry to the dispatch `catch` for a marked operation, once the epoch check has passed and the error is not a cancellation; before the status update | one per dispatch that was entered and failed, whether or not a request left the device |
| `checkin_needs_review` | Straight after that `catch`'s `UPDATE … SET status='failed'` has executed without throwing, cancelled attempt or not | one per time the app observed an attempt ending in review |

**Marker.** `checkIn` adds `"outcomeTracked": "true"` to the operation payload
it enqueues. Outcome events fire only for operations that carry it. A
check-in queued by an older build and delivered by a new one counts nothing,
so only outcome-capable builds contribute to either side. Operation decoding
accepts extra payload keys, the launch repair keeps the payload, and only
named fields go to Flying Saucer (`Core/Database.swift:84–93,117–132`).

**One recorder write per user action.** The `UsageRecording` protocol gains
a requirement that takes several events. `UsageTelemetry` samples the
dimensions and the `active` bit once for the call and queues **one** recorder
mutation that applies every count in one state change. A loop over the
single-event call is not enough: it queues separate jobs, and a flush can run
between them. `checkIn` records `checkin_queued`, `checkin_tracked` and, when
it applies, `checkin_from_suggestion` through it, and the recorder adds
`session_with_checkin` to the same write. Today's two separate calls
(`AppModel.swift:830–831`) can be split by a freeze between them.

**The marker pairs capability, not every operation.** These gaps remain and
are accepted, as the outcome ratios are observed flows:

- The enqueue commits to SQLite before the usage write, which is
  asynchronous. A crash between them leaves a marked operation with no
  `checkin_tracked`; its later outcome is a numerator with no denominator.
- An older build can dispatch and delete a marked operation and counts
  nothing for it.
- An older build that rewrites the usage snapshot drops live counts of
  events it doesn't know, including an unsent `checkin_tracked`, while the
  marked operation stays in SQLite for a later upgrade. A batch that was
  already frozen survives, because its bytes are sent as they are.

Exact pairing would need the telemetry intent stored in the same SQLite
transaction as the operation. Not done: counts are unverified anyway.

What these mean, checked against `processOperations`
(`Core/AppModel.swift:847–919`):

- **Delivered is "accepted and cleared locally".** For an ordinary check-in
  only `success == false` rejects; a recommendation check-in with a non-empty
  body needs `success == true`, and an empty body passes. Neither proves the
  beer is on the member's queue.
- **A local failure after the server accepted counts as a failed attempt.**
  The `DELETE` is inside the same `do`, so if it throws, the `catch` runs,
  the app shows the same error and the operation is retried. The event
  follows what the app did, and the docs say so.
- **`checkin_needs_review` repeats.** A recommendation check-in is written as
  `failed` before dispatch, so every failed attempt ends in review. A manual
  retry doesn't reset `retry_count` (`retryOperation`, `:920–933`), so once
  an ordinary check-in is exhausted, each further failed retry ends in review
  again. One check-in can count several, and can still be delivered later:
  `delivered + needs_review` can exceed `tracked`.
- **An attempt is entry into dispatch, not a network request.**
  `api.request` (`AppModel.swift:881`) is inside the dispatch `do`, and its
  member and trusted-URL guard can throw before anything is sent
  (`Core/API.swift:104–121`). That counts as a failed attempt and follows the
  ordinary retry or review rule. The status write and reload just before it
  (`:878`) are outside the `do`; if they throw, no attempt was entered and
  nothing counts.
- **Attempts per drain.** `processOperations` visits each operation once per
  call. Four failures need four drains.

Not counted:

- An epoch change, on either `guard token == epoch` path (after the request
  returns, and inside the `catch`).
- A cancelled attempt: no `checkin_attempt_failed`. If its status update to
  `failed` still executes (a recommendation, or retries exhausted),
  `checkin_needs_review` counts.
- A status update that throws: the failed attempt was already counted at
  catch entry; no `checkin_needs_review`, because the app did not observe
  the change.
- A recommendation check-in is in review from the moment it is enqueued, and
  can stay there if the pre-dispatch status write or reload (`:878`) throws.
  Dispatch was never entered, so nothing counts.
- A reload that throws after a successful delivery: `checkin_delivered`
  only.
- A cancellation during the backoff sleep after an attempt: the attempt's own
  events were already recorded; nothing more.
- The malformed-operation branch and the launch-time repair in
  `Database.swift`: neither is a delivery attempt.
- Operations skipped for another member or store. They can dispatch after a
  switch back, and count then.
- Operations the user removes or clears: they never resolve.

The queue `DELETE` and the telemetry write are separate writes. A crash
between them loses one `checkin_delivered`. Accepted; counts are unverified.

### App tests

For a marked operation: success (one delivered, nothing else); empty-body
recommendation success; a recommendation response without `success: true`
(one failed attempt, one needs-review); a server rejection of an ordinary
check-in (one failed attempt, none needs-review until exhausted); an accepted
response followed by a failing local `DELETE`; three failed drains then a
fourth (four attempts, one needs-review); then two manual retries that fail
(two more of each) and one that succeeds (one delivered); cancellation on the
attempt that exhausts retries (needs-review, no attempt); epoch change on
both paths; cancellation during backoff; a failing status update on the
`pending` path and on the `failed` path (one failed attempt, no
needs-review); a pre-dispatch status write or reload that throws (nothing);
`api.request` throwing before any network I/O (one failed attempt, then the
ordinary retry or review rule); a reload that throws after delivery (delivered only); preview mode. An unmarked operation
on every one of those paths counts nothing. `checkIn` records its events in
one recorder write and counts `checkin_tracked` exactly when it stored the
marker. The test spy keeps call boundaries, so a recommended check-in is
asserted as one grouped call holding the enqueue counts, with its delivery or
failure in later calls; a flat list of events would pass for a loop. Against
the real recorder: a freeze requested straight after the grouped call, and a
failed write followed by a good one, each keep the grouped counts in one
batch; 501 suggested check-ins freeze as 500 queued with 500 suggested, then
1 with 1. A legacy state holding one suggested and no queued count (an old
build's freeze fell between its two calls), then one new suggested check-in,
freezes as 2 suggested with 1 queued: the invariant is for a tuple that
starts balanced. The write boundary is asserted on the production recording
path, because one call that loops over the single-event recorder would pass
everything above: a suggested check-in in an unflagged tracked session causes
exactly one snapshot write, holding queued, tracked, suggested, the flag
count and the persisted flag; and when that write fails, reopening the store
before any later write shows the whole previous state, with none of the five
changes. A marked operation whose `checkin_tracked` was lost to a restart
still counts its outcome. New → old → new with a live `checkin_tracked` and
with a frozen one; an older build draining a marked operation. The existing
exact-event assertions for a manual offline check-in and a failed
recommendation (`Tests/UsageTriggerTests.swift:93–107`) are updated. Derived
events (`session_tracked`, the flags) are asserted at the recorder, where
they are produced; events the model passes in are asserted at the model.

## Part E: worker changes for the new events

- `USAGE_EVENTS` (`src/schemas/request.ts`) gains `session_tracked`,
  `session_with_checkin`, `session_with_suggestions`, `checkin_tracked`,
  `checkin_delivered`, `checkin_attempt_failed` and `checkin_needs_review`:
  25 events become 32. The envelope allows 40 items.
- Storage bound: 500 posts × 32 events is 16,000 rows a day, about 11.7
  million rows and 3.5 GB over 730 days at 300 bytes a row, inside D1's
  10 GB. `USAGE_DAILY_ROW_ALERT` stays. The reap needs about 223 rows a tick
  against a limit of 5,000.
- `test/constants.test.ts` has no telemetry assertion today. Slice 4 adds
  three: `USAGE_EVENTS.length` fits the 40-item envelope (a batch with every
  event must parse); rows a day (`USAGE_EVENTS.length` ×
  `USAGE_POST_DAILY_CAP`) stay under `USAGE_REAP_LIMIT` × 72 ticks; and rows
  a day equal the reviewed figure, 16,000, written as a literal. The
  capacity check alone would pass for any plausible list, so the literal is
  what makes the next added event stop for a storage review.
- `test/usage/parseUsageReport.test.ts:166–182` compares `USAGE_EVENTS` with
  a hard-coded list of 25 names; it gains the seven.
- Comments in `src/constants.ts` that quote "25 events" and "12,500 rows",
  plus `plans/usage-telemetry.md` (Events table, Growth budget, Throughput),
  `.claude/usage-telemetry.md`, `.claude/api-endpoints.md` and `AGENTS.md`.
- `plans/usage-telemetry.md` is the authority BeerSelector's doc points to,
  and two of its passages become false: the rule that every event fires once
  per user action (`:44`), and the check-in explanation that later delivery
  counts nothing and a manual retry counts only the retry (`:105–111`). Both
  are rewritten to separate three kinds of event: counted at enqueue,
  counted at the session decision, and counted at a dispatch outcome.
- `view=adoption` lists every stored event, so the seven new ones appear in
  the existing "Feature adoption" panel with its own "uses per session",
  which divides by **all** `session_started` counts of the installs that
  sent the event (`src/db/usage-report.ts:115–140`). An install with nine
  old sessions, one tracked session and one flag shows 0.1 there and 1 in
  `view=ratios`. The query stays as it is. The panel description gains a
  sentence saying that this covers the new events too; it keeps its present
  wording that the denominator is the session starts of the installs that
  used the event. Slice 4 pins the 0.1 with that mixed-build fixture, and
  slice 6 asserts 1 for the paired ratio on the same fixture. The pointer
  to the Ratios panel is published only once both the panel (slice 3) and
  the paired ratios (slice 6) are live, whichever lands second, and each
  change to the description is followed by a Grafana re-import.
- No migration: `usage_daily.event` is TEXT.
- No new route. The WAF rule matches on the existing path
  (`plans/security-runbook.md:58`).

## Dashboard

New panels in `dashboards/usage.json`, after "Feature adoption":

| Panel | Type | Source |
|---|---|---|
| Repeat reporting by weekly cohort | table, one row per cohort week and eligible period: `cohort_week`, `weeks_since`, `cohort_installs`, `eligible_installs`, `retained_installs`, and `share` as a coloured cell | `view=retention` |
| Ratios | table: ratio, value, numerator, denominator, installs, installs with numerator | `view=ratios`, rows with `scope` equal to `all` |
| Ratios by app version | same columns plus `scope` | the Ratios panel's query, rows with `scope` not `all` |

The retention panel is a plain table, not a cohort matrix. Grafana's
grouping-to-matrix transformation keeps one value per cell, so a matrix of
`share` would drop the two install counts that say how much a cell is worth.
A period that isn't eligible has no row; an eligible period nobody returned
in has a row with `share` 0.

The existing filters are Infinity target-level `filterExpression` values
(the "App versions" and "Apple Intelligence status" panels). The ratios query must **not** use one: the
second panel reads the first panel's result through Grafana's built-in
"Dashboard" data source, which hands over the query result before the first
panel's transformations only while that target's `withTransforms` is false
or absent. A target-level `scope == 'all'` filter, or `withTransforms: true`,
would leave the version panel empty. So the one Infinity query selects
`scope` and returns every row, and each panel keeps its rows with a "Filter
data by values" transformation. The transformation names the column as the
frame calls it, which is the Infinity column's display text, not its JSON
selector (the existing dashboard selects `share` and refers to "Share of
installs").

Two panels are the deliverable, and the JSON test below is written for them.
Slice 3 tries the import **before** the test is written. If the shared query
doesn't work with the backend parser, the slice ships one "Ratios" table
instead, and the test is written for that: two new titles, not three; one
unfiltered Infinity target for `view=ratios`; `scope` as a visible column;
and no Dashboard data source target. The import check is the same either
way: overall rows and each version's rows are all visible.

`test/dashboards/usage-dashboard.test.ts`:

- The panel-title list gains the three titles.
- Targets become a discriminated type (an Infinity target or a Dashboard
  data source target) before any per-target check runs: `paramOf` reads
  `url_options.params` unconditionally today (`:15–38`) and would throw on
  the second kind.
- The "does not filter its view" test (`:86`) keeps exempting only
  `breakdown`: the ratios target has no `filterExpression`.
- A new test checks the ratios panels: the committed JSON has exactly one
  Infinity target for `view=ratios`, and it selects `scope`; the second
  panel uses the Dashboard data source, points at the first panel's ID and
  has `withTransforms` false or absent; the two transformations filter the
  same field, named as that column's display text, to equal `all` and to not
  equal `all`.
- `USAGE_REPORT_FIELDS` gains both views, so "reads only fields its view
  returns" covers them.

Slice 3 also checks on a real import, against a cohort of two installs with
one eligible, that the row shows `cohort_installs` 2 and `eligible_installs`
1, that a period not yet eligible has no row, and that an eligible period
with no return shows 0%.

No new alerts.

### Import trial, 2026-12-06

The dashboard was imported under a trial title and UID against production
(18 installs, one app version) and checked in a browser.

| Check | Result |
|---|---|
| Ratios shows only `all` rows, Ratios by app version only version rows | Pass: 13 rows each. Production has one version, so the split is confirmed for one version only |
| One request to `view=ratios` feeds both panels | Pass |
| A range starting 800 days back | All three new panels show an error, not an empty table |
| Retention table with the share cell coloured | Pass |
| A cohort of two installs with one eligible | **Open.** Production has no such cohort. The worker tests cover the figures, and the dashboard test pins each heading to its field |
| Rows for at least two app versions | **Open.** Production has one version |
| Each view timed once against production | Done through Grafana's data source proxy, three requests a view: every view answered in 283–346 ms. Recorded in `.claude/api-endpoints.md` |

Slice 3's verification is incomplete until the two open rows are checked on
the live dashboard. Nothing planned guarantees either: slice 5 needs no
version bump, and an upgrade doesn't create a new install. They stay open
until a selected range holds two reported version strings, and a cohort of
two installs with one eligible. For that cohort, check all three things
listed above: `cohort_installs` 2 with `eligible_installs` 1, no row for a
period not yet eligible, and 0% for an eligible period with no return.

Two things the trial changed, both now in the dashboard test:

- The backend parser returns columns in alphabetical order, so each new
  table ends with an "Organize fields" transformation that sets the order.
- A column whose display text is "Value" is shown as the query letter ("A")
  in the panel that reads another panel's query. The column is called
  "Ratio value".

The deployed privacy page was compared with the `ufobeer-site` checkout: the
checkout is on an older branch (it still says 180 days where the live page
says 2 years), and the sentences about sharing are the same in both.

## Slices (TDD, each one shippable)

Worker slices are in this repository; slice 5 is in BeerSelector.

1. **Retention view.** One clock per request (`src/index.ts`,
   `parseUsageReportQuery`, `readUsageReport`, all five readers);
   `readRetentionReport`; `retention` in `USAGE_REPORT_VIEWS`, `READERS` and
   `USAGE_REPORT_FIELDS`. Existing suites that loop over every view are
   updated: the helper that builds a parsed query without `today`
   (`test/db/usage-report.integration.test.ts:48`) and the parser tests that
   compare the whole result object
   (`test/handlers/reports.integration.test.ts:249,267–273`);
   `test/db/usage-report.integration.test.ts:158–188` expects a
   non-empty result for a one-day range and sorts keys, so retention gets its
   own populated-cohort case for the ID and field checks and an explicit
   empty result for the one-day case; `test/handlers/reports.integration.test.ts`
   view lists. New tests on seeded D1: reported in periods 0 and 2 but not 1;
   two installs in one cohort week with different first days; a period ending
   on `last_complete_day` (eligible) and one ending the day after (not);
   today's rows never counted; `to` before today limits what is read; Monday
   and Sunday entrants where only Monday has a complete week 0
   (`eligible_installs` 1, `cohort_installs` 2); a cohort with no complete
   week 0 returns no rows; a range starting mid-week; an eligible period with
   no return gives `share` 0; one install reporting on days 7 and 8 counts
   once, in period 1; two dimension tuples in one period count once; with
   `to` held a week after the cohort, adding a year of later reports for the
   same installs leaves the report's `rows_read` unchanged; no
   `install_id`; field order. The row-budget guard and its tests (Query
   budget), including the typed refusal through `readUsageReport` and the
   route, and the health-check warning. Then the Query budget measurement.
2. **Ratios view, existing events.** `USAGE_RATIOS`,
   `USAGE_RATIO_VERSION_SCOPES`, `readRatiosReport`, registries. Tests: each
   of the eight ratios on a seed with a known, non-integer value; install A
   with numerator only, B with denominator only, C with the numerator under
   one version and the denominator under another (`all`: numerator includes
   A, `installs` is B and C, `installs_with_numerator` is C); denominator 0
   gives `value: null`; a multi-event numerator; an empty range returns one
   `all` row per ratio with zeros and `null`; a top version that sent only
   `view_home` still has every ratio's row; the exact row set equals ratios ×
   scopes; 12 versions seeded returns the top 10 by installs, with a tie at
   tenth place decided numerically (`1.10.0` over `1.9.0`), and a tie between
   `1.1.0` and `1.01.0` at tenth place returning `1.1.0`; three versions
   seeded returns four scopes; `ai_fallback_share_of_published` is 1 with
   fallbacks only, below 1 when mixed, and `null` with neither; one session
   start inside the range plus two check-ins from sessions started before it
   gives `checkins_per_session_start` of 2; `checkin_from_suggestion` of 2
   against `checkin_queued` of 1 returns `suggested_checkins_per_checkin` of
   2, unchanged;
   every mapped event name matches `^[a-z_]+$`; no `install_id`; field order;
   the row-budget guard tests for this view. Then the Query budget
   measurement.
3. **Dashboard panels.** Dashboard JSON and its test, as under Dashboard.
   On import, also set a time range the endpoint already rejects with a 400
   (a `from` older than the retention window) and confirm that the retention
   panel, the Ratios panel and the panel sharing its query each show an
   error, not an empty table; an over-budget refusal is the same status and
   body shape.
   The retention panel's description carries the single-install note from
   Privacy, and the disclosure note in Privacy is written before the panel is
   enabled. Import by hand against data with at least two app versions and
   confirm the overall rows, each version's rows, and a single request to the
   endpoint for both ratio panels. Time each view once against production,
   check the panels against production data, record it in `.claude/api-endpoints.md`.
4. **Seven new events in the worker.** `USAGE_EVENTS`, the constants test and
   comments, docs in Part E. Tests: the parser accepts each new name; a
   report with all 32 events stores 32 rows; the mixed-build adoption
   fixture from Part E (0.1 in `adoption`), with the updated "Feature
   adoption" panel description, re-imported into Grafana. Deploy before slice 5 merges.
5. **App sends the events (BeerSelector).** Parts C and D with their tests;
   seven `UsageEvent` cases; `UsageContractTests.shuffledCounts` extended to
   a permutation of 1–32; `usage-report.expected.json` edited by hand and
   only `usage-report.request.json` regenerated from the encoder;
   `Docs/USAGE-TELEMETRY.md`. Run this repository's contract test against the
   candidate BeerSelector checkout before merging, and against `main` before
   a build is distributed. No version bump is needed for the metrics.
   Planned in detail in BeerSelector's `plans/`.
6. **New-event ratios.** The five ratios added to `USAGE_RATIOS`; the two
   ratio panels pick them up without a dashboard change. Tests: each on a
   seed with a known value; an install that sends only old events adds
   nothing to either side; the mixed-build fixture from slice 4 gives a
   paired flag ratio of 1; the "Feature adoption" description gains its
   pointer to the Ratios panel here if slice 3 has shipped, and in slice 3
   otherwise, followed by a re-import; before any app sends them, all five are present
   with zeros and `null`. Then the Query budget measurement with 13 ratios.
7. **Docs.** `plans/usage-dashboards.md` (views and definitions),
   `.claude/usage-telemetry.md` (how to read retention and each ratio, with
   the limits above, and what to do when a view answers
   `usage_report_over_budget`), `AGENTS.md` (views list and the row budget).

Slices 1, 2 and 4 need nothing else. Slice 6 needs slice 2 (the ratios
reader and `USAGE_RATIOS`) and slice 4 (the event names), and can ship as
soon as both have: the five rows are returned with a `null` value until an app build sends
the events.

## Privacy

- The new events are feature counts, the category already declared (Usage
  Data, Product Interaction). No new data type, no timestamps, no content.
  The app's disclosure text doesn't change.
- **Retention rows can describe one install.** A cohort with one eligible
  install shows that install's week-by-week reporting, and a narrow `from`/`to`
  can single out one first-seen day inside a larger cohort. That is a
  longitudinal link, which a single-install day in `view=events` is not.
  `plans/usage-dashboards.md` accepted Grafana Cloud on the basis that it
  "receives only aggregated totals that can't be linked to anyone" and kept
  per-install questions to local queries. The report token limits who can
  read the endpoint; it doesn't change what a reader learns.
- **Accepted by Pete, 2026-11-30** (see Decisions made). The rows carry no
  install ID. Someone who already knows which tester is the only install in
  a cohort can still read that tester's weekly pattern from them.
- **What Grafana receives** is written into `.claude/usage-telemetry.md` in
  slice 3, before the panel is enabled: the fields of each view, that none is
  an install ID, and what a cohort of one reveals. This is a different thing
  from the App Store category, which doesn't change.
- **Public statements.** The privacy page (`ufobeer-site`,
  `public/privacy/index.html:50–56`) says usage data is never sold or shared,
  and BeerSelector's `Docs/USAGE-TELEMETRY.md:76–85` says it is never shared
  with third parties. Both were kept on 2026-11-10 because Grafana got only
  totals that couldn't be linked to anyone. The retention view weakens that
  basis. See Decisions made 5. The earlier decisions (the November wording
  rationale and accepting single-install cohorts) are also recorded in
  `plans/usage-dashboards.md`, and the retention panel's description says
  that a cohort of one shows a single install's pattern.

## Decisions made

1. **Retention in Grafana: accept and document (Pete, 2026-11-30).**
   `view=retention` is served through `/reports/usage` like the other views
   and charted in Grafana Cloud, with no minimum cohort size. Considered and
   not chosen: suppressing rows below a minimum `eligible_installs` (two
   overlapping ranges can still be subtracted, and at beta size most cells
   would be blank), and keeping retention as a local `wrangler d1 execute`
   query. Revisit when the app leaves beta, alongside the stable ID and
   retention review already listed in `plans/usage-telemetry.md` (Later).
2. **Session flags are approximate (Pete, 2026-12-02).** The flag ratios are
   read as trends, not exact shares. The receipt-day limits stand; an exact
   share would need a per-session summary on the wire, which is a separate
   plan.
3. **Recorder-order attribution is left as it is (Pete, 2026-12-02).** The
   early-trigger error in Part C is accepted and not fixed now. Considered
   and not chosen: holding a flag that arrives after the gap and applying it
   to the next session, and carrying a session identity from the tap.
   Revisit if it shows up. It can't show up in the dashboard: the aggregate
   looks the same with or without it (Part C). It could only be seen in the
   app, for example a debug log line when a trigger is recorded with a
   decision pending and the 3-hour gap already passed. That log is not part
   of this plan.

4. **A row budget, not a cap-sized benchmark (Pete, 2026-12-02).** The two
   new views are benchmarked at 50,000 rows and refuse a range that holds
   more (Query budget). Considered and not chosen: seeding hosted D1 at the
   ingest cap (1.44 million rows for each 90-day fixture), gating on local timings
   alone, and lowering the ingest cap. If traffic passes the budget the two
   views return an error until they are re-benchmarked at a larger size.

5. **Public wording about sharing: kept as it is, for now (Pete,
   2026-12-06).** The privacy page and the app doc keep "never sold or
   shared". Considered and not chosen for now: adding "Aggregated counts,
   with no install ID, are charted in a private Grafana Cloud dashboard",
   which was the recommendation. "For now" is Pete's wording; revisit with
   decision 1 when the app leaves beta.

## Decisions needed

1. **Retention grain.** Weekly periods are proposed. If reporting turns out
   to be mostly fortnightly or monthly, a 28-day period reads better. It is
   one constant; decide after four weeks of weekly data.

## Review history

**Round 1, Codex, 2026-11-30.** Verdict: revise before implementing. All
eleven findings were accepted; none was rejected.

| # | Finding | Change |
|---|---|---|
| 1 | A trigger can be recorded before the session decision, so a flag could be suppressed or double-counted | Part C, "A trigger that arrives before the session decision" |
| 2 | Receipt-day data can't identify visits or conversion | "What these numbers can and can't say"; goal and panel names reworded |
| 3 | No serving budget; per-ratio `UNION` and unbounded version scopes | Query budget; per-day eligibility; `VALUES` mapping; top-10 version scopes |
| 4 | The dispatch `catch` also covers local failures and repeats | Part D rewritten around what the app does; `checkin_stuck` renamed `checkin_needs_review` |
| 5 | A version cutoff can't pair events across an upgrade | Version cutoff dropped; `session_tracked`, `checkin_tracked` and the payload marker instead |
| 6 | Each state replacement could drop the flags | No default on the new field; state-replacement tests |
| 7 | Singleton cohorts link one install's activity for Grafana | Privacy; accepted and documented by Pete (Decisions made) |
| 8 | Ratio names implied rates; install column semantics | Ratios renamed by unit; totals and install counts defined; `queue_deletes` moved to a per-session ratio |
| 9 | Week 0 can hide part of a cohort | `cohort_installs` field; edge-cohort wording and tests |
| 10 | The reader has no clock; "every view" test lists are hard-coded | Clock section; slice 1 lists the suites to update |
| 11 | Existing gates would break or not bite | Dashboard filter test, Swift fixture steps, constants test |

**Round 2, Codex, 2026-11-30, on draft 2, in a fresh session.** Verdict:
revise before implementing. All eleven findings were accepted.

| # | Finding | Change |
|---|---|---|
| 1 | Running the session decision early from `record` can continue, invent or skip sessions, and the wrapper can't tell an early tap from a late completion | Part C: activation is the only decision point; a pending trigger counts against the stored session |
| 2 | A ratio with no events vanished instead of returning `null` | Part B: rows generated from ratios × scopes, left-joined |
| 3 | The marker can't guarantee a denominator was recorded | Part D: one recorder write per action; the remaining gaps listed |
| 4 | Session "shares" can exceed 1 on receipt-day data | Limits section; session and suggestion ratios renamed and described as received counts |
| 5 | Benchmark stopped at the alert, and named an index the ratios query can't use | Query budget: dense-cap fixtures, per-view maximum range, one query for both ratio panels |
| 6 | Retention query lost cohort size and mis-derived `k` | Part A query: totals before eligibility, integer `k`, left join |
| 7 | No counting rule when the status update itself throws | Part D: attempt counted at catch entry, review counted after the update succeeds |
| 8 | Accepting singleton cohorts conflicts with "never shared" wording | Privacy; Decisions made 5 (decision needed 1 at the time) |
| 9 | More exact assertions would fail | Slices 1, 4 and 5 name them |
| 10 | The reap check would stay green as events grow | Part E: envelope check and a reviewed literal |
| 11 | "Higher version" had no numeric rule | Part B: numeric then raw-string tie-break |

**Round 3, Codex, 2026-12-01, on draft 3, in a fresh session.** Verdict:
revise before implementing. No blocker; six major and three minor findings,
all accepted. The public privacy wording was out of scope for this round.

| # | Finding | Change |
|---|---|---|
| 1 | A check-in recorded before the next activation can flag the previous session, adding a flag | Part C: flags defined by recorder order, both error directions documented and tested |
| 2 | A target-level filter on the shared ratios query would empty the version panel | Dashboard: one unfiltered query, per-panel transformations |
| 3 | The fallback share is always 0–1, and the suggested share is bounded for new builds | Limits section; a bound per ratio in Definitions; tests |
| 4 | A measured range cap could reject the default request | Query budget: both defaults must pass, cap in day labels and never below 90 |
| 5 | One version per post barely exercises the version aggregates | Query budget: a second, concentrated-version fixture |
| 6 | "Failure before the request is sent" covered two cases with opposite outcomes | Part D: an attempt is entry into dispatch; two separate tests |
| 7 | "First report" can be a returning install's second cohort | Part A definition and distortions |
| 8 | Raw-string tie-break had no direction; scope count and slice 6 dependencies unstated | Part B; slice 2 tests; slice dependencies |
| 9 | The Retry ratio described an offline tap the screen disables | Renamed `retry_actions_per_checkin` and redescribed |

**Round 4, Codex, 2026-12-02, on draft 4, in a fresh session.** Verdict:
revise before implementing. No blocker; five major and three minor findings,
all accepted. Out of scope by decision: the privacy wording, approximate
session flags, and the recorder-order rule itself.

| # | Finding | Change |
|---|---|---|
| 1 | Only the fallback share is bounded as displayed; the suggested share pools builds | Limits section; the ratio's bound; slice 2 and app tests |
| 2 | A flag ratio above 1 can't reveal recorder-order errors | Part C and decision 3: the report can't show the error; "one flag of each type" |
| 3 | Only a local miss stopped a release; hosted D1 was timed after exposure and on sparse data | Query budget: a hosted test database gates each reader revision; caps start at 90 labels |
| 4 | A matrix of `share` would drop both install counts | Dashboard: retention is a plain table with all three counts |
| 5 | Fixtures didn't pin the expensive cardinalities, and couldn't reach 16,000 rows a day before slice 4 | Query budget: warm-up, repeat schedule, version rotation, asserted sizes, direct seeding of 32 names |
| 6 | The dashboard test could approve an empty version panel | Dashboard: `withTransforms`, display-name filters, discriminated targets, one ratios target |
| 7 | A flat event spy can't prove one recorder write | Part D: protocol requirement, one queued mutation, spy keeps call boundaries, real-recorder tests |
| 8 | `plans/usage-telemetry.md` would still contradict the app | Part E: two passages rewritten |

**Draft 6, 2026-12-02.** Not from a review. The Query budget section was
rewritten at Pete's direction (decision 4): a 50,000-row budget enforced by
the endpoint replaces the cap-sized fixtures and the 90-label range cap that
round 3 finding 4 and round 4 findings 3 and 5 led to.

**Round 5, Codex, 2026-12-02, on draft 6, in a fresh session.** Verdict:
revise before implementing. No blocker; four major and four minor findings,
all accepted. Out of scope by decision: privacy wording, approximate flags,
recorder order, and the choice of a row budget.

| # | Finding | Change |
|---|---|---|
| 1 | Rows can arrive between the count and the report, so a served report can exceed the measured size | Query budget: fixtures seeded at the budget plus a day's cap (66,000); timings include the count |
| 2 | Equal row counts hide the expensive inputs | Query budget: three fixtures, each pushing named stages, with asserted figures |
| 3 | The 400 had no path through the route, and the alert was over-promised | Query budget, Refusal: typed result, HTTP tests, health-check warning at 80% |
| 4 | A grouped call could still persist a prefix | Part D tests: one snapshot write, and the whole previous state after a failed one |
| 5 | The adoption panel will show the new events against a different denominator | Acceptance criteria; Part E; slice 4 |
| 6 | The suggested ≤ queued invariant fails from an unbalanced legacy state; AI-status change doesn't split version scopes | Part B bound; Part D test; Part C |
| 7 | The one-panel fallback would fail the dashboard test | Dashboard: import trial first, an explicit alternate test |
| 8 | Benchmark environments and scope counts were inconsistent; wrong comparison figure | Query budget matrix; decision 4 |

**Round 6, Codex, 2026-12-02, on draft 7, in a fresh session.** Verdict:
revise. Three major and two minor findings, all in Query budget, all
accepted. The app-side parts, the events and the dashboard drew none.

| # | Finding | Change |
|---|---|---|
| 1 | A legal 731-day range ends today, and retention never reads today, so 66,000 reported singletons was impossible | Fixtures: pinned clock, separate figures for the budget count and rows through yesterday |
| 2 | No fixture put a large workload inside the returned versions | Fixtures: singletons over ten versions (200,000 groups) |
| 3 | A day's allowance isn't a hard bound on rows arriving between two statements | Row budget: count and guarded report in one `db.batch()` transaction; fixtures at exactly the budget; refusal verified by `rows_read` |
| 4 | The dense fixture's row count isn't a multiple of 32 | Fixtures: 1,562 full posts and one 16-event post |
| 5 | The health warning can first fire after a refusal; cooldown described wrongly | Refusal: described as a daily sample; cooldown wording corrected |

**Round 7, Codex, 2026-12-02, on draft 8, in a fresh session.** Verdict:
revise. One major and one minor finding, both accepted. Fixture arithmetic,
retention eligibility and the event definitions were confirmed.

| # | Finding | Change |
|---|---|---|
| 1 | A `WHERE` guard doesn't stop SQLite scanning a refused range, and `ratios` still emits its `all` rows | Row budget: an outer `LIMIT` gated on the count; tested on the full SQL by rows returned and `rows_read` |
| 2 | Slice 4 pointed readers to ratios that ship in slice 6 | Part E; slices 4 and 6 |

**Round 8, Codex, 2026-12-02, on draft 9, in a fresh session.** Verdict:
safe with minor fixes. No blocker or major finding. Three minor findings,
all accepted.

| # | Finding | Change |
|---|---|---|
| 1 | The adoption panel's pointer could name a panel or ratios not yet live | Part E; slices 3, 4 and 6: published when both exist, with a re-import |
| 2 | An index-name check would pass with only `install_id` constrained | Budget table; a slice 1 regression test on `rows_read` |
| 3 | A returning install enters a second cohort only if its row was already reaped | Part A definition and distortions |

Draft 10 applies those three fixes and has not been reviewed again.

**Round 9, Codex, 2026-12-02, on the ratios query only, in a fresh
session.** Pete asked for the cheaper query shape found during slice 2 and
for a review before the change. Verdict: safe with minor fixes. Both shapes
returned identical rows in identical order on the four fixtures and on the
edge cases Codex built. Three minor findings, all accepted.

| # | Finding | Change |
|---|---|---|
| 1 | The benchmark's stage counts assume (ratio, install) groups | Fixtures and benchmark now assert install rows |
| 2 | A range of events no ratio uses costs more in the new shape | Query shape step 5: the per-install branches read only events some ratio uses |
| 3 | No test showed that a version outside the top ten still counts in `all` | Added to the ratios tests |

**Round 10, Codex, 2026-12-06, on PR #113 (slice 3), in a fresh session.**
Verdict: changes needed. One major and six minor findings, all accepted.

| # | Finding | Change |
|---|---|---|
| 1 | Three slice 3 checks were open: two app versions, a part-eligible cohort, production timings | Timings done and recorded. The other two are marked open under "Import trial", to be checked when the slice 5 build is in use |
| 2 | "Feature adoption" had no pointer to the Ratios panel | Added to its description |
| 3 | The retention description left out distortions the plan assigns to it | Added: expired batches, reaped installs, invented installs, and that week 0 is the first report |
| 4 | "Pooled over every install" was unclear on a version row, and "stay empty" was wrong | Both ratio descriptions reworded |
| 5 | Swapped headings, a missing retention query, the share's unit and colour, the hidden Scope and the single-install note had no test | Tests compare each query's selector, heading and type, and assert the rest |
| 6 | The tests checked only the first and last transformation, and not the version panel's own data source | Tests compare the whole transformation list and the panel's data source |
| 7 | Stale references to "decision needed 1" | Corrected |

**Round 11, Codex, 2026-12-06, on PR #113 after the round 10 changes, in a
fresh session.** Verdict: approve with minor fixes; no import or render
defect found. Three minor findings and two nits, all accepted: the "Feature
adoption" pointer names the two denominators; the tests check each
override's matcher, the table type and format, and the dash for a missing
value; the two open checks no longer claim slice 5 will make them
checkable; a line reference became panel names; the recorder-order caveat
applies to the two session flags only.

**Round 12, Codex, 2026-12-06, on the slice 7 documentation before it was
committed, in a fresh session.** Verdict: changes needed. Two major and
seven minor findings and one nit, all accepted.

| # | Finding | Change |
|---|---|---|
| 1 | "How often one event follows another" claims a sequence the ratios can't show | Both docs say the two sides are summed separately |
| 2 | Late and lost reports were said always to look like leaving | The retention guide lists each case and its direction |
| 3 to 7 | Failed attempts, session flags, version rows, cohort steps and the fallback bound were each stated too simply | Reworded in "Reading each ratio" and "Reading the retention table" |
| 8 | The health warning was said to come before a refusal | It says the warning is sampled daily on one range |
| 9 | "About 80 days" to the row alert, and "today"/"proposed" cap labels, were out of date | 63 days; the old table is dated |
| 10 | Part A still said the parser throws `today` away | Past tense |

**Round 13, Codex, 2026-12-06, on the revised slice 7 documentation, in a
fresh session.** Verdict: changes needed. One major finding, from a
sentence added in response to round 12: it said recorder order "never adds
a flag", which Part C's own A/B example contradicts. Now the flag rows say a
flag can land on the wrong session in either direction and that the only
guarantee is at most one flag of each type per recorded session. Four minor findings and a nit,
all accepted: a lost report hides a return only when it was the only one in
the period; outcome counts can be lost in both directions; `share` in the
adoption view is labelled as such; the monitoring section lists the
report-budget warning and a query for it; version install counts are
"unsafe to add", not always unequal.

**Round 14, Codex, 2026-12-06, on the slice 7 documentation after round
13, in a fresh session.** Verdict: changes needed, with the figures, the 13
ratio definitions and the slice's coverage confirmed. Four findings to fix
before merging and three refinements, all applied and not re-reviewed: the
ways a report is lost are examples and include the kill switch and
all-dropped reports; a late first report changes the cohort only across a
Monday; failed attempts and review endings are not subsets of each other;
the cap alert means a cap was reached, not that posts were lost; a stale
"nothing alerts on a cap" sentence; the retention quotient spelled out;
"at most one flag of each type".

