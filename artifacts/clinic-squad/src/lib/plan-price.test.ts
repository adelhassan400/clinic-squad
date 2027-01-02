import { test } from "node:test";
import assert from "node:assert/strict";
import { formatPlanPrice } from "./plan-price.ts";

test("formats the Premium price with a thousands separator", () => {
  assert.equal(formatPlanPrice("1499", "ok", "ar"), "1,499 جنيهًا");
  assert.equal(formatPlanPrice("1,499", "ok", "en"), "1,499 EGP");
  assert.equal(formatPlanPrice("EGP 1499", "ok", "en"), "EGP 1,499");
});

test("keeps smaller prices and loading/error states unchanged", () => {
  assert.equal(formatPlanPrice("400", "ok", "ar"), "400 جنيه");
  assert.equal(formatPlanPrice(undefined, "loading", "ar"), "...");
  assert.equal(formatPlanPrice(undefined, "error", "ar"), "تواصل معنا");
});
