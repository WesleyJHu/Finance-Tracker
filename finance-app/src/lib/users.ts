/**
 * Turning a Google identity into a row in `users`.
 *
 * Node only (it uses the pool), so it is imported by the callback route and
 * never by middleware.
 */
import type { PoolClient } from "pg"
import { HttpError, pool, withTransaction } from "@/lib/db"
import { SignInError, type GoogleIdentity } from "@/lib/google"
import { todayInAppTz } from "@/lib/dates"
import type { SessionUser } from "@/lib/auth"

const UNIQUE_VIOLATION = "23505"

/**
 * Finds the user for a Google identity, creating one on first sign-in.
 *
 * In order:
 *
 *   1. A user with this google_sub: the normal case for everyone after their
 *      first sign-in. Email and name are refreshed from Google.
 *   2. A user with this email and no google_sub yet: someone created ahead of
 *      time — the owner of the data that predates multi-user support, created
 *      by db/migrations/0002_multi_user.sql. Their google_sub is filled in, and
 *      from then on they are matched by (1). The caller has already required
 *      email_verified, without which anyone could create a Google account
 *      with the owner's address and inherit their data.
 *   3. A user with this email and a *different* google_sub: refused. It means
 *      the address now belongs to a different Google account than the one
 *      that first signed in with it (a deleted and re-created account, or a
 *      Workspace address reassigned). Handing over the old account's data on
 *      the strength of the email alone is exactly what google_sub prevents.
 *   4. Nobody: a new user, with their 12 budget rows and this month's opening
 *      snapshot, so the dashboard and the monthly job work for them at once.
 */
export async function signInWithGoogle(identity: GoogleIdentity): Promise<SessionUser> {
  // Two first sign-ins racing (a double-clicked button, two tabs) are
  // idempotent: every one of them ends up as the same user. Either both reach
  // step 4, and the loser hits a unique violation and retries, which finds the
  // winner's row in step 1; or the winner commits mid-lookup, and the loser
  // finds its row by email (see findOrCreate).
  for (let attempt = 0; ; attempt++) {
    try {
      return await withTransaction((client) => findOrCreate(client, identity))
    } catch (error) {
      const code = (error as { code?: string }).code
      if (code === UNIQUE_VIOLATION && attempt === 0) continue
      throw error
    }
  }
}

async function findOrCreate(client: PoolClient, identity: GoogleIdentity): Promise<SessionUser> {
  const bySub = await client.query(
    `SELECT id FROM users WHERE google_sub = $1 FOR UPDATE`,
    [identity.sub]
  )

  if (bySub.rowCount !== 0) return refreshUser(client, bySub.rows[0].id, identity)

  const byEmail = await client.query(
    `SELECT id, google_sub FROM users WHERE email = $1 FOR UPDATE`,
    [identity.email]
  )

  if (byEmail.rowCount !== 0) {
    const existing = byEmail.rows[0]

    // The same Google account, created by a concurrent first sign-in (a
    // double-clicked button, two tabs) that committed between the lookup by
    // google_sub above and this one. Each statement sees its own snapshot, so
    // the first missed the row and this one finds it. It is step 1, not a
    // conflict: without this the second click was refused as "linked to
    // Google account X, not X".
    if (existing.google_sub === identity.sub) return refreshUser(client, existing.id, identity)

    if (existing.google_sub !== null) {
      throw new SignInError(
        "conflict",
        `${identity.email} is linked to Google account ${existing.google_sub}, ` +
          `not ${identity.sub}. Refusing to sign in.`
      )
    }

    await client.query(
      `UPDATE users
          SET google_sub = $2, name = COALESCE($3, name), last_login_at = now()
        WHERE id = $1`,
      [existing.id, identity.sub, identity.name]
    )
    console.log(`Linked existing user ${identity.email} to their Google account`)
    return { userId: existing.id, email: identity.email }
  }

  const inserted = await client.query(
    `INSERT INTO users (google_sub, email, name, last_login_at)
     VALUES ($1, $2, $3, now())
     RETURNING id`,
    [identity.sub, identity.email, identity.name]
  )
  const userId: string = inserted.rows[0].id

  await provisionUser(client, userId)
  console.log(`Created user ${identity.email}`)

  return { userId, email: identity.email }
}

