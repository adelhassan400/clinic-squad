import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const layout = readFileSync(
  new URL(
    "../../artifacts/clinic-squad/src/components/layout/DashboardLayout.tsx",
    import.meta.url,
  ),
  "utf8",
);

test("support write access uses an in-app dialog instead of native prompt or alert", () => {
  assert.doesNotMatch(layout, /window\.prompt/);
  assert.doesNotMatch(layout, /window\.alert/);
  assert.match(layout, /data-testid="dialog-enable-write-access"/);
  assert.match(layout, /data-testid="textarea-write-access-reason"/);
  assert.match(layout, /data-testid="button-cancel-write-access"/);
  assert.match(layout, /data-testid="button-confirm-write-access"/);
});

test("support write access requires a non-blank reason and shows loading and API errors", () => {
  assert.match(layout, /const trimmedWriteAccessReason = writeAccessReason\.trim\(\)/);
  assert.match(layout, /trimmedWriteAccessReason\.length < 5/);
  assert.match(
    layout,
    /disabled=\{escalating \|\| writeAccessReasonTooShort\}/,
  );
  assert.match(layout, /data-testid="write-access-error"/);
  assert.match(layout, /role="alert"/);
  assert.match(layout, /body: JSON\.stringify\(\{ reason: trimmedWriteAccessReason \}\)/);
});
