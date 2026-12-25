import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const landing = readFileSync(
  new URL("../../artifacts/clinic-squad/src/pages/landing.tsx", import.meta.url),
  "utf8",
);

test("pricing comparison uses stacked cards on mobile and keeps desktop table", () => {
  assert.match(landing, /data-testid="pricing-comparison-mobile"/);
  assert.match(landing, /space-y-3 sm:hidden/);
  assert.match(landing, /data-testid="pricing-comparison-desktop"/);
  assert.match(landing, /hidden overflow-x-auto[\s\S]*sm:block/);
  assert.match(landing, /min-w-\[560px\]/);
});

test("pricing comparison preserves prices and isolates mixed-direction labels", () => {
  assert.match(landing, /<bdi>Basic<\/bdi>/);
  assert.match(landing, /<bdi>Premium<\/bdi>/);
  assert.match(landing, /400 جنيه/);
  assert.match(landing, /1,499 جنيهًا/);
  assert.match(landing, /<bdi>ClinicSquad\.<\/bdi>/);
});
