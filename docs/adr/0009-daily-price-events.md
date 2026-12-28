# ADR-0009: Daily price events share DispatcherDO and remain owner-gated

**Status:** Accepted for the user's current private, personal use. Owner-only activation is deployed as Worker `0cf550dd-1dbb-4de9-81f6-bcdbc20f453e` at 100%, with all three price gates true. The natural AAPL rule/event/email acceptance remains pending from the user; broader-audience rights review is tracked by P001. **Date:** 2026-09-27 (updated 2026-10-01)

## Context

T002 needs one-shot daily OHLC conditions while preserving T001's review reminders, immutable strategy snapshots, email outbox, and no-cron operating model. A second scheduler or a D1 mirror would split alarm ownership and create cross-store partial writes. Live price events also require completed-session data, stable listing identity, unadjusted price semantics, corporate-action handling, and display rights; endpoint authentication alone cannot establish those properties.

## Decision

- Keep the stable SQLite-backed `DispatcherDO` and its single alarm. Add price rules, pinned strategy snapshots, per-listing/session work, validated observations, coverage gaps, events, and provider-budget state to that DO using additive schema v3 plus identity schema v4 migrations. Keep D1 as the source for accounts, listings, and append-only thesis versions; do not activate legacy D1 `price_targets` tables.
- Share one daily bar retrieval/evaluation across active rules for the same verified listing. Persist bounded backfill, retry, quota, and event/idempotency state; process external provider requests outside DO storage transactions. Time reminders and email recovery retain priority in the shared alarm handler. Keep `triggers.crons` empty.
- Compare upper rules against completed-session highs and lower rules against lows using decimal values and unadjusted USD bars. A verified price-basis change pauses affected rules for review/rearm; incomplete or unknown sessions create a gap, never a non-hit. Events pin the exact thesis version and record session/provider provenance.
- Select Alpha Vantage for the owner's private, personal, non-commercial monitoring, based on bounded successful AAPL requests and its terms. The live path requires a saved ISIN/FIGI and catalog issuer name and currently supports common stocks only. The adapter validates NASDAQ/NYSE, USD, issuer name, symbol, and CIK; it persists the first CIK mapping and blocks later CIK drift before evaluating bars. It records gaps when the requested completed session is missing. A 10:00 ET next-session check is operational timing; Alpha Vantage documents no exact publication SLA. Keep live selection behind explicit server-side rights/coverage attestations and an immutable `PRICE_EVENTS_OWNER_USER_ID` gate. The T002/F004 baseline had provider `disabled` and all gates false; T003 now selects `alpha-vantage` and enables all three gates for the reviewed owner only. The fake provider remains restricted to isolated local/test mode.
- Reserve three Alpha Vantage requests for each listing check (`SPLITS`, `OVERVIEW`, `TIME_SERIES_DAILY`). Persist rolling reservations plus a provider-wide next-permitted-at cooldown in `dispatcher_meta`; honor `Retry-After`, or conservatively defer for 24 hours without it. Cap the application at 5 requests/minute and 18 per rolling 24 hours, leaving 7 of the provider's free 25 daily requests for other/manual use. This is app policy, not a claimed provider minute quota; failed attempts consume the reservation. The shared alarm keeps time/email deadlines eligible while deferring Alpha work.
- Recover D1 and DispatcherDO separately. Schema v3 adds price-event storage; v4 adds saved security identity and provider CIK columns, preserves events/outbox, and blocks active Alpha rules for explicit identity revalidation/rearm. Local tests validate T001 preservation and v4 behavior. The deployed Worker contains this additive DO migration; Wrangler reports no pending D1 migrations. T003 has not inspected or restored production DO contents, and no recovery drill or production price event is claimed.

## Consequences

