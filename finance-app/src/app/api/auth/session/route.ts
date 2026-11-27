import { NextRequest, NextResponse } from "next/server"
import { handleRouteError } from "@/lib/api"
import { readAuthMode } from "@/lib/auth"
import { requireUser } from "@/lib/session"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * Who is signed in: `{ "email": "...", "mode": "google" | "none" }`, or 401.
 *
 * Read from the session cookie, not the database — it is what the session
 * says, which is what every other route acts on. With AUTH_MODE=none it is
 * the local user, and `mode` tells the UI there is nothing to sign out of.
 */
export async function GET(req: NextRequest) {
  try {
    const { email } = await requireUser(req)
    // requireUser has already refused an invalid AUTH_MODE.
    const mode = readAuthMode()
    return NextResponse.json({ email, mode: mode.ok ? mode.config : "google" })
  } catch (error) {
    return handleRouteError(error, "GET /auth/session")
  }
}
