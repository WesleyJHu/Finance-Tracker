/**
 * Rolls the balance snapshot forward at the start of a new month.
 *
 * For each user: closes out the previous month (writes its ending_balance),
 * opens the current month (writes its starting_balance), then zeroes their
 * accounts that reset monthly.
 *
 * worker.mjs runs this daily and at startup rather than only on the 1st, so a
 * missed run is caught up instead of lost for the month. A user who has already
 * been rolled over is skipped, and a late rollover keeps the charges made since
 * the 1st, so it is safe to run by hand at any time.
 *
 * One transaction per user, not one for the whole run. A user whose rollover
 * fails (no budget row for the month, say) is rolled back completely and the
 * rest still roll over; the run then exits non-zero naming who failed, so the
 * worker log shows it. Re-running after fixing it is safe for everyone else,
 * by the idempotency above.
 *
 * starting_balance is DEFINED AS the previous month's ending_balance plus this
 * month's base_budget. src/app/page.tsx depends on that definition and must
 * not add base_budget again. See the header of db/schema.sql.
 */
import type { PoolClient } from "pg"
import { pool, withTransaction } from "@/lib/db"
import { monthEndingBalance, snapshotStartingBalance } from "@/lib/accounting"
import { monthRange, previousMonth, todayInAppTz } from "@/lib/dates"

type Period = { year: number; month: number }
type User = { id: string; email: string }

async function processMonthlyBalanceSnapshot() {
  const today = todayInAppTz()
  const current = { year: today.year, month: today.month }
  // Derived from the ET date, not Date#getMonth(), which resolves in the host
  // timezone and disagreed with the ET month derived four lines earlier.
  const previous = previousMonth(current)

  console.log(`Current month: ${current.month}/${current.year}`)
  console.log(`Previous month: ${previous.month}/${previous.year}`)

  const { rows: users } = await pool.query<User>(`SELECT id, email FROM users ORDER BY created_at, id`)
  console.log(`Rolling over ${users.length} user(s)`)

  const failures: string[] = []

  for (const user of users) {
    try {
      await withTransaction((client) => rollOverUser(client, user, previous, current))
    } catch (error) {
      console.error(`[${user.email}] rollover failed and was rolled back:`, error)
      failures.push(user.email)
    }
  }

  if (failures.length > 0) {
    throw new Error(
      `Rollover failed for ${failures.length} of ${users.length} user(s): ${failures.join(", ")}`
    )
  }

  console.log("Monthly balance snapshot processing completed successfully")
}

