/**
 * Bulk-activation parity tests: a clinic activated from the bulk Activate
 * action on /platform-clinics must end up exactly where the single Activate
 * button puts it.
 *
 *   - bulk activate flips the clinic to active AND sets trial_end_date to
 *     activation + 15 days, the same clock single activation starts;
 *   - it writes the same ACTIVATE_CLINIC_TRIAL audit entry as single
 *     activation, one per clinic, plus the BULK_ACTIVATE_CLINICS summary line;
 *   - the clinics directory reports the trial end date and days remaining;
 *   - re-activating (bulk or single) never moves an existing trial end date;
 *   - bulk deactivate still leaves the trial end date alone, and activating a
 *     deactivated clinic afterwards does not extend the trial.
 *
 * Prerequisites: `pnpm --filter @workspace/api-server run build`, PostgreSQL
 * with the schema applied (drizzle-kit push), and DATABASE_URL pointing at a
 * throwaway database. Run via `pnpm run test:security`.
 */
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { randomBytes, scryptSync } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PORT = Number(process.env.BULK_ACTIVATION_TEST_PORT ?? 18102);
const BASE = `http://127.0.0.1:${PORT}`;
const SECRET = "test-only-auth-token-secret-0123456789abcdef";
const DATABASE_URL = process.env.DATABASE_URL;
const FIFTEEN_DAYS_MS = 15 * 24 * 60 * 60 * 1000;
const CLOCK_TOLERANCE_MS = 10_000;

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

