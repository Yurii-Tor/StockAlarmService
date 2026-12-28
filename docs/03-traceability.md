# Traceability Matrix

Maps the addendum's twelve acceptance criteria (§I) to the requirements that implement them, the phase that delivers them, and the test that proves them.

**Rule:** a phase is not done until every criterion it claims has a *named, passing* test. Test names are stable and must not be renamed without updating this table.

## Current implementation boundary

The one-shot review scheduler uses the stable
SQLite-backed DispatcherDO and one nearest-work alarm. The earlier D1 scan/cron/queue
dispatcher described by the phase plan below is superseded for time reviews by
[ADR-0008](adr/0008-dispatcher-do-reminders-and-alarms.md). Legacy D1 scheduler tables
remain in the schema but are not an active copy of T001 state.

The criteria below describe the broader product target. Daily prices and monitoring warnings are covered by the DispatcherDO suite and the browser recovery scenario. See [ADR-0009](adr/0009-daily-price-events.md) for the delivery and audience limits.

## Acceptance criteria

| # | Criterion (§I) | Requirements | Phase | Proving test |
|---|---|---|---|---|
| 1 | `MSFT` search shows company name, NASDAQ, stock type, USD | FR-010–014, FR-021 | 2, 3 | `instruments.test.ts` (API) + `ac-01-search-disambiguation.spec.ts` |
| 2 | Selection auto-fills symbol, name, exchange, currency, type, price, quote timestamp/freshness, creation time | FR-020–026 | 2, 3 | `instruments.test.ts` (API) + `ac-02-prefill.spec.ts` |
| 3 | `I bought it` fills date=now, price=quote, fees=0, status=open; all editable | FR-041, FR-043 | 2, 3 | `instruments.test.ts` (API) + `ac-03-buy-intent.spec.ts` |
| 4 ✅ | Item saves with no review date and no push | FR-045, FR-070 | 4 | `portfolio.test.ts` → `saves a watchlist item with no review date and no notification config` — asserts **zero** rows in review_reminders, review_occurrences and notification_events |
| 5 | Review date with no channels: visible in calendar, no external delivery | FR-072, FR-075, FR-077, FR-079 | 5 | Legacy D1/cron tests are superseded. T001 proves a materialized silent occurrence and no event/email in `tests/unit/dispatcher.test.ts`; full calendar scope remains open |
| 6 | Push only, Email only, In-app only, or any combination | FR-071, FR-080 | 7 | `channel-matrix.test.ts` → parameterized over all 7 non-empty subsets; e2e `ac-06-channel-combinations` |
| 7 | Separate global defaults per category; a reminder overrides them | FR-077, FR-082, FR-083 | 6 | `channel-resolver.test.ts` → `override_beats_default`, `defaults_are_per_category`; e2e `ac-07-defaults-and-override` |
| 8 | Email not selectable as active until verified | FR-086, FR-090, FR-091 | 6 | `tests/unit/dispatcher.test.ts` → `does not send to an unverified address`; T001 route checks are recorded in its acceptance table |
| 9 | Push+Email creates one event, separate delivery records, independent failure | FR-0A1, FR-0A2, FR-0A3 | 5, 7 | `push-fails-email-delivers.test.ts` → `event_partially_delivered`; e2e `ac-09-independent-channels` |
| 10 | Push denied/failed: diagnostics identifies it; inbox retains the event | FR-085, FR-087, FR-0A5, FR-0B1 | 7 | `diagnostics.test.ts` → `push_skipped_surfaces_reason`; e2e `ac-10-diagnostics` |
| 11 | No channels: no external notification, still due/overdue in the UI | FR-072, FR-075, FR-079 | 5 | `tests/unit/dispatcher.test.ts` → `keeps silent plans silent`; item event history displays due occurrences, but overdue calendar scope remains open |
| 12 | All defaults, timezone, privacy and quiet hours editable in Settings | FR-044, FR-0B0 | 6 | `settings-round-trip.test.ts`; e2e `ac-12-settings-round-trip` |

## Requirements with no acceptance criterion

These are binding but not covered by §I, so they need their own tests or they will silently rot.

| Requirement | Phase | Test |
|---|---|---|
| FR-014 never auto-select an ambiguous symbol | 3 | `ticker-search.test.tsx` → `does_not_autoselect_when_symbol_ambiguous` |
| FR-023 / FR-026 never label stale data "current" | 3 | `freshness-badge.test.tsx` → `word_current_only_for_realtime` |
| FR-031 metadata retained when quote fails | 2 | `quote.test.ts` → `provider_timeout_returns_unavailable_with_metadata` |
| FR-033 / FR-066 non-monitorable assets cannot activate targets | 9 | `price-target.test.ts` → `non_monitorable_cannot_activate` |
| FR-045 quick-add saves atomically | 4 | `portfolio.test.ts` → `rejects a purchase with no quantity, and writes nothing` |
| FR-053 no cross-currency totals | 4 | Structural: an item carries one currency and items are never summed. The UI states "All figures in <currency>" |
| FR-054 thesis is append-only | 4 | `portfolio.test.ts` → `never overwrites a revision` |
| FR-063 zero-channel target stored as passive | 9 | `price-target.test.ts` → `no_channels_stored_as_passive` |
| FR-078 / NFR-01 DST correctness | 5 | `review-schedule.test.ts` → full zone matrix (below) |
| FR-093 thesis text excluded from email | 7 | `email-template.test.ts` → `body_excludes_thesis_by_default` |
| FR-096 / FR-098 quiet hours defer, never discard | 8 | `quiet-hours.test.ts` → `event_persisted_inbox_immediate_push_deferred` |
| FR-099 inbox written at original time | 8 | `quiet-hours.test.ts` → `inbox_not_deferred` |
| FR-0A4 in-app is the durable fallback | 5 | `dispatch.test.ts` → `inbox_row_in_same_batch_as_event` |
| FR-0A6 at-least-once bounded by attempt counter | 8 | `retry.test.ts` → `attempt_increments_before_provider_call` |
| FR-0A8 domain does not import providers | 1 | `npm run lint` — ESLint `no-restricted-imports`; CI fails on violation |
| NFR-02 concurrent dispatch is idempotent | 5 | `dispatch.test.ts` → `concurrent_ticks_produce_exactly_one_event` |
| NFR-06 free-tier budget | 1 | `docs/04-operations.md` budget table; Workers Analytics alert |

