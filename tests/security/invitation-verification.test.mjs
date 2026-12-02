/**
 * Security tests for the invitation email-verification flow.
 *
 * Locks in the approved invitation trust model:
 *   - invitation tokens are stored as SHA-256 hashes only; the raw token is
 *     returned exactly once at creation and never listed afterwards;
 *   - a pending invitation cannot be accepted until the invited email is
 *     verified through a single-use verification link (issued out of band by
 *     a superadmin, who is the only role that can mint one, with an audit row);
 *   - verification flips the invitation to "verified", after which acceptance
 *     proceeds once; replayed verification links are rejected.
 *
 * Prerequisites: `pnpm --filter @workspace/api-server run build`, PostgreSQL
 * with the schema applied (drizzle-kit push), and DATABASE_URL pointing at a
 * throwaway database.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomBytes, scryptSync } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PORT = Number(process.env.SECURITY_TEST_PORT ?? 18098);
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = "test-only-auth-token-secret-0123456789abcdef";
const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  throw new Error(
    "DATABASE_URL must point at a throwaway PostgreSQL database to run these tests",
  );
}

let server;
let serverLog = "";

function sql(query) {
  return execFileSync("psql", [DATABASE_URL, "-X", "-A", "-t", "-c", query], {
    encoding: "utf8",
  }).trim();
}

async function api(pathname, { method = "GET", token, body } = {}) {
  const res = await fetch(`${BASE}/api${pathname}`, {
    method,
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // leave json null
  }
  return { status: res.status, json };
}

function uniqueEmail(prefix) {
  return `${prefix}-${Date.now()}-${randomBytes(3).toString("hex")}@example.com`;
}

function scryptHash(password) {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt}$${derived.toString("hex")}`;
}

async function registerClinic(prefix) {
  const email = uniqueEmail(prefix);
  const password = "correct horse battery staple";
  const res = await api("/auth/register", {
    method: "POST",
    body: {
      email,
      password,
      clinicName: "Invitation Test Clinic",
      ownerName: "Test Doctor",
      specialty: "Cardiology",
      whatsappNumber: "+201000000000",
    },
  });
  assert.equal(res.status, 201, `register failed: ${JSON.stringify(res.json)}`);
  // Registered clinics start pre-activation; activate directly (tests seed the
  // same way an admin approval would leave the row).
  sql(`UPDATE clinics SET status='active' WHERE id=(SELECT clinic_id FROM users WHERE id='${res.json.user.id}')`);
  return { email, password, token: res.json.token, userId: res.json.user.id };
}

function seedSuperadmin() {
  const email = uniqueEmail("super");
  sql(
    `INSERT INTO users (id, email, password_hash, name, role, clinic_id, is_blocked, email_verified_at) VALUES ('${randomBytes(16).toString("hex")}', '${email}', '${scryptHash("super-pass-123")}', 'Test Superadmin', 'superadmin', 'platform', false, now())`,
  );
  return email;
}

before(async () => {
  server = spawn("node", ["artifacts/api-server/dist/index.mjs"], {
    cwd: repoRoot,
    env: {
      ...process.env,
      NODE_ENV: "test",
      PORT: String(PORT),
      DATABASE_URL,
      AUTH_TOKEN_SECRET: SECRET,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout.on("data", (d) => (serverLog += d));
  server.stderr.on("data", (d) => (serverLog += d));
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const res = await fetch(`${BASE}/api/healthz`);
      if (res.ok) return;
    } catch {
      // not up yet
    }
    if (Date.now() > deadline) {
      throw new Error(`server did not become healthy. Log:\n${serverLog}`);
    }
    if (server.exitCode !== null) {
      throw new Error(`server exited with ${server.exitCode}. Log:\n${serverLog}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
});

after(() => {
  server?.kill();
});

test("invitation tokens are hash-only: returned once, never listed or stored", async () => {
  const account = await registerClinic("inv-hash");
  const clinicId = sql(`SELECT clinic_id FROM users WHERE id='${account.userId}'`);
  const inviteEmail = uniqueEmail("invitee");

  const created = await api(`/clinics/${clinicId}/team/invitations`, {
    method: "POST",
    token: account.token,
    body: { email: inviteEmail, name: "Invited Nurse", role: "nurse" },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  assert.ok(created.json.token, "raw token returned once at creation");

  // Stored as a hash only; the raw token never touches the database.
  assert.equal(
    sql(`SELECT token IS NULL FROM invitations WHERE id='${created.json.id}'`),
    "t",
  );
  const expectedHash = createHash("sha256").update(created.json.token).digest("hex");
  assert.equal(
    sql(`SELECT token_hash FROM invitations WHERE id='${created.json.id}'`),
    expectedHash,
  );

  // The list endpoint never exposes any token, raw or hashed.
  const list = await api(`/clinics/${clinicId}/team/invitations`, { token: account.token });
  assert.equal(list.status, 200);
  const listed = list.json.find((i) => i.id === created.json.id);
  assert.ok(listed, "invitation present in list");
  for (const key of ["token", "tokenHash", "token_hash"]) {
    assert.equal(listed[key], undefined, `list leaks ${key}`);
  }
});

test("pending invitations cannot be accepted until the email is verified", async () => {
  const account = await registerClinic("inv-gate");
  const clinicId = sql(`SELECT clinic_id FROM users WHERE id='${account.userId}'`);
  const inviteEmail = uniqueEmail("invitee");

  const created = await api(`/clinics/${clinicId}/team/invitations`, {
    method: "POST",
    token: account.token,
    body: { email: inviteEmail, name: "Invited Nurse", role: "nurse" },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const token = created.json.token;

  // The public lookup reports the pending state without any token material.
  const lookup = await api(`/invitations/${token}`);
  assert.equal(lookup.status, 200, JSON.stringify(lookup.json));
  assert.equal(lookup.json.status, "pending");
  assert.equal(lookup.json.token, undefined);

  // Acceptance is refused while the email is unverified, with no side effects.
  const accept = await api(`/invitations/${token}/accept`, {
    method: "POST",
    body: { name: "Invited Nurse", password: "test-only-password" },
  });
  assert.equal(accept.status, 403, JSON.stringify(accept.json));
  assert.equal(accept.json.code, "INVITATION_EMAIL_NOT_VERIFIED");
  assert.equal(accept.json.token, undefined);
  assert.equal(sql(`SELECT status FROM invitations WHERE id='${created.json.id}'`), "pending");
  assert.equal(sql(`SELECT count(*) FROM users WHERE email='${inviteEmail}'`), "0");
});

test("superadmin-issued verification link flips the invitation and acceptance proceeds once", async () => {
  const account = await registerClinic("inv-flow");
  const clinicId = sql(`SELECT clinic_id FROM users WHERE id='${account.userId}'`);
  const inviteEmail = uniqueEmail("invitee");

  const created = await api(`/clinics/${clinicId}/team/invitations`, {
    method: "POST",
    token: account.token,
    body: { email: inviteEmail, name: "Invited Nurse", role: "nurse" },
  });
  assert.equal(created.status, 201, JSON.stringify(created.json));
  const inviteToken = created.json.token;

  // Only a superadmin can mint verification links.
  const forbidden = await api("/admin/email-verification-link", {
    method: "POST",
    token: account.token,
    body: { email: inviteEmail },
  });
  assert.equal(forbidden.status, 403);

  const superEmail = seedSuperadmin();
  const superLogin = await api("/auth/login", {
    method: "POST",
    body: { email: superEmail, password: "super-pass-123" },
  });
  assert.equal(superLogin.status, 200, JSON.stringify(superLogin.json));

  const link = await api("/admin/email-verification-link", {
    method: "POST",
    token: superLogin.json.token,
    body: { email: inviteEmail },
  });
  assert.equal(link.status, 200, JSON.stringify(link.json));
  assert.ok(link.json.verifyUrl, "verification link returned");
  const verifyToken = new URL(link.json.verifyUrl).searchParams.get("token");
  assert.ok(verifyToken, "link carries a token");

  // Minting the link is audited.
  const auditCount = sql(
    `SELECT count(*) FROM audit_logs WHERE action='GENERATE_EMAIL_VERIFICATION_LINK' AND details ILIKE '%${inviteEmail}%'`,
  );
  assert.equal(auditCount, "1", "issuance audit row recorded");

  // Unknown emails and already-verified accounts are refused.
  const missing = await api("/admin/email-verification-link", {
    method: "POST",
    token: superLogin.json.token,
    body: { email: uniqueEmail("nobody") },
  });
  assert.equal(missing.status, 404);

  // Consuming the link verifies the invitation.
  const verify = await api("/auth/verify-email", {
    method: "POST",
    body: { token: verifyToken },
  });
  assert.equal(verify.status, 200, JSON.stringify(verify.json));
  assert.equal(verify.json.kind, "invitation");
  assert.equal(sql(`SELECT status FROM invitations WHERE id='${created.json.id}'`), "verified");
  assert.equal(
    sql(`SELECT used_at IS NOT NULL FROM email_verification_tokens WHERE email='${inviteEmail}'`),
    "t",
  );

  // The link is single-use.
  const replay = await api("/auth/verify-email", {
    method: "POST",
    body: { token: verifyToken },
  });
  assert.equal(replay.status, 400);

  // The public lookup now reports verified.
  const lookup = await api(`/invitations/${inviteToken}`);
  assert.equal(lookup.json.status, "verified");

  // Acceptance now succeeds and produces a working verified account.
  const accept = await api(`/invitations/${inviteToken}/accept`, {
    method: "POST",
    body: { name: "Invited Nurse", password: "test-only-password" },
  });
  assert.equal(accept.status, 200, JSON.stringify(accept.json));
  assert.ok(accept.json.token, "acceptance returns a session");
  assert.equal(sql(`SELECT status FROM invitations WHERE id='${created.json.id}'`), "accepted");
  assert.equal(
    sql(`SELECT email_verified_at IS NOT NULL FROM users WHERE email='${inviteEmail}'`),
    "t",
  );
  const login = await api("/auth/login", {
    method: "POST",
    body: { email: inviteEmail, password: "test-only-password" },
  });
  assert.equal(login.status, 200);

  // The invitation token is spent: a second acceptance is refused.
  const reaccept = await api(`/invitations/${inviteToken}/accept`, {
    method: "POST",
    body: { name: "Invited Nurse", password: "test-only-password" },
  });
  assert.notEqual(reaccept.status, 200);
});

test("verification links issued for an existing unverified account verify it", async () => {
  const account = await registerClinic("acct-verify");
  sql(`UPDATE users SET email_verified_at=NULL WHERE id='${account.userId}'`);

  // An unverified account cannot sign in until the link is consumed.
  const blocked = await api("/auth/login", {
    method: "POST",
    body: { email: account.email, password: account.password },
  });
  assert.equal(blocked.status, 403);

  const superEmail = seedSuperadmin();
  const superLogin = await api("/auth/login", {
    method: "POST",
    body: { email: superEmail, password: "super-pass-123" },
  });
  assert.equal(superLogin.status, 200);

  const link = await api("/admin/email-verification-link", {
    method: "POST",
    token: superLogin.json.token,
    body: { email: account.email },
  });
  assert.equal(link.status, 200, JSON.stringify(link.json));
  const verifyToken = new URL(link.json.verifyUrl).searchParams.get("token");

  const verify = await api("/auth/verify-email", {
    method: "POST",
    body: { token: verifyToken },
  });
  assert.equal(verify.status, 200, JSON.stringify(verify.json));
  assert.equal(verify.json.kind, "account");
  assert.equal(
    sql(`SELECT email_verified_at IS NOT NULL FROM users WHERE id='${account.userId}'`),
    "t",
  );

  // A verified account can sign in, and a second link request now 409s.
  const login = await api("/auth/login", {
    method: "POST",
    body: { email: account.email, password: account.password },
  });
  assert.equal(login.status, 200);
  const again = await api("/admin/email-verification-link", {
    method: "POST",
    token: superLogin.json.token,
    body: { email: account.email },
  });
  assert.equal(again.status, 409);
});
