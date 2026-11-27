/**
 * AUTH_MODE=none: no login, one local user.
 *
 * What matters here is that turning the login off shows the right person's
 * data and nobody else's: an existing Google user keeps their tracker, two
 * users are never silently merged or picked between, and switching back to
 * Google sign-in later keeps the data. Plus the gate itself: none mode lets
 * everything through, and nothing short of AUTH_MODE=none does.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest"
import { NextRequest } from "next/server"
import { pool } from "@/lib/db"
import { DEFAULT_LOCAL_EMAIL, resolveLocalUser, signInWithGoogle } from "@/lib/users"
import { GET as getAccounts } from "@/app/api/accounts/route"
import { GET as session } from "@/app/api/auth/session/route"
import { middleware } from "@/middleware"
import { createAccount, createUser } from "./support/fixtures"
import { truncateAll } from "./support/database"
import { todayInAppTz } from "@/lib/dates"

const APP_URL = "http://localhost:3000"
const savedEnv = { ...process.env }

beforeEach(async () => {
  await truncateAll(pool)
  process.env.AUTH_MODE = "none"
  delete process.env.AUTH_LOCAL_EMAIL
})

afterEach(() => {
  process.env = { ...savedEnv }
})

afterAll(async () => {
  await pool.end()
})

/** A request with no cookie at all, as every request is in none mode. */
const anonymous = (path: string) => new NextRequest(`${APP_URL}${path}`)
const passedThrough = (res: Response) => res.headers.get("x-middleware-next") === "1"

