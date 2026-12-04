/**
 * Invitation role coverage.
 *
 * The Team page offers four roles (Assistant, Doctor, Nurse, Secretary) and the
 * accept-invite path has always supported all four. Only the request schema was
 * narrower, so Assistant and Doctor invites failed with 400 and a clinic could
 * not invite its own doctors. These tests pin the contract to the roles the UI
 * offers:
 *
 *   - every role offered in the UI creates an invitation (201) and is stored;
 *   - the created invitation comes back with its role on the list endpoint;
 *   - a doctor invitation can be accepted and produces a doctor account;
 *   - a role the product does not offer is still rejected.
 *
 * Prerequisites: `pnpm --filter @workspace/api-server run build`, PostgreSQL
 * with the schema applied (drizzle-kit push), and DATABASE_URL pointing at a
 * throwaway database. Run via `pnpm run test:security`.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PORT = Number(process.env.INVITATION_ROLES_TEST_PORT ?? 18107);
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = "test-only-auth-token-secret-0123456789abcdef";
const DATABASE_URL = process.env.DATABASE_URL;

// Must stay in step with the Role select on the Team page.
const UI_ROLES = ["doctor", "assistant", "secretary", "nurse"];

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

async function registerClinic(label, suffix) {
  const res = await api("/auth/register", {
    method: "POST",
    body: {
      email: `invite-owner-${label}-${suffix}@example.com`,
      password: "correct horse battery staple",
      clinicName: `Invite Clinic ${label}`,
      ownerName: `Invite Doctor ${label}`,
      specialty: "Cardiology",
      whatsappNumber: "+201000000000",
    },
  });
  assert.equal(res.status, 201, `register ${label} failed: ${JSON.stringify(res.json)}`);
  const clinicId = res.json.clinic.id;
  // Inviting staff is an activated-clinic action; activation itself is covered
  // by the trial-activation and bulk-activation suites.
  sql(`UPDATE clinics SET status = 'active' WHERE id = '${clinicId}'`);
  return { clinicId, token: res.json.token };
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
  server?.kill("SIGTERM");
});

test("every role offered on the Team page can create an invitation", async () => {
  const suffix = `${Date.now()}${randomBytes(2).toString("hex")}`;
  const { clinicId, token } = await registerClinic("Roles", suffix);

  for (const role of UI_ROLES) {
    const email = `invited-${role}-${suffix}@example.com`;
    const res = await api(`/clinics/${clinicId}/team/invitations`, {
      method: "POST",
      token,
      body: { email, name: `Invited ${role}`, role },
    });
    assert.equal(
      res.status,
      201,
      `inviting a ${role} must succeed, got ${res.status}: ${JSON.stringify(res.json)}`,
    );
    assert.equal(res.json.role, role, `created invitation must keep the ${role} role`);
    assert.ok(res.json.token, `created invitation must return a share link for ${role}`);

    assert.equal(
      sql(`SELECT role FROM invitations WHERE id = '${res.json.id}'`),
      role,
      `stored invitation for ${role} must carry that role`,
    );

    const listed = await api(`/clinics/${clinicId}/team/invitations`, { token });
    assert.equal(listed.status, 200);
    const row = (listed.json ?? []).find((i) => i.id === res.json.id);
    assert.ok(row, `the ${role} invitation must appear in the pending list`);
    assert.equal(row.role, role, `the listed invitation must report the ${role} role`);
  }

  // A role the product does not offer stays rejected.
  const bad = await api(`/clinics/${clinicId}/team/invitations`, {
    method: "POST",
    token,
    body: { email: `invited-manager-${suffix}@example.com`, name: "Invited manager", role: "manager" },
  });
  assert.equal(bad.status, 400, "an unknown role must still be rejected");
});

test("a doctor invitation is accepted as a doctor account", async () => {
  const suffix = `${Date.now()}${randomBytes(2).toString("hex")}`;
  const { clinicId, token } = await registerClinic("Doctor", suffix);
  const email = `invited-doctor-${suffix}@example.com`;

  const created = await api(`/clinics/${clinicId}/team/invitations`, {
    method: "POST",
    token,
    body: { email, name: "Invited Doctor", role: "doctor" },
  });
  assert.equal(created.status, 201, `doctor invite failed: ${JSON.stringify(created.json)}`);

  // Acceptance requires the invited address to have completed verification.
  sql(`UPDATE invitations SET status = 'verified' WHERE id = '${created.json.id}'`);

  const accepted = await api(`/invitations/${created.json.token}/accept`, {
    method: "POST",
    body: { password: "another strong password", name: "Invited Doctor" },
  });
  assert.equal(accepted.status, 200, `accepting a doctor invite failed: ${JSON.stringify(accepted.json)}`);
  assert.equal(accepted.json.user.role, "doctor", "the accepted member must keep the doctor role");
  assert.equal(
    sql(`SELECT role FROM users WHERE email = '${email}'`),
    "doctor",
    "the created account must be a doctor",
  );
});
