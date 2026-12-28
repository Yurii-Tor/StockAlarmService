# ADR-0005: OneSignal Web Push replaces APNs

**Status:** Accepted · **Date:** 2026-09-03 · **Relates to:** ASM-004, FR-080, FR-085, criterion 10

## Context

§E.1 specifies "APNs with registered device tokens". APNs requires a native iOS app, an Apple Developer account, and a Mac to build on — none of which apply (ASM-002). The user directed that OneSignal be used instead.

One thing had to be checked rather than assumed: the App Store app named **"OneSignal Push Notification" is a *sender* utility for developers**, not a receiver. It cannot receive notifications from our app. So "install OneSignal from the App Store and get our pushes" is not a working path.

The path that does work is **OneSignal Web Push** against our PWA.

## Decision update — 2026-10-06 (T005)

The alias design below is superseded. Current OneSignal documentation says Web SDK Identity Verification is not supported; `OneSignal.login(external_id)` is therefore not a verified account-binding mechanism. Public Web SDK access plus a known StockAlarm user ID could let a caller associate a subscription with that account.

StockAlarm now binds each provider-issued OneSignal Subscription ID through an authenticated StockAlarm API request. The Worker takes the owner only from the verified server session, stores the mapping in D1, and the Dispatcher targets those server-held IDs with `include_subscription_ids`. The Web SDK does not call `login`, `logout`, `addEmail`, or `addSms`, and StockAlarm does not enable external-ID identity verification. A caller cannot submit a StockAlarm owner ID or OneSignal alias.

The mapping uses a new additive `push_device_bindings` table; the legacy `push_subscriptions` table is retained but is not a delivery source. Logout first opts out this installation when the SDK is available and detaches its server mapping before the existing Better Auth sign-out flow revokes the session. An accepted or already in-flight provider request cannot be recalled.

```json
POST https://api.onesignal.com/notifications
Authorization: Key <REST_API_KEY>

{ "app_id": "...", "target_channel": "push",
  "include_subscription_ids": ["<server-held Subscription ID>"],
  "idempotency_key": "<stable UUIDv4 for this outbox row>",
  "headings": {"en": "..."}, "contents": {"en": "..."},
  "url": "<original event deep link>" }
```

The Dispatcher creates one SQLite push outbox row in the same transaction as the review/price notification event, reuses its UUIDv4 idempotency key for retries, honors `Retry-After`, and stops automatic retry within OneSignal's documented 30-day idempotency window. HTTP 200 with a valid notification UUID is accepted. The documented no-send shape (`id: ""` with the no-subscribers error) is recorded as `no_push_subscription`; malformed, unreadable, or unknown HTTP 200 responses remain uncertain and retry with the same idempotency key. Provider waits are bounded, 400/401/403 remain terminal, and retryable responses follow bounded backoff.