## DST test matrix (FR-078, NFR-01)

`review-schedule.test.ts` must cover every row. These are the cases that break naive date arithmetic.

| Case | Zone | Why it is included |
|---|---|---|
| Spring forward, nonexistent local time | `Europe/Bucharest` | 03:00 does not exist on the transition date; resolution policy must be explicit |
| Fall back, ambiguous local time | `Europe/Bucharest` | 03:00 occurs twice; must pick deterministically |
| Standard northern DST | `America/New_York` | Different transition dates from Europe |
| **30-minute DST offset** | `Australia/Lord_Howe` | The case that breaks arithmetic assuming whole-hour offsets |
| Month-end clamping | any | Jan 31 + 1 month must give Feb 28/29, never Mar 3 |
| Quarterly across a transition | `Europe/Bucharest` | A 09:00 plan must stay 09:00 local, not drift to 08:00 |
| Zone with a historical rule change | any | Proves behaviour is tzdb-driven, not hardcoded |

## Phase completion checklist

| Phase | Criteria proven | Gate |
|---|---|---|
| 0 | — | Consolidated spec signed off; scaffold builds; `npm test` green |
| 1 ✅ | — | Migrations apply (local + remote); authenticated `/me`; **live HTTPS origin at stockalarm.torproduction.com**; lint fails on a deliberate domain-layer provider import. Schema invariants covered by `schema-invariants.test.ts`, auth flow by `auth.test.ts` |
| 2 ✅ | 1, 2, 3 (API) | No test touches a live provider — pinned in `vitest.config.ts`, not left to whether a developer has credentials |
| 3 ✅ | 1, 2, 3 (UI) | Only quantity is required after choosing "I bought it" — **verified manually in a browser**, not yet by Playwright. See the note below |
| 4 ✅ | 4 | Item saves with no reminder and no channels |
| 5 | 5, 11 (+ structural half of 9) | Legacy D1/cron plan superseded for one-shot time reviews by T001 and ADR-0008 |
| 6 | 7, 8, 12 | Email gate enforced at API **and** UI |
| 7 | 6, 9, 10 | Push failure does not block email; a real iPhone receives a push |
| 8 | — (hardens 9, 10) | Quiet-hours event: inbox immediate, push deferred, nothing lost |
| 9 | — | Targets reuse the pipeline with zero pipeline changes |
| 10 | all 12 re-verified | CI green from a clean clone |


## Browser-level tests

`tests/e2e/` runs Playwright against **WebKit at an iPhone viewport** — the engine and form
factor ADR-0005 targets. The local suite uses one worker and per-run temporary D1/DO
storage, fake market data, and console email. T001's full local browser result is recorded
in its acceptance table; it is not a live-email test.

They found a bug nothing else could have:

> **A browser navigation to the magic-link verification URL returned the SPA
> shell instead of signing the user in.** Cloudflare's asset worker answers
> navigations before the Worker runs, so `fetch()` and curl — which send
> `Accept: */*` — got the correct 302, while a real user clicking the link in
> their email got the app shell and no session. **Confirmed in production**
> before the fix, which is `assets.run_worker_first: ["/api/*"]`.

Every earlier check missed it. The API tests call `fetch`; the manual browser
checks called `fetch` from the page console, which is not a navigation either;
and curl sends no navigation `Accept` header. Only a real navigation
reproduces it.

Two smaller findings from the same work:

- **Refreshing the instrument directory one exchange at a time deletes the
  others.** Shards are keyed by leading symbol character, not by exchange, so
  `VOD` (NASDAQ) and `VOD.L` (London) share shard `V` and the second refresh
  wiped the first. The admin endpoint now takes the complete set
  (`?exchanges=US,L`), and the port states that a refresh is a full replace.
  Latent in production, where only US is synced — it would have surfaced the
  first time a second exchange was added.
- `wrangler dev` substitutes the production host declared in `routes`, which
  made Better Auth reject every local sign-in with 403.
  `scripts/dev-config.mjs` generates a dev config with `routes` removed. The
  same substitution caused the earlier `Secure`-cookie bug, so this removes a
  recurring cause rather than working around it twice.

### Criteria 1–4 now have browser coverage

| Spec | Covers |
|---|---|
| `ac-01-search-disambiguation` | Criterion 1, and §B.1's rule that a duplicate ticker is never auto-selected |
| `ac-02-prefill` | Criterion 2, plus regressions for the ISO-timestamp and lowercase-asset-type bugs |
| `ac-03-buy-intent` | Criterion 3 — purchase defaults stay editable and Save unlocks after quantity |
| `ac-04-save-without-reminder` | Criterion 4 — the screen never asks for a reminder |
| `thesis-versioning` | FR-054 — version 1 stays readable after a revision |
