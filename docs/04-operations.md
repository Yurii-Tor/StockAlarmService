# Operations Runbook

## 1. Local development

No Docker and no .NET are required. Node 22+ and npm are sufficient.

```
npm ci
npm run dev                   # safe generated config, local D1 migrations, Worker + static assets
npm test                      # Vitest inside workerd with local bindings and fake providers
npm run lint                  # includes the layering + clock rules (FR-0A8, NFR-05)
```

`npm run dev` creates a unique Wrangler environment and scoped `.dev.vars.<environment>`;
it uses fake market data and console email, removes the production route, applies D1
migrations to `.wrangler/local-dev-persist`, and starts only local resources. It does not
read or overwrite the base `.dev.vars`. Do not run raw `wrangler dev` for this workflow.

`npm run test:e2e` creates a unique temporary persistence directory and scoped environment
for each browser run. It uses fake market data and console email, refuses an existing
server, and removes only its own temporary directory plus its run-scoped Wrangler config
and `.dev.vars` file after the Worker exits. E2E helpers assert the temp path and do not
clear a shared database.

## 2. Environments

| Env | Purpose | Database |
|---|---|---|
| local app | Wrangler, in `.wrangler/local-dev-persist` | persistent for local development; disposable by the developer |
| browser tests | Wrangler in a fresh OS temporary directory | isolated per run and cleaned after shutdown |
| production | **https://stockalarm.torproduction.com** | `stockalarm` |

Provisioned Cloudflare resources (account `e693626956842865123018153a6dbc31`):

| Resource | Name | Id |
|---|---|---|
| D1 | `stockalarm` | `54c947ff-3c1f-405d-bb81-dd8ecb6c261d` |
| KV | `CACHE` | `f2334d5b42a34c2faeb1887e085448f6` |
| Queue | `stockalarm-delivery` | reserved; not used by T001 |
| Queue (DLQ) | `stockalarm-delivery-dlq` | reserved; not used by T001 |
| Durable Object | `DispatcherDO` | stable SQLite-backed scheduler instance |

### Production configuration

Use the pinned Wrangler installation from `npm ci` with an authenticated operator account.
Production uses owner-only daily prices, Alpha Vantage with Alpaca fallback, the public
OneSignal App ID and an encrypted REST API key. The root Wrangler configuration is gated
for development. Direct Wrangler deployments from that file can disable live features.

1. Run `npm test`, `npm run test:deploy`, `npm run lint`, `npm run typecheck`,
   `npm run typecheck --workspace web`, `npm run test:e2e` and `npm run build`.
   Install Chromium and WebKit in `.wrangler/playwright-browsers` using the
   `PLAYWRIGHT_BROWSERS_PATH` environment variable as shown in the CI workflow.
2. Run `npm run deploy`. This reads the active Worker and latest upload, checks
   runtime settings, account and resource identities, provider gates, owner fingerprint,
   push configuration and required secret names. It builds isolated assets and a Worker
   bundle and prints a SHA-256 digest. It changes no production state.
3. Review the source, configuration and digest. With deployment authorization, run
   `npm run deploy -- --apply <digest>` with that exact digest. The command rebuilds,
   checks for drift, stages a version, validates its bindings before directing traffic
   to it, then checks the active deployment. Existing secret values stay in Cloudflare.
   Domain, consumers and schedules are managed separately.
4. Verify the public application, assets, health endpoints and authentication boundary.
   Retain both version IDs and the release digest privately. If the upload was staged
   but activation failed, inspect the pending version before retrying with the same
   digest. Stop on any unrelated upload or configuration change.

Before a rollback, verify compatibility of the previous Worker with the current D1
and DispatcherDO schemas, outbox and alarm. Reverting code does not rewind either store.
Worker v42 cannot resolve pending monitoring-warning deliveries and may skip them.
Reconcile outstanding warnings before rolling back to that version.
The October T003 activation and recovery snapshots are historical evidence only.