async function userCount(): Promise<number> {
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM users`)
  return rows[0].n
}

async function accountNames(): Promise<string[]> {
  const res = await getAccounts(anonymous("/api/accounts"))
  expect(res.status).toBe(200)
  const body: { name: string }[] = await res.json()
  return body.map((account) => account.name).sort()
}

describe("resolving the local user", () => {
  it("creates and provisions one when nobody exists yet", async () => {
    const user = await resolveLocalUser()

    expect(user.email).toBe(DEFAULT_LOCAL_EMAIL)
    expect(await userCount()).toBe(1)

    const budgets = await pool.query(
      `SELECT count(*)::int AS n FROM monthly_budgets WHERE user_id = $1`,
      [user.userId]
    )
    expect(budgets.rows[0].n).toBe(12)

    const today = todayInAppTz()
    const snapshot = await pool.query(
      `SELECT starting_balance FROM monthly_balance_snapshot
        WHERE user_id = $1 AND month = $2 AND year = $3`,
      [user.userId, today.month, today.year]
    )
    expect(snapshot.rowCount).toBe(1)
  })

  it("is the same user on every later request", async () => {
    const first = await resolveLocalUser()
    const second = await resolveLocalUser()
    expect(second).toEqual(first)
    expect(await userCount()).toBe(1)
  })

  it("creates exactly one user when the first page load fires requests at once", async () => {
    const users = await Promise.all(Array.from({ length: 8 }, () => resolveLocalUser()))

    expect(new Set(users.map((user) => user.userId)).size).toBe(1)
    expect(await userCount()).toBe(1)
    const budgets = await pool.query(`SELECT count(*)::int AS n FROM monthly_budgets`)
    expect(budgets.rows[0].n).toBe(12)
  })

  it("uses the one existing Google user, with their data, and creates nobody", async () => {
    const owner = await createUser(pool, { email: "owner@gmail.com" })
    await createAccount(pool, { userId: owner.id, name: "Checking", type: "Bank" })

    const user = await resolveLocalUser()

    expect(user).toEqual({ userId: owner.id, email: "owner@gmail.com" })
    expect(await userCount()).toBe(1)
    expect(await accountNames()).toEqual(["Checking"])
  })

  it("refuses to pick between several users", async () => {
    await createUser(pool, { email: "a@gmail.com" })
    await createUser(pool, { email: "b@gmail.com" })

    await expect(resolveLocalUser()).rejects.toMatchObject({ status: 503 })
    const res = await getAccounts(anonymous("/api/accounts"))
    expect(res.status).toBe(503)
    expect(await userCount()).toBe(2)
  })

  it("uses AUTH_LOCAL_EMAIL to choose among several users, case-insensitively", async () => {
    const a = await createUser(pool, { email: "a@gmail.com" })
    const b = await createUser(pool, { email: "b@gmail.com" })
    await createAccount(pool, { userId: a.id, name: "A's account", type: "Bank" })
    await createAccount(pool, { userId: b.id, name: "B's account", type: "Bank" })

    process.env.AUTH_LOCAL_EMAIL = "  B@Gmail.com "

    expect((await resolveLocalUser()).userId).toBe(b.id)
    expect(await accountNames()).toEqual(["B's account"])
  })

  it("creates AUTH_LOCAL_EMAIL's user when it does not exist yet", async () => {
    await createUser(pool, { email: "someone-else@gmail.com" })
    process.env.AUTH_LOCAL_EMAIL = "me@gmail.com"

    const user = await resolveLocalUser()

    expect(user.email).toBe("me@gmail.com")
    expect(await userCount()).toBe(2)
    expect(await accountNames()).toEqual([])
  })

  it("keeps the data when Google sign-in is turned on later with the same email", async () => {
    process.env.AUTH_LOCAL_EMAIL = "me@gmail.com"
    const local = await resolveLocalUser()
    await createAccount(pool, { userId: local.userId, name: "Checking", type: "Bank" })

    // The local user has no google_sub, so a verified sign-in with the same
    // email links to it rather than creating a second, empty tracker.
    const signedIn = await signInWithGoogle({ sub: "google-sub-me", email: "me@gmail.com", name: "Me" })

    expect(signedIn.userId).toBe(local.userId)
    expect(await userCount()).toBe(1)
  })
})

describe("routes and middleware with AUTH_MODE=none", () => {
  it("serves data with no cookie and no Google settings at all", async () => {
    for (const key of [
      "AUTH_SECRET",
      "AUTH_ALLOWED_EMAILS",
      "GOOGLE_CLIENT_ID",
      "GOOGLE_CLIENT_SECRET",
      "AUTH_URL",
    ]) {
      delete process.env[key]
    }

    expect(passedThrough(await middleware(anonymous("/")))).toBe(true)
    expect(passedThrough(await middleware(anonymous("/api/accounts")))).toBe(true)
    expect((await getAccounts(anonymous("/api/accounts"))).status).toBe(200)
  })

  it("accepts the mode case-insensitively", async () => {
    process.env.AUTH_MODE = " None "
    expect(passedThrough(await middleware(anonymous("/api/accounts")))).toBe(true)
  })

  it("sends the sign-in pages back to the dashboard", async () => {
    for (const path of ["/login", "/api/auth/google", "/api/auth/google/callback"]) {
      const res = await middleware(anonymous(`${path}?next=/history`))
      expect(res.status, path).toBe(307)
      const location = new URL(res.headers.get("location")!)
      expect(location.pathname, path).toBe("/")
      expect(location.search, path).toBe("")
    }
  })

  it("tells the UI there is nothing to sign out of", async () => {
    const res = await session(anonymous("/api/auth/session"))
    expect(await res.json()).toEqual({ email: DEFAULT_LOCAL_EMAIL, mode: "none" })
  })
})

describe("AUTH_MODE other than none", () => {
  it("still requires a login when unset or google", async () => {
    for (const mode of [undefined, "", "google", "GOOGLE"]) {
      if (mode === undefined) delete process.env.AUTH_MODE
      else process.env.AUTH_MODE = mode
      expect((await middleware(anonymous("/api/accounts"))).status, String(mode)).toBe(401)
      expect((await getAccounts(anonymous("/api/accounts"))).status, String(mode)).toBe(401)
    }
    expect(await userCount()).toBe(0)
  })

  it("refuses everything on an unrecognised mode rather than guessing", async () => {
    for (const mode of ["off", "disabled", "false", "yes"]) {
      process.env.AUTH_MODE = mode
      expect((await middleware(anonymous("/api/accounts"))).status, mode).toBe(503)
      expect((await middleware(anonymous("/"))).status, mode).toBe(503)
      expect((await getAccounts(anonymous("/api/accounts"))).status, mode).toBe(503)
    }
    expect(await userCount()).toBe(0)
  })

  it("keeps the health check answering on an unrecognised mode", async () => {
    process.env.AUTH_MODE = "off"
    expect(passedThrough(await middleware(anonymous("/api/health")))).toBe(true)
  })
})