/** Step 1: a returning user. Email and name are refreshed from Google. */
async function refreshUser(
  client: PoolClient,
  userId: string,
  identity: GoogleIdentity
): Promise<SessionUser> {
  // The email is only refreshed when no other user holds it, so an address
  // moving between Google accounts cannot make this sign-in fail.
  const updated = await client.query(
    `UPDATE users
        SET email = CASE
              WHEN NOT EXISTS (SELECT 1 FROM users other WHERE other.email = $2 AND other.id <> $1)
              THEN $2 ELSE email END,
            name = COALESCE($3, name),
            last_login_at = now()
      WHERE id = $1
    RETURNING email`,
    [userId, identity.email, identity.name]
  )
  return { userId, email: updated.rows[0].email }
}

/** The local user's email when AUTH_LOCAL_EMAIL is unset and nobody exists yet. */
export const DEFAULT_LOCAL_EMAIL = "local@localhost"

/**
 * Who every request is when AUTH_MODE=none.
 *
 *   1. AUTH_LOCAL_EMAIL is set: the user with that email, created if missing.
 *   2. Exactly one user exists: that one. This is the common case of someone
 *      who used Google sign-in and then turned it off — they see their
 *      existing data, with nothing to configure.
 *   3. Nobody exists: a new user, DEFAULT_LOCAL_EMAIL.
 *   4. Several users exist: refused. Picking one silently would show one
 *      person's finances to whoever opens the app, so AUTH_LOCAL_EMAIL must
 *      say whose.
 *
 * A user created here has no google_sub, so if Google sign-in is turned on
 * later, a verified sign-in with the same email links to it (case 2 of
 * signInWithGoogle) and keeps the data.
 *
 * Looked up on every request rather than cached: it is one indexed query, and
 * a cache would go stale the moment someone edited `users` by hand.
 */
export async function resolveLocalUser(): Promise<SessionUser> {
  const configured = process.env.AUTH_LOCAL_EMAIL?.trim().toLowerCase()
  if (configured) return findOrCreateLocalUser(configured)

  const { rows } = await pool.query<{ id: string; email: string }>(
    `SELECT id, email FROM users ORDER BY created_at, id LIMIT 2`
  )

  if (rows.length === 1) return { userId: rows[0].id, email: rows[0].email }

  if (rows.length > 1) {
    console.error(
      "AUTH_MODE=none, but there is more than one user. Set AUTH_LOCAL_EMAIL " +
        "to the email whose data this app should show."
    )
    throw new HttpError(503, "Server is not configured for authentication")
  }

  return findOrCreateLocalUser(DEFAULT_LOCAL_EMAIL)
}

async function findOrCreateLocalUser(email: string): Promise<SessionUser> {
  const existing = await pool.query<{ id: string }>(`SELECT id FROM users WHERE email = $1`, [
    email,
  ])
  if (existing.rowCount !== 0) return { userId: existing.rows[0].id, email }

  return withTransaction(async (client) => {
    // ON CONFLICT, not a unique-violation retry: the first page load fires
    // several API calls at once, and all of them arrive here. The losers wait
    // for the winner's commit, insert nothing, and read its row below.
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO users (email) VALUES ($1)
       ON CONFLICT (email) DO NOTHING
       RETURNING id`,
      [email]
    )

    if (inserted.rowCount !== 0) {
      const userId = inserted.rows[0].id
      await provisionUser(client, userId)
      console.log(`Created local user ${email} (AUTH_MODE=none)`)
      return { userId, email }
    }

    const winner = await client.query<{ id: string }>(`SELECT id FROM users WHERE email = $1`, [
      email,
    ])
    return { userId: winner.rows[0].id, email }
  })
}

/**
 * What a new user needs before the app works for them: what db/seed.sql used
 * to create once for the whole database.
 *
 * - 12 monthly_budgets rows at 0. Settings edits them; the monthly job fails
 *   for a user with no row for the month it is opening.
 * - This month's snapshot, opening at 0. The dashboard's Remaining Budget
 *   reads it, and the monthly job reads it as "last month" on the 1st.
 *   starting_balance is defined as last month's ending balance plus this
 *   month's budget, and both are 0 for someone who has just arrived.
 */
export async function provisionUser(client: PoolClient, userId: string): Promise<void> {
  await client.query(
    `INSERT INTO monthly_budgets (user_id, month, base_budget)
     SELECT $1, month, 0 FROM generate_series(1, 12) AS month
     ON CONFLICT (user_id, month) DO NOTHING`,
    [userId]
  )

  const today = todayInAppTz()
  await client.query(
    `INSERT INTO monthly_balance_snapshot (user_id, starting_balance, month, year)
     VALUES ($1, 0, $2, $3)
     ON CONFLICT (user_id, month, year) DO NOTHING`,
    [userId, today.month, today.year]
  )
}