Verified official references on 2026-10-06: [OneSignal Web SDK v16 reference](https://documentation.onesignal.com/docs/en/web-sdk-reference), [Identity Verification support](https://documentation.onesignal.com/docs/en/identity-verification), [service-worker setup](https://documentation.onesignal.com/docs/en/onesignal-service-worker), [iOS Web Push requirements](https://documentation.onesignal.com/docs/en/web-push-for-ios), and the [OneSignal API/client idempotency notes](https://github.com/OneSignal/onesignal-node-api).

## Implementation correction — 2026-10-08 (T005 R1–R5)

The approved targeting model remains server-held OneSignal Subscription IDs. Registration now requires the authenticated Better Auth session, a server-issued HttpOnly installation cookie, and the current per-session registration generation. D1 never transfers a subscription to another active session because a caller knows its UUID. A new session can reclaim a previously bound ID only when the same installation cookie is present and the former owning session has ended. The subscription row records its session and only a hash of the installation cookie; neither the cookie nor its hash is returned to JavaScript or written to logs. Dispatcher targeting joins the binding to a live Better Auth session, so a revoked session cannot receive new fan-out even if best-effort detach failed. Detach advances the session generation in the same D1 batch that disables its bindings, which rejects delayed registration requests. OneSignal SDK identity login remains unused; the Web SDK does not support JWT identity verification, and a public `login(external_id)` would not prove StockAlarm account ownership.

Logout does not initialize or wait for the optional OneSignal SDK. It drains outstanding registration requests for a bounded interval, attempts the server detach, and always proceeds to Better Auth session revocation. Detach and sign-out requests have deadlines. If server sign-out cannot be confirmed, the UI keeps the user signed in and allows a retry. The Web SDK loader removes failed scripts and queued callbacks and times out a stalled initialization so Retry can begin a new attempt. iPhone Home Screen instructions are checked before Push API availability, so an uninstalled iPhone can still find the installation path.

The generated StockAlarm worker precaches its public HTML shell and referenced build assets, excludes deployment metadata such as `/_headers`, and embeds the same build ID in the HTML and worker. Navigation responses from a different build are replaced by this worker's own cached shell. Offline shell and asset lookups use only the active worker's cache; an old worker therefore cannot combine a new HTML shell with old hashed assets while an update waits.

For OneSignal results, a valid non-empty UUID `id` confirms message creation. The recognized no-send response is exactly an empty `id` plus the documented `errors: ["All included players are not subscribed"]` sentinel. A successful HTTP status with unreadable JSON, a missing or invalid ID, or an unknown error shape is an uncertain retryable outcome using the outbox row's same key. Request waits are bounded. Retry-After, terminal credential/validation errors, the 30-day idempotency window, and independent email/in-app work remain in force. A retry cap reached while the result is still uncertain requires manual review instead of being reported as a definite provider rejection.

Verified current official references on 2026-10-08: [OneSignal Identity Verification](https://documentation.onesignal.com/docs/en/identity-verification) states that JWT identity verification does not support the Web SDK; [Create message API](https://documentation.onesignal.com/reference/create-message) documents Subscription ID targeting, the 20,000-recipient limit, and the distinction between an accepted notification ID and a no-message response; the [OneSignal Node API client reference](https://github.com/OneSignal/node-onesignal/blob/main/DefaultApi.md) documents the empty-ID no-send shape, its no-subscribers sentinel, UUID success IDs, and 30-day idempotency behavior.

## Original decision and implementation note — 2026-09-03 (superseded)

The first implementation proposal delivered push through the **OneSignal REST API**, targeting users by the alias OneSignal calls `external_id`, which would be set to our own `users.id`.

```
POST https://api.onesignal.com/notifications
Authorization: Key <REST_API_KEY>

{ "app_id": "...", "target_channel": "push",
  "include_aliases": { "external_id": ["<users.id>"] },
  "headings": {"en": "..."}, "contents": {"en": "..."}, "url": "<deep link>" }
```

Exactly one targeting method per request. The original proposal had the frontend bind the alias with `OneSignal.login(user.id)` after sign-in. T005 replaces it with the per-subscription decision above.

**Original response mapping (superseded by the October 8 correction above):**

| Response | Delivery outcome |
|---|---|
| 200 **with** `id` | `sent`; store `id` as `provider_message_id` |
| 200 **without** `id` | Originally treated as `no_push_subscription`; current handling skips only the documented empty-ID no-subscriber shape and retries malformed/unknown outcomes as uncertain |
| 400 / 401 / 403 | terminal `failed` |
| 429 / 5xx / timeout | retryable with backoff |

OneSignal's current API documentation says a 200 without an `id` means no message was created, typically because the target audience has no valid subscriptions. The implementation additionally checks the documented no-subscriber response shape: a missing or malformed response is not treated as confirmed no-target evidence. The explicit skip reason keeps criterion 10's diagnostics useful without inventing certainty from an unreadable response.

## Original platform guidance — corrected 2026-10-06

Delivering to an iPhone requires iOS/iPadOS 16.4+, HTTPS, a manifest with `display: standalone`, the OneSignal service worker, and a Home Screen installation launched as a web app. The permission prompt must follow a direct user gesture. Current WebKit guidance says each web app's permission is managed in iOS/iPadOS Notifications Settings; StockAlarm does not assume that reinstalling is required to recover from denial.

Therefore:

- The UI feature-detects service worker, Push API and Notification support; on iOS/iPadOS it requires standalone mode and shows Apple's current Add to Home Screen instructions.
- **Email and the in-app inbox are the reliable channels on iOS; push is best-effort.** The spec already anticipated this — FR-087 requires the inbox to record the event even when every external channel fails.
- Desktop browsers and Android need no install and behave normally.

The worker scopes remain separate: StockAlarm's root worker owns `/` and the OneSignal SDK worker is served at `/push/onesignal/` with that exact scope. The root worker explicitly bypasses `/push/onesignal/` and never caches API/auth/account/event responses.

## Future

Swapping OneSignal for direct Web Push (VAPID) or a native app with APNs is an adapter change behind `NotificationChannel`. No domain code moves.