- T002's code, UI, and local criteria can be exercised in simulation. Isolated tests also select the real Alpha adapter against synthetic outbound responses and exercise the owner gate, CIK binding, shared cooldown, event/outbox, and deep link. T004 completed the bounded live adapter smoke against the saved AAPL listing after correcting per-request pacing. T003 deployed owner-only live events; a provider key alone cannot bypass server-side gates. The owner subsequently verified the original daily signal and email.
- The 2026-09-27 AAPL probe used four successful Alpha Vantage requests: daily compact OHLC, two split-history reads, and listing Overview. It verified the latest three completed bars through 2026-09-25 in US/Eastern, NASDAQ/USD/Common Stock metadata, and four split events including 2020-08-31 at 4:1. The probe stayed below the five-request task limit; no key or key-bearing URL was retained.
- Alpha Vantage's official free-service limit is 25 requests/day. The application uses 3 per listing check, 5/minute, and 18/rolling day, with 7 requests reserved for unrelated/manual activity. Compact history holds the latest 100 observations. Exact daily publication timing is undocumented; late data remains a visible coverage gap rather than a non-hit.
- The Alpha Vantage terms permit private, individual, personal non-commercial investment analysis and monitoring. Applying this clause to the owner's private alert use is an interpretation. It does not authorize organizational use, public display, or making data available to others.
- T002 implements owner-only HTTP and DispatcherDO checks, including event reads, manual price-email retries, and queued price-email delivery. T003 resolved the owner from the sole verified Google-linked account. The user confirmed on 2026-10-01 that he is the only current user and accepts the owner-only personal scope; the owner binding and rights attestation are now deployed for that scope. Do not treat this private-use interpretation as covering friends or all signed-in users; see P001 before broad access or friend price events.
- The manual adapter smoke command is `npm run probe:alpha-vantage -- <symbol> <NASDAQ|NYSE> <ISIN|FIGI> <saved_identity_value> "<saved_catalog_issuer_name>"`. Take identity and issuer from the exact saved listing's linked `instruments` row. It makes at most three live requests and stops at the first provider error; wait for reliable quota-reset evidence before any separately authorized future probe. The API key comes from the configured secret and never belongs in command arguments. The command is excluded from tests. T004's bounded three-call sequence is already accepted; T003 proposes no additional probe.
- The active T003 Worker reuses accepted F004 iteration 02 code and contains the accepted T004 pacing fix. The Alpha secret name, reviewed owner configuration, and all three price gates are present in the owner-only live configuration; no D1 migration was applied. The Worker carries additive DO v3/v4 startup migrations, whose T001-preservation behavior is proven locally; production DO contents and migration state were not inspected. T003 activation is complete and only the user's natural rule acceptance remains pending.

## Audience expansion gate

The user confirmed on 2026-10-01 that he is the only current user and accepts the owner-only personal Alpha scope. This ADR's activation decision covers that audience only; it does not grant Alpha-backed price data or derived price-event display to friends or the public. Friends may later use ordinary journal/reminder features separately. Before broad product opening or price events for friends, complete P001 — External service and audience-rights review. Recheck Alpha Terms of Service Section 2 and current request quotas at that time. Sharing/redistribution and financial-affiliation limits are separate from request quotas; buying a higher quota does not itself grant data-display rights. Until P001 resolves the actual audience, retain owner-only price gates.

### Historical provider evaluation before Alpha Vantage selection

- Twelve Data's public Basic plan described next-trading-day U.S. EOD, but `/splits` required Grow+ and the owner's derived-alert display right remained unresolved. An early AAPL request returned HTTP 200 without retained values; a later request with the supplied credential returned HTTP 401. The Alpha Vantage probe subsequently passed, so Twelve Data was not selected.
- Alpaca's Free plan and historical-bars docs described a technically promising SIP path and corporate actions, but no Alpaca request ran and owner-use terms/free endpoint entitlement were not established for this app. The bounded Alpha Vantage probe met the current selection need; Alpaca research stopped.
- Alpha Vantage's first local HTTPS attempt failed before an HTTP response. A later direct Node TLS probe returned four HTTP 200 responses and superseded that transport failure; no conclusion about a production Worker network path is implied.
- Finnhub `/quote` returned `h/l` and `/stock/candle?resolution=D` returned 403 during earlier investigation; those were not used as daily OHLC evidence.
## Provider references checked 2026-09-27

