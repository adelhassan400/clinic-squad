// Deterministic seed for the PostgreSQL end-to-end job.
//
// The SQLite demo backend seeds its own accounts, so the default e2e run needs
// nothing here. A PostgreSQL database starts empty, and the Playwright fixtures
// log in as admin@demo.com, doctor@demo.com and assistant@demo.com, so this
// script emits the SQL that creates exactly those accounts, their clinic, and
// the one visit price the payment tests need.
//
// It prints SQL on stdout and touches no database itself, so the job pipes it
// into psql:  node tests/e2e/seed-postgres.mjs | psql "$DATABASE_URL" -f -
import crypto from "node:crypto";

const CLINIC_ID = "e2e-demo-clinic";
const CLINIC_NAME = "Demo Clinic";
const PASSWORD = "demo1234";

// Same scheme the API writes: scrypt with N=16384, r=8, p=1, 64-byte key, stored
// as "scrypt$<salt>$<hex>".
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt}$${derived.toString("hex")}`;
}

function quote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

const USERS = [
  { id: "e2e-admin", email: "admin@demo.com", name: "Demo Doctor", role: "admin" },
  { id: "e2e-doctor", email: "doctor@demo.com", name: "Demo Doctor", role: "doctor" },
  { id: "e2e-assistant", email: "assistant@demo.com", name: "Demo Assistant", role: "assistant" },
];

const statements = [];

statements.push(
  `INSERT INTO clinics (id, name, owner_id, status, subscription_status, trial_end_date, created_at, updated_at)
   VALUES (${quote(CLINIC_ID)}, ${quote(CLINIC_NAME)}, ${quote(USERS[0].id)}, 'active', 'trial', now() + interval '30 days', now(), now())
   ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, owner_id = EXCLUDED.owner_id;`,
);

for (const user of USERS) {
  statements.push(
    `INSERT INTO users (id, email, password_hash, name, role, clinic_id, is_blocked, email_verified_at, created_at, updated_at)
     VALUES (${quote(user.id)}, ${quote(user.email)}, ${quote(hashPassword(PASSWORD))}, ${quote(user.name)}, ${quote(user.role)}, ${quote(CLINIC_ID)}, false, now(), now(), now())
     ON CONFLICT (email) DO UPDATE
       SET password_hash = EXCLUDED.password_hash,
           role = EXCLUDED.role,
           clinic_id = EXCLUDED.clinic_id,
           is_blocked = false,
           email_verified_at = now();`,
  );
}

statements.push(
  `INSERT INTO clinic_visit_prices (id, clinic_id, visit_type, doctor_id, amount, currency, effective_from, created_by, created_at)
   VALUES ('e2e-price-new-consultation', ${quote(CLINIC_ID)}, 'New Consultation', NULL, 250.00, 'EGP', now(), ${quote(USERS[0].id)}, now())
   ON CONFLICT (id) DO NOTHING;`,
);

process.stdout.write("BEGIN;\n" + statements.join("\n") + "\nCOMMIT;\n");