### Local sign-in and production status

The local development environment deliberately uses console email so magic-link
verification can be exercised without sending a message. The local E2E tests read only
their own generated token. The fake/console transport does not establish real email
deliverability. T003 rechecked production: `GET /api/v1/health/ready` and
`GET /api/v1/auth/methods` report Google available and the Resend transport configured.
Those settings do not prove mailbox receipt. The user reported the T003 timed reminder,
mailbox, original-version, and follow-up test passed; T003 records it as user-reported
acceptance.

Provider secrets are managed in Wrangler's secret store. T003 transferred the user's existing
Alpha key after direct authorization; the final readback confirms the secret name only. No
secret value was read or retained. A configured email transport or stored provider key does
not prove a mailbox message or a completed price check.

```
npx wrangler secret put RESEND_API_KEY      # after verifying the sending domain
npx wrangler secret put GOOGLE_CLIENT_ID    # optional second route in
npx wrangler secret put GOOGLE_CLIENT_SECRET
```

Google OAuth is worth adding precisely because it does not depend on email
deliverability: if Resend has a bad day, magic-link sign-in stops entirely.

## 3. Secrets

Store credentials in Cloudflare's secret store. Keep all credential values out of
source control, command arguments and logs. The OneSignal App ID is a public
variable. Changing credentials is a separate operation from releasing application code.

| Secret | Used by | Notes |
|---|---|---|
| `FINNHUB_API_KEY` | Finnhub enrichment | Not selected as a daily-price provider; daily candles are split-adjusted and the required raw-price path is not verified. |
| `ALPHA_VANTAGE_API_KEY` | selected daily price-event provider for the owner's private personal use | T004 accepted the bounded saved-listing adapter smoke. The user directly confirmed transfer of the existing key, and the 2026-10-01 owner-only activation readback confirms the secret name is present. Never display or retain its value, or place it in source, tests, command arguments, or logs. |
| `ALPACA_API_KEY_ID`, `ALPACA_API_SECRET_KEY` | daily price fallback | Enabled for the private deployment in the paper environment. |
| `TWELVE_DATA_API_KEY` | optional daily fallback | Disabled. Requires separate coverage, identity, rights and request-budget checks. |
| `ADMIN_TOKEN` | administrative routes | Keep separate from account and provider credentials. |
| `ONESIGNAL_APP_ID` | push adapter and installed web app | Public production runtime variable. The signed-in frontend reads it from `/api/v1/push/config`. Preserve it in production release configuration. |
| `ONESIGNAL_REST_API_KEY` | push adapter | Sent as `Authorization: Key <value>` |
| `RESEND_API_KEY` | email adapter | |
| `BETTER_AUTH_SECRET` | sessions | 32+ random bytes |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | OAuth | |

## 4. Free-tier budget (NFR-06)

| Resource | Free limit | Our steady-state use | Guard |
|---|---|---|---|
| Worker requests | 100k/day | UI + API calls | Static assets are free and unlimited |
| **D1 row writes** | **100k/day, per ACCOUNT** | account, saved portfolio, thesis, and user edits; T001/T002 scheduler state is in DO SQLite | Quote cache stays in **KV** (ASM-028); T002 provider-budget state stays in DO SQLite. Bulk syncs are capped (`SYNC_ROW_WRITE_BUDGET`) |
| D1 row reads | 5M/day | account/item checks when a review is due, portfolio views | Search/catalog remains in KV; review fire reads only the due items' account state |
| Durable Object storage | separate storage and alarm billing | T001 plans/snapshots/outbox and T002 price rules, observations, gaps, and events | Review plan limits and storage cost against the actual active-rule volume as it changes |
| Queue operations | 10k/day | 0 for T001 | Queue bindings remain reserved; no T001 delivery is enqueued |
| KV writes | 1k/day | manual directory refresh | Refresh only when required; compare changed shards |
| CPU | plan-dependent | request and alarm handlers | T001 alarm batches are bounded and provider I/O is outside SQLite transactions |
| Cron triggers | 5 | 0 configured by T001/T002 | No reminder or daily-price polling cron |

