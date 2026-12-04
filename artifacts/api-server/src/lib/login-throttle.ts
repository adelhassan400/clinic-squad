import type { Request } from "express";
import { createHash } from "crypto";
import { and, eq, gte, or, sql } from "drizzle-orm";
import { db, authEventsTable } from "@workspace/db";

/**
 * Brute-force protection for POST /auth/login.
 *
 * State lives in the existing auth_events table (one "login_failed" row per
 * wrong-password attempt), so it is shared by every API instance and needs no
 * new table, column or migration. The block is a sliding window, not a
 * lockout: once the oldest counted failure is older than the window it stops
 * counting and the block lifts on its own.
 *
 * Three independent limits, so no single spoofable value defeats them:
 *   - account + IP: one client hammering one account;
 *   - account alone (higher): many IPs against one account. This one cannot be
 *     bypassed by forging the client IP;
 *   - IP alone (highest): one client spraying many accounts.
 *
 * Unknown e-mail addresses are tracked under a hashed placeholder subject, so
 * an existing and a non-existing account behave the same (same 401, same 429
 * after the same number of tries).
 */
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOGIN_MAX_PER_ACCOUNT_AND_IP = 5;
export const LOGIN_MAX_PER_ACCOUNT = 20;
export const LOGIN_MAX_PER_IP = 50;

export const THROTTLED_MESSAGE = "Too many login attempts. Please try again later.";

/**
 * The real client address. Vercel sets x-vercel-forwarded-for itself and a
 * caller cannot forge it; elsewhere fall back to the first x-forwarded-for hop.
 */
export function getClientIp(req: Request): string | null {
  const vercel = req.headers["x-vercel-forwarded-for"];
  const vercelValue = Array.isArray(vercel) ? vercel[0] : vercel;
  if (typeof vercelValue === "string" && vercelValue.trim().length > 0) {
    return vercelValue.split(",")[0]!.trim();
  }
  const fwd = req.headers["x-forwarded-for"];
  if (typeof fwd === "string" && fwd.length > 0) return fwd.split(",")[0]!.trim();
  if (Array.isArray(fwd) && fwd.length > 0) return fwd[0] ?? null;
  return req.ip ?? null;
}

/** Subject recorded for an e-mail that has no account. Never stores the address. */
export function unknownLoginSubject(normalizedEmail: string): string {
  return `unknown:${createHash("sha256").update(normalizedEmail).digest("hex").slice(0, 24)}`;
}

export type LoginThrottleResult =
  | { blocked: false }
  | { blocked: true; retryAfterSeconds: number };

export async function checkLoginThrottle(
  subject: string,
  ip: string | null,
  now: Date = new Date(),
): Promise<LoginThrottleResult> {
  const since = new Date(now.getTime() - LOGIN_WINDOW_MS);
  try {
    const subjectMatch = eq(authEventsTable.userId, subject);
    const scope = ip ? or(subjectMatch, eq(authEventsTable.ip, ip)) : subjectMatch;
    const pair = ip
      ? sql`count(*) filter (where ${authEventsTable.userId} = ${subject} and ${authEventsTable.ip} = ${ip})`
      : sql`0`;
    const pairOldest = ip
      ? sql`min(${authEventsTable.createdAt}) filter (where ${authEventsTable.userId} = ${subject} and ${authEventsTable.ip} = ${ip})`
      : sql`null`;
    const byIp = ip
      ? sql`count(*) filter (where ${authEventsTable.ip} = ${ip})`
      : sql`0`;
    const byIpOldest = ip
      ? sql`min(${authEventsTable.createdAt}) filter (where ${authEventsTable.ip} = ${ip})`
      : sql`null`;
    const rows = await db
      .select({
        pair: sql<number>`${pair}::int`,
        pairOldest: sql<Date | null>`${pairOldest}`,
        account: sql<number>`count(*) filter (where ${authEventsTable.userId} = ${subject})::int`,
        accountOldest: sql<Date | null>`min(${authEventsTable.createdAt}) filter (where ${authEventsTable.userId} = ${subject})`,
        byIp: sql<number>`${byIp}::int`,
        byIpOldest: sql<Date | null>`${byIpOldest}`,
      })
      .from(authEventsTable)
      .where(
        and(
          eq(authEventsTable.type, "login_failed"),
          gte(authEventsTable.createdAt, since),
          scope,
        ),
      );
    const r = rows[0];
    if (!r) return { blocked: false };

    const waits: number[] = [];
    const consider = (count: number, limit: number, oldest: Date | string | null) => {
      if (count >= limit && oldest) {
        const liftsAt = new Date(oldest).getTime() + LOGIN_WINDOW_MS;
        waits.push(Math.max(1, Math.ceil((liftsAt - now.getTime()) / 1000)));
      }
    };
    consider(Number(r.pair), LOGIN_MAX_PER_ACCOUNT_AND_IP, r.pairOldest);
    consider(Number(r.account), LOGIN_MAX_PER_ACCOUNT, r.accountOldest);
    consider(Number(r.byIp), LOGIN_MAX_PER_IP, r.byIpOldest);
    if (waits.length === 0) return { blocked: false };
    return { blocked: true, retryAfterSeconds: Math.max(...waits) };
  } catch {
    // If the counter cannot be read, let the login proceed rather than lock
    // every user out. The failure itself is still recorded below.
    return { blocked: false };
  }
}