async function rollOverUser(client: PoolClient, user: User, previous: Period, current: Period) {
  const log = (message: string) => console.log(`[${user.email}] ${message}`)

  // ---------------------------------------------------------------
  // 1. Close out the previous month
  // ---------------------------------------------------------------
  const previousRange = monthRange(previous.year, previous.month)

  // Half-open date range instead of EXTRACT(), so the (user_id, date) index is used.
  const totals = await client.query(
    `
    SELECT
      COALESCE(SUM(amount) FILTER (WHERE category = 'income'), 0)  AS income,
      COALESCE(SUM(amount) FILTER (WHERE category <> 'income'), 0) AS expenses
    FROM transactions
    WHERE user_id = $1 AND date >= $2 AND date < $3
    `,
    [user.id, previousRange.start, previousRange.end]
  )

  const previousSnapshot = await client.query(
    `SELECT starting_balance, ending_balance FROM monthly_balance_snapshot
      WHERE user_id = $1 AND month = $2 AND year = $3
      FOR UPDATE`,
    [user.id, previous.month, previous.year]
  )

  // Already done? ending_balance is the marker: only this job writes it, in the
  // same transaction as the account reset. The current month's row is not
  // proof, because editing the budget in Settings can create it first. FOR
  // UPDATE above makes a second concurrent run wait and then see it.
  //
  // With no previous row there is nothing to close, and a current row means
  // the user signed up this month or was already opened by an earlier run.
  if (previousSnapshot.rowCount !== 0) {
    if (previousSnapshot.rows[0].ending_balance !== null) {
      log("Already rolled over, skipping")
      return
    }
  } else {
    const currentSnapshot = await client.query(
      `SELECT 1 FROM monthly_balance_snapshot
        WHERE user_id = $1 AND month = $2 AND year = $3`,
      [user.id, current.month, current.year]
    )
    if (currentSnapshot.rowCount !== 0) {
      log("Nothing to roll over, skipping")
      return
    }
  }

  // rows[0] used to be dereferenced unguarded, so the very first run always
  // died with a TypeError — 16 lines before the "this might be the first run"
  // message that was supposed to handle it.
  let previousStartingBalance = 0
  if (previousSnapshot.rowCount === 0) {
    log(
      `No snapshot for ${previous.month}/${previous.year} — treating its ` +
        `starting balance as 0. This is expected on the first ever run.`
    )
  } else {
    previousStartingBalance = Number(previousSnapshot.rows[0].starting_balance)
  }

  const previousEndingBalance = monthEndingBalance(
    previousStartingBalance,
    Number(totals.rows[0].income),
    Number(totals.rows[0].expenses)
  )

  log(
    `Previous month: start ${previousStartingBalance.toFixed(2)}, ` +
      `income ${Number(totals.rows[0].income).toFixed(2)}, ` +
      `expenses ${Number(totals.rows[0].expenses).toFixed(2)}, ` +
      `end ${previousEndingBalance.toFixed(2)}`
  )

  if (previousSnapshot.rowCount !== 0) {
    await client.query(
      `UPDATE monthly_balance_snapshot
          SET ending_balance = $1
        WHERE user_id = $2 AND month = $3 AND year = $4`,
      [previousEndingBalance, user.id, previous.month, previous.year]
    )
  }

  // ---------------------------------------------------------------
  // 2. Open the current month
  // ---------------------------------------------------------------
  const budget = await client.query(
    `SELECT base_budget FROM monthly_budgets WHERE user_id = $1 AND month = $2`,
    [user.id, current.month]
  )
  if (budget.rowCount === 0) {
    // Every user gets all 12 rows when they first sign in (src/lib/users.ts),
    // so this means rows were deleted by hand.
    throw new Error(
      `No monthly_budgets row for month ${current.month}. Saving that month's ` +
        `budget in Settings creates it.`
    )
  }

  const baseBudget = Number(budget.rows[0].base_budget)
  const startingBalance = snapshotStartingBalance(previousEndingBalance, baseBudget)

  log(
    `Current month: carryover ${previousEndingBalance.toFixed(2)} + ` +
      `budget ${baseBudget.toFixed(2)} = starting ${startingBalance.toFixed(2)}`
  )

  // Upsert rather than check-then-insert, which was a TOCTOU that could
  // produce two rows for the same period before the unique constraint existed.
  await client.query(
    `
    INSERT INTO monthly_balance_snapshot (user_id, starting_balance, month, year)
    VALUES ($1, $2, $3, $4)
    ON CONFLICT (user_id, month, year)
    DO UPDATE SET starting_balance = EXCLUDED.starting_balance
    `,
    [user.id, startingBalance, current.month, current.year]
  )

  // ---------------------------------------------------------------
  // 3. Reset the accounts that zero out monthly
  // ---------------------------------------------------------------
  // This deliberately does NOT re-derive balances from transactions. The API
  // already decrements accounts.balance as each transaction is created, so
  // the previous `balance - spent` here subtracted the same spending twice
  // and silently corrupted every non-credit account when run mid-month.
  // Non-credit balances now simply carry forward.
  //
  // "Zero" means zero as of the 1st: expenses dated this month are kept, so a
  // late run does not erase them (nor, at midnight, a recurring payment applied
  // just before it). Income never moves balance; see transactionDeltas.
  //
  // The rows are locked by a statement of their own, in the id order the API
  // uses, so the UPDATE's sum sees any transaction the lock waited for.
  //
  // Matching is by substring, consistent with the rest of the codebase: the
  // old exact `type = 'credit'` never matched an account typed "Credit Card",
  // which is the literal placeholder shown in the create-account form.
  await client.query(
    `SELECT id FROM accounts
      WHERE user_id = $1
        AND (type ILIKE '%credit%' OR type ILIKE '%brokerage%')
      ORDER BY id
      FOR UPDATE`,
    [user.id]
  )

  const reset = await client.query(
    `UPDATE accounts a
        SET balance = target.balance
       FROM (
         SELECT acc.id, -COALESCE(SUM(t.amount), 0) AS balance
           FROM accounts acc
           LEFT JOIN transactions t
             ON t.account_id = acc.id
            AND t.user_id = acc.user_id
            AND t.date >= $2
            AND t.category <> 'income'
          WHERE acc.user_id = $1
            AND (acc.type ILIKE '%credit%' OR acc.type ILIKE '%brokerage%')
          GROUP BY acc.id
       ) target
      WHERE a.id = target.id
        AND a.balance IS DISTINCT FROM target.balance
    RETURNING a.name, a.type, a.balance`,
    [user.id, monthRange(current.year, current.month).start]
  )

  for (const account of reset.rows) {
    log(`Reset ${account.name} (${account.type}) → ${Number(account.balance).toFixed(2)}`)
  }
  log(`Reset ${reset.rowCount} account(s)`)
}

processMonthlyBalanceSnapshot()
  .then(() => pool.end())
  .then(() => {
    console.log("Script completed successfully")
    process.exit(0)
  })
  .catch(async (error) => {
    console.error("Monthly balance snapshot processing failed:", error)
    await pool.end().catch(() => {})
    process.exit(1)
  })