If the D1 write budget is ever approached, the first thing to check is whether anything started writing quotes or provider logs into D1.

### T002 daily-price provider budget and gate

Alpha Vantage is selected for private, personal owner use. The official docs describe
as-traded raw daily OHLCV, a compact history of the latest 100 observations, and historical
splits. Free service allows 25 requests/day; real-time and 15-minute delayed U.S. data are
premium. Four bounded AAPL requests returned HTTP 200 on 2026-09-27: one compact daily
series, two `SPLITS` responses, and one `OVERVIEW`. The daily response identified AAPL,
`US/Eastern`, and completed bars for 2026-09-25, 2026-09-24, and 2026-09-23; the listing
response identified Apple Inc., NASDAQ, USD, Common Stock; split history included the
2020-08-31 4-for-1 event. No raw key, key-bearing URL, state, or cookie was retained.
An earlier local TLS failure was superseded by these successful requests. The exact daily
publication time is not documented, so the scheduler checks at 10:00 ET on the next
supported trading session and keeps absent data as a gap for bounded retry.

Each listing check reserves **3 provider requests**: `SPLITS`, `OVERVIEW`, and
`TIME_SERIES_DAILY`. The app caps itself at **5 requests/minute** and **18 per rolling
24 hours**, leaving 7 of the provider's 25 daily requests for unrelated/manual use. This
supports five new listing checks plus one full-check retry within the app budget; all
failed attempts still consume the reservation. Those app caps are conservative local
limits, not provider-published minute limits. Reservations and one provider-wide cooldown
are persisted in `dispatcher_meta`. `Retry-After` is honored; when absent, the dispatcher
waits 24 hours. Every Alpha listing and the shared alarm respect the same deadline across
rule edits and Durable Object eviction. T001 reminder and email deadlines remain eligible
ahead of a later provider check.

T004 completed the bounded saved-listing adapter check after correcting request pacing;
the historical helper above is not part of the T003 activation path and must not be repeated
without a separate authorization. Candidate tests use the real Alpha
adapter with synthetic responses and do not consume the live-provider budget. Never put the
key in `.dev.vars`, command arguments, or logs.

### Alternate daily-provider gates

Alpha Vantage is the primary provider. The private deployment enables Alpaca SIP
fallback with the paper trading environment. Twelve Data and Finnhub remain
disabled for daily checks.

- Alpaca requires `PRICE_EVENTS_ALPACA_FALLBACK_ENABLED`, a configured `ALPACA_TRADING_ENV`
  (`paper` or `live`), both existing secret names `ALPACA_API_KEY_ID` and
  `ALPACA_API_SECRET_KEY`, and its split-coverage and display-rights verification flags.
  Keep credential values out of files, command arguments and logs.
