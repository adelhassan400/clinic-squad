import { test } from "node:test";
import assert from "node:assert/strict";
import { calculateSubscriptionPrice } from "../../artifacts/api-server/src/lib/subscription-pricing.ts";

test("monthly subscription is priced on the server", () => {
  assert.deepEqual(calculateSubscriptionPrice({ planType: "basic", billingPeriod: "monthly", durationMonths: 3, basicMonthlyPrice: "400" }), { monthlyPrice: 400, durationMonths: 3, subtotal: 1200, discountPercent: 0, amount: 1200 });
});

test("annual subscription gives 12 months for 10 payments", () => {
  const priced = calculateSubscriptionPrice({ planType: "premium", billingPeriod: "annual", durationMonths: 1, premiumMonthlyPrice: 700 });
  assert.equal(priced.durationMonths, 12);
  assert.equal(priced.amount, 7000);
});

test("promo discount is applied and rounded by the server", () => {
  assert.equal(calculateSubscriptionPrice({ planType: "basic", billingPeriod: "annual", basicMonthlyPrice: 401, promoDiscountPercent: 15 }).amount, 3409);
});

test("invalid duration and configured price fall back safely", () => {
  assert.throws(() => calculateSubscriptionPrice({ planType: "basic", billingPeriod: "monthly", durationMonths: 121 }), /between 1 and 120/);
  assert.equal(calculateSubscriptionPrice({ planType: "premium", billingPeriod: "monthly", premiumMonthlyPrice: "bad" }).amount, 1499);
});

test("default plan prices are Basic 400 and Premium 1499 EGP", () => {
  assert.equal(calculateSubscriptionPrice({ planType: "basic", billingPeriod: "monthly" }).amount, 400);
  assert.equal(calculateSubscriptionPrice({ planType: "premium", billingPeriod: "monthly" }).amount, 1499);
  assert.equal(calculateSubscriptionPrice({ planType: "premium", billingPeriod: "annual" }).amount, 14990);
});
