# StockAlarmService

An investment thesis and review reminder service. You record *why* you bought or watched
something, and it brings that reasoning back to you on a schedule you chose — through the
channels you chose, or through none at all.

Not a broker. Not an advisor. A decision journal with a scheduler attached.

## Start here

| Document | What it is |
|---|---|
| **[docs/00-consolidated-spec.md](docs/00-consolidated-spec.md)** | **The single source of truth.** Read this first |
| [docs/01-addendum-source.md](docs/01-addendum-source.md) | The original addendum, verbatim. Never edited |
| [docs/02-assumptions.md](docs/02-assumptions.md) | Every inferred requirement and open question |
| [docs/03-traceability.md](docs/03-traceability.md) | Acceptance criteria to phase to proving test |
| [docs/04-operations.md](docs/04-operations.md) | Runbook, secrets, budgets, diagnosing a missing notification |
| [docs/adr/](docs/adr/) | Why the load-bearing decisions were made |

> **Note on provenance.** The project began as a single *addendum* — a delta against a base
> specification that was never delivered and does not exist. `00-consolidated-spec.md`
> reconstructs that base and merges the addendum into it. Requirements are tagged **[A]**
> (from the addendum), **[R]** (reconstructed) or **[D]** (deliberate deviation), so it is
> always visible which requirements are original and which are inferred.

## Stack

TypeScript on Cloudflare Workers · D1 (SQLite) + Drizzle for account and portfolio data ·
SQLite-backed Durable Objects for review scheduling, daily price events, and email outbox · React 19 PWA ·
Resend · OneSignal · Finnhub · Alpha Vantage · Alpaca. Daily checks and reminders share one persistent alarm.

Runs entirely within the Cloudflare free tier. No Docker, no .NET, no local database.

## Quick start

```bash
npm ci
npm run dev                         # safe local config, fake data, console mail, local migrations
```

Then `npm test` (Vitest inside `workerd`, with real bindings) and `npm run lint`.

`npm run lint` is not cosmetic here: it enforces that the domain layer never imports a
provider (spec FR-0A8) and never reads an ambient clock (NFR-05). Both are CI gates.

## Two things worth knowing before you read the code

**A review plan is not a notification.** They are separate records with separate lifecycles.
T001 implements one-shot reviews in the DispatcherDO. A reminder can exist with a date and
no delivery at all — visible in the item history, silent everywhere else. The `channels` value is deliberately three-state:
`NULL` means inherit, `[]` means explicitly silent, and a non-empty array overrides.
Collapsing those states breaks three acceptance criteria at once. See
[ADR-0007](docs/adr/0007-channels-null-vs-empty.md).

StockAlarm supports in-app, email and push reminders. The old D1/cron dispatch plan is superseded by
[ADR-0008](docs/adr/0008-dispatcher-do-reminders-and-alarms.md).

## StockAlarm v1.0.0

[StockAlarm](https://stockalarm.torproduction.com) is in personal use. Daily price monitoring
is restricted to the owner. A rule keeps the strategy version selected when it was saved.
Open the event to see the original strategy and the daily evidence that triggered it.

The owner verified a daily price event with its matching email, and a separate scheduled
review delivered to an iPhone that opened the pinned strategy. In-app, push and email
notifications use the channels selected for each rule. Blocked checks, repeated provider
failures and missed sessions can generate a separate warning that links to the item.
Silent rules stay silent.

Use the [production runbook](docs/04-operations.md#production-configuration) to verify
a release. Running `npm run deploy` alone builds and validates the candidate without publishing it.
See [ADR-0009](docs/adr/0009-daily-price-events.md) for the daily price contract.