- Twelve Data requires `PRICE_EVENTS_TWELVE_DATA_FALLBACK_ENABLED`,
  `PRICE_EVENTS_TWELVE_DATA_SPLIT_COVERAGE_VERIFIED`,
  `PRICE_EVENTS_TWELVE_DATA_DISPLAY_RIGHTS_VERIFIED`, and
  `PRICE_EVENTS_TWELVE_DATA_CREDIT_BUDGET_VERIFIED`, in addition to its key. Its adapter
  requests `/time_series` with `adjust=none` and `/splits` for listing identity and split
  dates. Official docs assign 1 API credit per symbol to `/time_series` and 20 to
  `/splits`; each complete price check therefore costs 21 credits per listing. The app
  reserves two API calls per check and caps the provider at 18 calls per rolling day
  (nine complete checks, 189 credits at most if every check succeeds through both
  endpoints). The previous key returned 401 and no plan or credit budget was purchased
  or tested here. See the [direct `/splits` API section](https://twelvedata.com/docs/markets/market-state#splits) and
  [current pricing](https://twelvedata.com/pricing).
- Finnhub remains unselectable because no adapter verifies unadjusted daily bars and
  split coverage. `PRICE_EVENTS_FINNHUB_RAW_DAILY_VERIFIED` and its other gates do not
  bypass that code-level block.

The selectors preserve Alpha as each rule's primary/idempotency scope and persist
provider-qualified listing identities, request reservations, cooldowns, and credential /
entitlement denials. Scheduling compares each provider's cooldown and request-budget
readiness across the whole configured chain. Invalid identities or incomplete sessions
stop the chain. The recovery route is
`POST /api/v1/admin/daily-price-providers/:provider/revalidate`, using the existing
`Authorization: Bearer <admin-token>` header and JSON body
`{"confirmCorrectedConfiguration":true}`. Use it only after correcting a saved
credential, entitlement, or access denial and confirming the provider is now eligible.
It clears only that provider's persistent denial, requeues matching owner-only blocked
work, and preserves cooldowns and request reservations; the route makes no provider call.
It does not clear data/identity failures and must not be used to force a retry.

The [Alpha Vantage terms](https://www.alphavantage.co/terms_of_service/) permit private
individual, personal non-commercial investment analysis and monitoring. Applying that
language to this owner's private monitoring app is an interpretation; it does not cover an
organization, public display, or providing data to others. If the owner is affiliated with a
financial advisor, insurer, bank, money manager, broker-dealer, or associated person, keep the
display-rights gate closed pending provider confirmation or entitlement. The user confirmed
on 2026-10-01 that he is the only current service user and accepted this personal-use scope;
the root orchestrator reread the official terms and support limits. Owner-only T003 activation
is now live with the provider and all three price gates enabled; the secret name is present,
and no secret value is retained in evidence. Friends may later use ordinary journal/reminder
features, but price events for them require P001's audience and service-rights
review. P001 is backlog and no broad service audit was
performed. The app enforces owner access at both HTTP and DispatcherDO boundaries. A missing
configured owner fails closed with HTTP 503; another account receives HTTP 403.

### Future service and audience review before expansion

Before broad product opening or price events for friends, complete P001 — External service
and audience-rights review. Inventory the active Alpha,
Finnhub, Resend, Cloudflare, and Google OAuth integrations; confirm then-current official
terms, quotas, account entitlements, dataflows, audiences, rights, and operating budgets.
Alpha's Section 2 private-use, sharing/redistribution, and financial-affiliation limits are
distinct from its daily request quota. A paid higher quota does not automatically allow
sharing or derived-alert display. Friends' ordinary journal/reminder access does not unlock
price-data features.

The Alpha adapter only enables saved common stocks with an ISIN or FIGI and a catalog
issuer name. Alpha's `OVERVIEW` response must match the saved issuer, ticker, venue, and
currency; its CIK is persisted per listing and checked on later fetches. Missing or changed
identity metadata blocks evaluation. ETFs and manual assets remain unsupported in the live
Alpha path.

Historical provider comparison from 2026-09-27: Twelve Data's Basic plan advertised next-
trading-day EOD but did not resolve the app's derived-alert display right and placed
`/splits` on Grow+; the earlier credential later returned HTTP 401. Alpaca's free-plan
materials described historical SIP bars and corporate actions, but owner-use terms and
this account's free endpoint entitlement were not confirmed. These candidates were not
used after Alpha Vantage passed the bounded free-key probe. Official references: [Alpha
Vantage API docs](https://www.alphavantage.co/documentation/), [free limits](https://www.alphavantage.co/support/), and [terms](https://www.alphavantage.co/terms_of_service/); historical comparison references: [Twelve Data US coverage](https://support.twelvedata.com/en/articles/9935903-us-equities-market-data), [Twelve Data pricing](https://twelvedata.com/pricing), [Twelve Data terms](https://twelvedata.com/terms), [Alpaca market-data pricing](https://alpaca.markets/data), [historical bars](https://docs.alpaca.markets/us/reference/stockbars), [corporate actions](https://docs.alpaca.markets/us/reference/corporateactions-1), and [terms](https://s3.amazonaws.com/files.alpaca.markets/disclosures/library/TermsAndConditions.pdf).

### Estimating row writes correctly

**Multiply logical rows by index count plus FTS fan-out.** D1 bills index and
shadow-table maintenance as rows written. One insert into `instruments` costs
**6** billable rows, not 1. Estimating this wrong took the whole account
offline on 2026-09-05 (see `docs/02-assumptions.md` §F).

Measure rather than assume:

```
npx wrangler d1 insights stockalarm --timePeriod 1d --sort-by writes
```

`avgRowsWritten` is the real multiplier for each statement. **Adding an index
to a bulk-written table raises it**, so re-check after any schema change that
touches `instruments`.

The limit is **per account**, not per database. This project shares it with
every other Worker and D1 database on the account, so a bulk job here can
break something unrelated — and once did.

## 5. Scheduled work

T001 has no recurring cron and no browser polling. The stable `DispatcherDO` keeps one
persistent alarm for the earliest scheduled review, email retry/recovery action, or
eligible daily-price check/backfill. When there is no work, there is no alarm. Alarm work,
coverage progress, and outbox transitions are persisted in the DO's SQLite store; network
calls happen outside storage transactions and after durable work claims. T002 schema v3
adds price-event tables and v4 adds saved security identities and provider CIK fields.
The additive migration blocks old active Alpha rules for identity revalidation while
preserving existing events and T001 state. The T002 Worker code is deployed, but no remote
D1 migration was applied for that deployment; production DO schema/data state was not
inspected. Recovery must treat D1 and DispatcherDO as separate stores.

The directory refresh is a manual admin operation that writes changed shards to KV. There
is no nightly directory cron in the current configuration. T002 daily price checks share
the DispatcherDO alarm and add no periodic polling. Unknown or unrecoverable sessions are
shown as coverage gaps; they are never recorded as non-hits.

### Monitoring warnings

DispatcherDO schema 7 adds a persistent incident table and schedules existing blocked
conditions for review when the object initializes. A blocked condition, two failed
provider rounds without usable data, or a missing session after exhausting retries
can trigger a warning. A successful fallback or waiting for a request budget does
not count as a failed round. Warnings follow the rule's channels, including inheritance
and silence. Open the item to see the condition and provider status.

The incident is separate from a price hit. Retries and restarts reuse its delivery
record. A delay that turns into a block or missed session warrants a separate warning.
Successful checks allow a later incident to warn again. The alarm and
delivery channel must be operational for a warning to reach the owner. A complete
scheduler or platform outage requires independent monitoring.

## 6. Time zone data (ADR-0003)

Reminder correctness depends on the runtime's tzdata. **A government rule change that the runtime has not picked up makes reminders fire an hour off, silently — no error is raised.**

- The resolved tzdata version is logged at startup and exposed on `GET /api/v1/health/ready`.
- **Review quarterly.** If the version is stale relative to the current IANA release, redeploy to pick up the runtime update.

## 7. Diagnosing a notification that did not arrive

For a T001 reminder, use the signed-in item page and `/reviews/<occurrence-id>`. The item
page lists review plans and prior events; the event page shows the pinned strategy snapshot
and per-email state/error. Email can be disabled in `/settings/email`.

1. Check whether the item page lists the plan as scheduled, due, reviewed, or cancelled.
2. Open its review event. A silent plan has no notification event or email delivery; it
   remains as a due review in item history.
3. For email, inspect the displayed delivery state and safe error summary. `pending` means
   an automatic retry is scheduled; `manual_retry_required` means the Resend idempotency
   window elapsed and a user must explicitly confirm duplicate risk.
4. The in-app row is created independently of email acceptance when `in_app` is selected.
   A provider HTTP acceptance is not proof that the email reached a mailbox.
5. There is no general T001 admin diagnostics endpoint or direct D1 mirror of DispatcherDO
   state. Do not look for current reminders in the legacy D1 scheduler tables.

## 8. Known operational limits

- **Email delivery is at-least-once.** Resend idempotency keys and the immutable payload are reused during the provider's 24-hour window. A retry after that window requires user confirmation and may duplicate. Provider acceptance is not mailbox receipt.
- **Push requires an opted-in installation.** T005 records the owner's iPhone receipt and tap through to V2.
- **Daily prices are owner-only.** F010 records the first verified AAPL event and matching email. T003 preserves the original activation evidence, and P001 covers wider access.
- **Finnhub** remains a separate enrichment source; its key does not make the daily price adapter eligible. Search uses provider results enriched from the KV directory; it does not write the full catalog to D1.
- **D1 export excludes FTS5 virtual tables.** The account-export path reads base tables directly.
- **D1 and DispatcherDO recover separately.** Preserve the stable namespace and object identity. After any authorized restore, reconcile the alarm, notification history and pending deliveries across both stores. A production recovery drill has not been run.


## 9. Google sign-in reference (T003 only)

F001 updated and verified production Google sign-in on 2026-09-27. Use these recovery
steps only if a later sign-in regression requires a Google Cloud configuration change and
the account owner authorizes it.

Nothing here can be automated — it requires signing in to Google Cloud as the
account owner.

1. Open <https://console.cloud.google.com/> and create a project (or pick one).
2. **APIs & Services → OAuth consent screen.** Choose *External*, set the app
   name and support email, and add your own address as a test user. While the
   app is in *Testing*, only listed test users can sign in — that is fine for
   personal use and avoids Google's verification review entirely.
3. **APIs & Services → Credentials → Create credentials → OAuth client ID**,
   application type **Web application**.
4. Add **Authorised JavaScript origin**:

   ```
   https://stockalarm.torproduction.com
   ```

5. Add **Authorised redirect URI** — this must match exactly, including the
   `/api/v1` prefix, because Better Auth is mounted there rather than at the
   default `/api/auth`:

   ```
   https://stockalarm.torproduction.com/api/v1/auth/callback/google
   ```

   For local development add a second redirect URI:

   ```
   http://localhost:8787/api/v1/auth/callback/google
   ```

6. Copy the client ID and secret, then:

   ```
   npx wrangler secret put GOOGLE_CLIENT_ID
   npx wrangler secret put GOOGLE_CLIENT_SECRET
   npx wrangler deploy
   ```

7. Confirm it took effect:

   ```
   curl https://stockalarm.torproduction.com/api/v1/health/ready
   ```

   `auth.google.available` flips to `true`. The provider is registered only
   when **both** secrets are present, so a half-configured client is inert
   rather than producing a broken sign-in button.

Sign-in then starts at `/api/v1/auth/sign-in/social` with `{"provider":"google"}`.

**Do not** put the client secret in `wrangler.jsonc` or `.dev.vars.example`.
For local development it belongs in `.dev.vars`, which is gitignored.


## 10. Refreshing the instrument directory

The directory lives in KV, not D1. There is no current nightly cron; refresh it manually
after adding an exchange or when preparing a new environment:

```
npx wrangler secret put ADMIN_TOKEN
curl -X POST https://stockalarm.torproduction.com/api/v1/admin/refresh-directory   -H "authorization: Bearer <token>"
```

Expect roughly: `entries 30991, shards 26, kvWrites 26` on a first run and
**`kvWrites 0`** on any run after that. A run that writes every shard means
the change comparison has broken; the KV budget is 1,000 writes/day.

Add an exchange by extending `SYNCED_EXCHANGES` in
`worker/src/app/instruments/directory-refresh.ts` and refreshing. Shards are
keyed by symbol, not by exchange, so nothing else has to change.
