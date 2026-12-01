# Scheduled jobs

Two one-shot scripts, both scheduled by [`worker.mjs`](../worker.mjs), which runs
as the `worker` service in [`docker-compose.yml`](../docker-compose.yml).

You do not need cron, Task Scheduler, or PM2. **Do not run these under PM2** —
it restarts a process when it exits, and these exit on purpose, so
`pm2 start npm -- run process-monthly-snapshot` produces an endless loop of
monthly snapshots.

Both are safe to run by hand at any time, and safe to run twice.

| Script | Schedule | npm script |
|---|---|---|
| `process-recurring-payments.ts` | daily, midnight ET | `npm run process-recurring` |
| `process-monthly-balance-snapshot.ts` | daily, midnight ET, and at worker startup; acts once per month | `npm run process-monthly-snapshot` |

`worker.mjs` runs jobs through a single queue rather than concurrently. Both
fire at midnight, and they both write `accounts.balance`; running
them at the same time left the result dependent on which finished first.

## process-recurring-payments

Applies every recurring payment whose day of the month is today, for every
user in one pass.

- Each payment carries its own `user_id`, which goes onto the transaction it
  generates and into the account lookup. The composite foreign keys mean its
  account can only be its own user's.
- The due day is **clamped to the length of the month**, so a payment set to the
  31st fires on the 28th of February rather than never firing at all. Each
  payment fires exactly once per month, always.
- Idempotent by database constraint, not by application logic. The insert is
  `ON CONFLICT (recurring_payment_id, period_year, period_month) DO NOTHING`,
  and the balance update is skipped when nothing was inserted — so a container
  restart, a double cron fire, or a manual re-run cannot double-charge.
- Dates are the ET calendar date. Using a UTC instant put any run after 20:00 ET
  on tomorrow's date, which lands in the wrong month on the 30th and 31st.
- `recurring_payments.category` is `varchar` in Title Case;
  `transactions.category` is the lowercase enum `public."Category"`. The script
  lowercases on the way across. That conversion is load-bearing — without it the
  insert throws.
- Exits non-zero on failure, so the worker can see it.

## process-monthly-balance-snapshot

Rolls the ledger over at the start of a new month, in one transaction:

1. Closes out the previous month — writes its `ending_balance` as
   `starting_balance + income - expenses`.
2. Opens the current month — writes `starting_balance` as the previous month's
   ending balance **plus this month's `base_budget`**. `src/app/page.tsx` depends
   on that definition and must not add the budget again. See the header of
   [`db/schema.sql`](../db/schema.sql).
3. Resets the accounts that start each month at zero, keeping any expenses
   already dated this month — anything whose type contains
   `credit` or `brokerage`, matched by substring so an account typed
   "Credit Card" is caught.

It deliberately does **not** re-derive balances from transactions. The API
already decrements `accounts.balance` as each transaction is created, so the
old `balance - spent` here subtracted the same spending twice. Non-credit
balances now carry forward month to month, like a real bank account — you will
notice this on the 1st, when they no longer drop.

A user whose previous month already has an `ending_balance` is skipped, so the
daily run acts once per month and catches up after a missed 1st. Consequently a
re-run does not recompute a closed month.

The first ever run has no previous snapshot to read; it treats that month's
starting balance as 0 and says so. It requires a `monthly_budgets` row for the
current month, which every user gets at sign-up.

**It runs once per user, each in its own transaction.** One user's failure (a
deleted budget row, say) rolls back only their rollover; everyone else still
rolls over, and the job then exits non-zero naming who failed. Re-running it
after the fix is safe for everyone, by the idempotency above.

## Running by hand

```bash
cd finance-app
npm run process-recurring
npm run process-monthly-snapshot
```

Or inside the running stack. The runtime image ships these bundled rather than
as TypeScript, so there is no `npm run` there:

```bash
docker compose exec worker node dist/scripts/process-recurring-payments.mjs
docker compose exec worker node dist/scripts/process-monthly-balance-snapshot.mjs
```

Both read `DATABASE_URL` from the environment, falling back to
`finance-app/.env.local`. A real environment variable always wins, so compose
is unaffected.

## Tests

`tests/integration/recurring-payments.test.ts` and
`tests/integration/monthly-snapshot.test.ts` run both scripts as real
subprocesses against a throwaway database, and assert the idempotency
guarantees above. See the root [README](../README.md#tests).
