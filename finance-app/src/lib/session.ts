/**
 * The signed-in user, for route handlers.
 *
 * Every data route starts with `const { userId } = await requireUser(req)`
 * and passes that id into every query it runs. The middleware has already
 * turned away requests without a valid session, but routes verify the cookie
 * again themselves rather than trusting a header the middleware set: a
 * forwarded `x-user-id` is one misconfigured matcher away from being
 * attacker-supplied, while the cookie's signature is not. It is one HMAC.
 *
 * With AUTH_MODE=none there is no cookie and no login: every request is the
 * one local user (src/lib/users.ts), and the routes scope their queries to
 * that user exactly as they would to a signed-in one.
 */
import type { NextRequest } from "next/server"
import { HttpError } from "@/lib/db"
import {
  SESSION_COOKIE,
  authenticate,
  readAuthMode,
  readSessionConfig,
  type SessionUser,
} from "@/lib/auth"
import { resolveLocalUser } from "@/lib/users"

export async function requireUser(req: NextRequest): Promise<SessionUser> {
  const mode = readAuthMode()
  if (!mode.ok) {
    console.error(`Auth is not configured: ${mode.reason}`)
    throw new HttpError(503, "Server is not configured for authentication")
  }

  if (mode.config === "none") return resolveLocalUser()

  const config = readSessionConfig()
  if (!config.ok) {
    console.error(`Auth is not configured: ${config.reason}`)
    throw new HttpError(503, "Server is not configured for authentication")
  }

  const user = await authenticate(config.config, req.cookies.get(SESSION_COOKIE)?.value)
  if (!user) {
    throw new HttpError(401, "Not authenticated")
  }
  return user
}
