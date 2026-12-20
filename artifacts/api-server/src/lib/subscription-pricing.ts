export const BASIC_MONTHLY_PRICE_EGP = 400;
export const PREMIUM_MONTHLY_PRICE_EGP = 1499;

export interface SubscriptionPriceInput {
  planType: "basic" | "premium";
  billingPeriod: "monthly" | "annual";
  durationMonths?: number;
  basicMonthlyPrice?: string | number | null;
  premiumMonthlyPrice?: string | number | null;
  promoDiscountPercent?: number | null;
}

export function calculateSubscriptionPrice(input: SubscriptionPriceInput) {
  const fallback = input.planType === "basic" ? BASIC_MONTHLY_PRICE_EGP : PREMIUM_MONTHLY_PRICE_EGP;
  const configured = Number(input.planType === "basic" ? input.basicMonthlyPrice : input.premiumMonthlyPrice);
  const monthlyPrice = Number.isFinite(configured) && configured > 0 ? configured : fallback;
  const durationMonths = input.billingPeriod === "annual" ? 12 : Math.trunc(input.durationMonths ?? 1);
  if (!Number.isFinite(durationMonths) || durationMonths < 1 || durationMonths > 120) {
    throw new Error("Duration must be between 1 and 120 months");
  }
  const subtotal = input.billingPeriod === "annual" ? monthlyPrice * 10 : monthlyPrice * durationMonths;
  const discountPercent = Math.min(100, Math.max(0, Number(input.promoDiscountPercent ?? 0) || 0));
  const amount = Math.round(subtotal * (1 - discountPercent / 100));
  return { monthlyPrice, durationMonths, subtotal, discountPercent, amount };
}