function scryptHash(password) {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt}$${derived.toString("hex")}`;
}

function trialEndOf(clinicId) {
  const raw = sql(`SELECT trial_end_date FROM clinics WHERE id = '${clinicId}'`);
  return raw === "" ? null : new Date(raw).getTime();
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

test("bulk activate matches single activation: same status, same trial end date, same audit entry", async () => {
  const suffix = `${Date.now()}${randomBytes(2).toString("hex")}`;
  const superEmail = `bulk-super-${suffix}@example.com`;
  const password = "correct horse battery staple";

  async function registerClinic(label) {
    const res = await api("/auth/register", {
      method: "POST",
      body: {
        email: `bulk-owner-${label}-${suffix}@example.com`,
        password,
        clinicName: `Bulk Clinic ${label}`,
        ownerName: `Bulk Doctor ${label}`,
        specialty: "Cardiology",
        whatsappNumber: "+201000000000",
      },
    });
    assert.equal(res.status, 201, `register ${label} failed: ${JSON.stringify(res.json)}`);
    assert.equal(res.json.clinic.status, "pending_approval");
    assert.equal(res.json.clinic.trialEndDate, null);
    return res.json.clinic.id;
  }

  const singleClinicId = await registerClinic("Single");
  const bulkClinicIds = [await registerClinic("BulkA"), await registerClinic("BulkB")];

  // Superadmin to drive both activation paths.
  sql(
    `INSERT INTO users (id, email, password_hash, name, role, clinic_id, is_blocked, email_verified_at) VALUES ('${randomBytes(16).toString("hex")}', '${superEmail}', '${scryptHash("super-pass-123")}', 'Bulk Superadmin', 'superadmin', 'platform', false, now())`,
  );
  const superLogin = await api("/auth/login", {
    method: "POST",
    body: { email: superEmail, password: "super-pass-123" },
  });
  assert.equal(superLogin.status, 200, `superadmin login failed: ${JSON.stringify(superLogin.json)}`);
  const token = superLogin.json.token;

  // 1. Single activation starts the trial clock.
  const singleStart = Date.now();
  const singleRes = await api(`/admin/clinics/${singleClinicId}/activate`, { method: "POST", token });
  assert.equal(singleRes.status, 200, `single activate failed: ${JSON.stringify(singleRes.json)}`);
  assert.equal(singleRes.json.status, "active");
  const singleTrialEnd = new Date(singleRes.json.trialEndDate).getTime();
  assert.ok(
    singleTrialEnd >= singleStart + FIFTEEN_DAYS_MS - CLOCK_TOLERANCE_MS &&
      singleTrialEnd <= Date.now() + FIFTEEN_DAYS_MS + CLOCK_TOLERANCE_MS,
    `single activation trial end ${new Date(singleTrialEnd).toISOString()} is not activation + 15d`,
  );

  // 2. Bulk activation must land in exactly the same place.
  const bulkStart = Date.now();
  const bulkRes = await api("/admin/clinics/bulk-action", {
    method: "POST",
    token,
    body: { action: "activate", clinicIds: bulkClinicIds },
  });
  assert.equal(bulkRes.status, 200, `bulk activate failed: ${JSON.stringify(bulkRes.json)}`);
  assert.equal(bulkRes.json.action, "activate");
  assert.equal(bulkRes.json.status, "active");
  assert.equal(bulkRes.json.updatedCount, bulkClinicIds.length);
  assert.deepEqual(
    [...bulkRes.json.updatedClinicIds].sort(),
    [...bulkClinicIds].sort(),
    "every selected clinic must be reported as activated",
  );
  assert.equal(bulkRes.json.trialEndDates.length, bulkClinicIds.length);

  const bulkTrialEnds = bulkClinicIds.map(trialEndOf);
  for (const [index, clinicId] of bulkClinicIds.entries()) {
    const end = bulkTrialEnds[index];
    assert.notEqual(end, null, `bulk-activated clinic ${clinicId} must have a trial end date`);
    assert.equal(
      sql(`SELECT status FROM clinics WHERE id = '${clinicId}'`),
      "active",
      `bulk-activated clinic ${clinicId} must be active`,
    );
    assert.ok(
      end >= bulkStart + FIFTEEN_DAYS_MS - CLOCK_TOLERANCE_MS &&
        end <= Date.now() + FIFTEEN_DAYS_MS + CLOCK_TOLERANCE_MS,
      `bulk-activated trial end ${new Date(end).toISOString()} is not activation + 15d`,
    );
    assert.ok(
      Math.abs(end - singleTrialEnd) <= CLOCK_TOLERANCE_MS,
      `bulk trial end ${new Date(end).toISOString()} differs from single activation ${new Date(singleTrialEnd).toISOString()}`,
    );
  }

  // 3. Same audit entry as single activation, one per clinic, plus the batch
  //    summary line the platform logs showed before this change.
  for (const clinicId of bulkClinicIds) {
    assert.equal(
      sql(
        `SELECT count(*) FROM audit_logs WHERE admin_email = '${superEmail}' AND action = 'ACTIVATE_CLINIC_TRIAL' AND details LIKE '%${clinicId}%'`,
      ),
      "1",
      `bulk activation must write exactly one ACTIVATE_CLINIC_TRIAL entry for ${clinicId}`,
    );
  }
  assert.equal(
    sql(`SELECT count(*) FROM audit_logs WHERE admin_email = '${superEmail}' AND action = 'BULK_ACTIVATE_CLINICS'`),
    "1",
    "bulk activation must keep exactly one BULK_ACTIVATE_CLINICS summary entry",
  );
  const bulkSummary = sql(
    `SELECT details FROM audit_logs WHERE admin_email = '${superEmail}' AND action = 'BULK_ACTIVATE_CLINICS'`,
  );
  assert.ok(
    bulkSummary.startsWith("Activated 2 clinics: "),
    `bulk summary should name the batch size, got: ${bulkSummary}`,
  );
  for (const name of ["Bulk Clinic BulkA", "Bulk Clinic BulkB"]) {
    assert.ok(bulkSummary.includes(name), `bulk summary should name ${name}, got: ${bulkSummary}`);
  }

  // 4. The clinics directory shows the trial clock for bulk-activated clinics.
  const directory = await api("/admin/clinics", { token });
  assert.equal(directory.status, 200);
  for (const clinicId of bulkClinicIds) {
    const row = directory.json.find((clinic) => clinic.id === clinicId);
    assert.ok(row, `clinic ${clinicId} missing from the directory`);
    assert.equal(row.status, "active");
    assert.equal(row.expiryType, "trial");
    assert.notEqual(row.trialEndDate, null);
    assert.ok(
      Math.abs(new Date(row.trialEndDate).getTime() - singleTrialEnd) <= CLOCK_TOLERANCE_MS,
      "directory trial end date must match single activation",
    );
    assert.ok(
      row.daysUntilExpiry === 14 || row.daysUntilExpiry === 15,
      `expected 14-15 days remaining, got ${row.daysUntilExpiry}`,
    );
  }

  // 5. Re-activating never extends an existing trial end date (bulk and single).
  const bulkAgain = await api("/admin/clinics/bulk-action", {
    method: "POST",
    token,
    body: { action: "activate", clinicIds: [...bulkClinicIds, singleClinicId] },
  });
  assert.equal(bulkAgain.status, 200, `second bulk activate failed: ${JSON.stringify(bulkAgain.json)}`);
  const singleAgain = await api(`/admin/clinics/${singleClinicId}/activate`, { method: "POST", token });
  assert.equal(singleAgain.status, 200);
  for (const [index, clinicId] of bulkClinicIds.entries()) {
    assert.equal(
      trialEndOf(clinicId),
      bulkTrialEnds[index],
      `re-activation must not move the trial end date of ${clinicId}`,
    );
  }
  assert.equal(
    new Date(singleAgain.json.trialEndDate).getTime(),
    singleTrialEnd,
    "re-activation must not move the single-activated trial end date",
  );

  // 6. Deactivate then activate again: the original trial end date survives.
  const deactivate = await api("/admin/clinics/bulk-action", {
    method: "POST",
    token,
    body: { action: "deactivate", clinicIds: [bulkClinicIds[0]] },
  });
  assert.equal(deactivate.status, 200, `bulk deactivate failed: ${JSON.stringify(deactivate.json)}`);
  assert.equal(deactivate.json.status, "deactivated");
  assert.equal(sql(`SELECT status FROM clinics WHERE id = '${bulkClinicIds[0]}'`), "deactivated");
  assert.equal(
    trialEndOf(bulkClinicIds[0]),
    bulkTrialEnds[0],
    "bulk deactivate must not touch the trial end date",
  );

  const reactivate = await api("/admin/clinics/bulk-action", {
    method: "POST",
    token,
    body: { action: "activate", clinicIds: [bulkClinicIds[0]] },
  });
  assert.equal(reactivate.status, 200);
  assert.equal(sql(`SELECT status FROM clinics WHERE id = '${bulkClinicIds[0]}'`), "active");
  assert.equal(
    trialEndOf(bulkClinicIds[0]),
    bulkTrialEnds[0],
    "activating a deactivated clinic must not extend its trial",
  );

  // 7. Unknown ids are still reported, not silently activated.
  const missing = await api("/admin/clinics/bulk-action", {
    method: "POST",
    token,
    body: { action: "activate", clinicIds: ["does-not-exist"] },
  });
  assert.equal(missing.status, 404);
});
