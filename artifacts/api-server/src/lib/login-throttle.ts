import type { Request } from "express";
import { createHash, randomUUID } from "crypto";
import { and, eq, gte, or, sql } from "drizzle-orm";
import { db, authEventsTable } from "@workspace/db";
import { logger } from "./logger.js";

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
 * The client address, as Vercel reports it.
 *
 * Vercel's edge overwrites x-forwarded-for (a caller cannot supply its own;
 * https://vercel.com/docs/headers/request-headers). In this deployment the
 * browser talks to the frontend project, which proxies /api to the api-server
 * project (see vercel.json), and the first x-forwarded-for hop has been seen to
 * carry the real visitor address through that second hop. x-vercel-forwarded-for
 * is only a fallback here: Vercel documents it as the same value, but its
 * behaviour behind another proxy is not documented, so it is not trusted first.
 */
export function getClientIp(req: Request): string | null {
  const fwd = req.headers["x-forwarded-for"];
  const fwdValue = Array.isArray(fwd) ? fwd[0] : fwd;
  if (typeof fwdValue === "string" && fwdValue.trim().length > 0) {
    return fwdValue.split(",")[0]!.trim();
  }
  const vercel = req.headers["x-vercel-forwarded-for"];
  const vercelValue = Array.isArray(vercel) ? vercel[0] : vercel;
  if (typeof vercelValue === "string" && vercelValue.trim().length > 0) {
    return vercelValue.split(",")[0]!.trim();
  }
  return req.ip ?? null;
}

/** Subject recorded for an e-mail that has no account. Never stores the address. */
export function unknownLoginSubject(normalizedEmail: string): string {
  return `unknown:${createHash("sha256").update(normalizedEmail).digest("hex").slice(0, 24)}`;
}

export type LoginThrottleResult =
  | { blocked: false; reservationId: string | null }
  | { blocked: true; retryAfterSeconds: number };

type Executor = Pick<typeof db, "select" | "insert" | "execute">;

/**
 * Atomically check the limits and reserve this attempt.
 *
 * The attempt is stored as a "login_failed" row BEFORE the password is checked
 * and is released (see releaseLoginAttempt) only if the password turns out to
 * be right. Counting and inserting happen in one short transaction that holds
 * per-account and per-IP advisory locks, so N parallel requests are counted one
 * after the other: the (limit+1)th is blocked even if all N arrive at once.
 * The locks are held only for the count and insert, never during the slow
 * password hash.
 *
 * If the database cannot be reached the login proceeds (fail-open, so a
 * database blip does not lock everyone out) and the failure is logged as
 * event "login_throttle_unavailable" at error level.
 */
export async function reserveLoginAttempt(
  subject: string,
  ip: string | null,
  userAgent: string | null,
  now: Date = new Date(),
): Promise<LoginThrottleResult> {
  try {
    return await db.transaction(async (tx) => {
      const keys = [`login:acct:${subject}`];
      if (ip) keys.push(`login:ip:${ip}`);
      keys.sort(); // fixed order, so two requests can never deadlock
      for (const key of keys) {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
      }
      const decision = await countFailures(tx, subject, ip, now);
      if (decision.blocked) return decision;
      const id = randomUUID();
      await tx.insert(authEventsTable).values({
        id,
        userId: subject,
        type: "login_failed",
        ip,
        userAgent,
      });
      return { blocked: false as const, reservationId: id };
    });
  } catch (err) {
    logger.error(
      { event: "login_throttle_unavailable", err: err instanceof Error ? err.message : String(err) },
      "login throttle could not be checked; allowing the login (fail-open)",
    );
    return { blocked: false, reservationId: null };
  }
}

/** The password was correct: this attempt is not a failure, stop counting it. */
export async function releaseLoginAttempt(reservationId: string | null): Promise<void> {
  if (!reservationId) return;
  try {
    await db
      .update(authEventsTable)
      .set({ type: "login_attempt_ok" })
      .where(and(eq(authEventsTable.id, reservationId), eq(authEventsTable.type, "login_failed")));
  } catch (err) {
    logger.error(
      { event: "login_throttle_release_failed", err: err instanceof Error ? err.message : String(err) },
      "could not release a login attempt reservation",
    );
  }
}

async function countFailures(
  exec: Executor,
  subject: string,
  ip: string | null,
  now: Date,
): Promise<{ blocked: false } | { blocked: true; retryAfterSeconds: number }> {
  const since = new Date(now.getTime() - LOGIN_WINDOW_MS);
  const subjectMatch = eq(authEventsTable.userId, subject);
  const scope = ip ? or(subjectMatch, eq(authEventsTable.ip, ip)) : subjectMatch;
  const pair = ip
    ? sql`count(*) filter (where ${authEventsTable.userId} = ${subject} and ${authEventsTable.ip} = ${ip})`
    : sql`0`;
  const pairOldest = ip
    ? sql`min(${authEventsTable.createdAt}) filter (where ${authEventsTable.userId} = ${subject} and ${authEventsTable.ip} = ${ip})`
    : sql`null`;
  const byIp = ip ? sql`count(*) filter (where ${authEventsTable.ip} = ${ip})` : sql`0`;
  const byIpOldest = ip
    ? sql`min(${authEventsTable.createdAt}) filter (where ${authEventsTable.ip} = ${ip})`
    : sql`null`;
  const rows = await exec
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
}
