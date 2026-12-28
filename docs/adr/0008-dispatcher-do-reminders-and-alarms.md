# ADR-0008: DispatcherDO owns reminders, with one alarm for nearest work

**Status:** Accepted for T001 · **Date:** 2026-09-27 · **Supersedes:** scheduler-owned portions of ADR-0001 and the legacy D1 review/notification execution model

## Context

The existing D1 reminder, occurrence, event, delivery, and inbox schemas were prepared for a cron/queue dispatcher but no dispatcher was implemented. The product now requires closed-page one-shot reminders, durable retry work, and no empty or periodic polling. Writing a plan to D1 and separately setting an alarm would permit a successful plan write with no wake-up.

## Decision

- D1 remains authoritative for accounts, saved items/lots, email verification, and append-only thesis versions.
- The stable, existing SQLite-backed `DispatcherDO` instance owns new reminder rules, exact thesis snapshots, occurrences, review completion/notes, in-app events, email outbox/retries, user email preferences, and item tombstones.
- Each request verifies ownership and the selected immutable thesis version in D1 before asking the DO to activate the rule. The DO validates the owner for every user-scoped operation and pins the snapshot.
- Rule/outbox writes and setting/deleting the next alarm are one SQLite DO transaction. One alarm targets the minimum due time, retry, or recovery action. External D1/Resend requests stay outside storage transactions.
- DO scheduler schema is additive and versioned. Legacy D1 scheduler tables remain unchanged and are not active copies of new events. No production-event migration is claimed.
- Item deletion uses an owner-scoped DO tombstone protocol. D1 and DO are not a shared transaction; a send already claimed/in flight may complete, but no later send is started after the tombstone is confirmed.
- Keep existing Queue/DLQ resources and bindings for now; T001 does not enqueue delivery work or add a second pipeline. Remove the unused nightly directory cron; KV catalog refresh remains an explicit protected manual operation.

## Consequences

- Operational backup/restore must account for D1 and DispatcherDO separately. Local tests use isolated storage and explicit console email/fake market data.
- Durable Objects have one alarm per instance and retry a throwing handler up to six times. The handler persists application backoff and terminal/ambiguous states so work remains scheduled or visible after platform retries.
- SQLite DO storage has its own row and storage billing; recheck current plan/limits before production launch. T003 owns backup, rollback, and live acceptance.

## Current primary references

- [SQLite-backed Durable Object Storage](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)
- [Durable Object Alarms](https://developers.cloudflare.com/durable-objects/api/alarms/)
- [Durable Object rules and concurrency](https://developers.cloudflare.com/durable-objects/best-practices/rules-of-durable-objects/)
- [Durable Object pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)
- [Resend idempotency keys](https://resend.com/docs/dashboard/emails/idempotency-keys)

The current Cloudflare docs describe one alarm per object, automatic at-least-once execution, six platform retries, SQLite storage/API support, and separate storage pricing. Resend's idempotency keys expire after 24 hours. Recheck provider behavior during T003; this ADR does not establish that a message reached a mailbox.