- [Twelve Data US equities coverage and EOD publication](https://support.twelvedata.com/en/articles/9935903-us-equities-market-data)
- [Twelve Data API documentation](https://twelvedata.com/docs)
- [Twelve Data adjusted prices](https://support.twelvedata.com/en/articles/5179064-are-the-prices-adjusted)
- [Twelve Data pricing and display rights](https://twelvedata.com/pricing)
- [Twelve Data credit costs](https://support.twelvedata.com/en/articles/5615854-credits)
- [Twelve Data terms](https://twelvedata.com/terms)
- [Alpaca market-data pricing](https://alpaca.markets/data)
- [Alpaca historical bars API](https://docs.alpaca.markets/us/reference/stockbars)
- [Alpaca corporate-actions API](https://docs.alpaca.markets/us/reference/corporateactions-1)
- [Alpaca market-data FAQ](https://docs.alpaca.markets/us/docs/market-data-faq)
- [Alpaca terms and conditions](https://s3.amazonaws.com/files.alpaca.markets/disclosures/library/TermsAndConditions.pdf)
- [Alpha Vantage API documentation](https://www.alphavantage.co/documentation/)
- [Alpha Vantage free service limits and support](https://www.alphavantage.co/support/)
- [Alpha Vantage terms of service](https://www.alphavantage.co/terms_of_service/)

## Provider-chain continuation — 2026-10-06

Alpha remains the configured production primary and the original AAPL rule keeps its
Alpha identity and idempotency scope. The local DispatcherDO now accepts an ordered set
of independently gated fallbacks: Alpaca, then Twelve Data. Each provider has separate
request reservations, cooldowns and persisted credential/entitlement denials; invalid
identity, unsafe price basis, or incomplete session data still stops evaluation. The
recovery scheduler compares cooldown and request-budget readiness across the full chain,
so a later denial cannot hide an earlier retry deadline. A persistent credential or
entitlement denial can be cleared only through the authenticated admin revalidation route
after corrected configuration is confirmed; this preserves reservations and cooldowns
and makes no provider call. No production setting or rule state changed during this
continuation.

The captured, sanitized paper Alpaca responses are replayed offline through the actual
asset, SIP-bar and corporate-action adapter. Its UUID is stored separately from Alpha's
CIK. The AAPL issuer comparison removes only a trailing `Common Stock` data descriptor;
class, ticker, exchange, currency, status and the UUID remain validated. Candidate
`.wrangler/candidates/f008-20261006-04/` enables only the paper Alpaca fallback and its
split-coverage/display-rights gates for the confirmed private single-owner scope. Deployed
F009 v37 remains Alpha-only; candidate preparation did not change production settings.

Twelve Data has a separately gated raw-daily adapter that requests
`/time_series` with `adjust=none`, verifies listing metadata against the saved issuer,
and reads `/splits` before evaluating bars. The published endpoint weights are 1 credit
for `/time_series` and 20 for `/splits`, so the adapter requires an independent verified
credit-budget gate. No Twelve Data request was made; the earlier key returned 401 and
historical split coverage remains unverified. Finnhub is not selectable because no
verified raw daily-bar adapter exists. The user-confirmed
private, single-owner scope remains the only price-event audience; this continuation
does not widen it.

## StockAlarm v1.0.0

The owner-only deployment uses Alpha Vantage with Alpaca fallback. Monitoring failures produce a separate, deduplicated warning linked to the item. Only a verified price hit creates a price event with a pinned strategy. See [monitoring warnings](../04-operations.md#monitoring-warnings).
