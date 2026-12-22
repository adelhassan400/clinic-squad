// Prices always come from Platform Settings (/api/platform/public-pricing). There is no
// hard-coded number here, so a stale price can never show: while loading we show "...",
// and if the request fails we show "Contact us" instead of guessing. Grouping is display
// formatting only; the stored price is never changed.
export function formatPlanPrice(
  value: string | undefined,
  state: "loading" | "error" | "ok",
  lang: string,
) {
  if (state === "loading") return "...";
  const price = value?.trim();
  if (state === "error" || !price) return lang === "ar" ? "تواصل معنا" : "Contact us";

  const formatted = price.replace(/\d[\d,]*(?:\.\d+)?/, (match) => {
    const [whole, fraction] = match.replace(/,/g, "").split(".");
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    return fraction ? `${grouped}.${fraction}` : grouped;
  });

  return /(?:EGP|جنيه|£|\$|€)/i.test(formatted) ? formatted : `${formatted} EGP`;
}
