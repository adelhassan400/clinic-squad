import { useQuery } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { useAuth } from "@/lib/auth";
import { useTheme } from "@/lib/theme";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { AlertTriangle, CheckCircle, Crown, PhoneCall, LogOut, Shield, Sun, Moon } from "lucide-react";
import { Link } from "wouter";
import { useLang } from "@/lib/lang";

export default function SubscriptionExpiredPage() {
  const { clinic, logout } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const { t, lang } = useLang();
  const isDeactivated = clinic?.status === "deactivated";
  // Plan prices come from Platform Settings, not from fixed translation text.
  const pricingQ = useQuery<{ basicMonthlyPrice: string; premiumMonthlyPrice: string }>({
    queryKey: ["/api/platform/public-pricing"],
    queryFn: () => customFetch("/api/platform/public-pricing"),
    staleTime: 60_000,
  });
  const showPrice = (value?: string) => {
    if (pricingQ.isError) return lang === "ar" ? "تواصل معنا" : "Contact us";
    const v = value?.trim();
    if (!v) return "...";
    return /(?:EGP|جنيه)/i.test(v) ? v : `${v} EGP`;
  };

  const plans = [
    {
      id: "basic",
      name: t("pricing.basic.name"),
      price: showPrice(pricingQ.data?.basicMonthlyPrice),
      features: [t("planfeat.records"), t("planfeat.queue"), t("planfeat.scheduling"), t("planfeat.finances"), t("planfeat.staff2")],
    },
    {
      id: "premium",
      name: t("pricing.premium.name"),
      price: showPrice(pricingQ.data?.premiumMonthlyPrice),
      features: [t("planfeat.allBasic"), t("planfeat.recovery"), t("planfeat.insights"), t("planfeat.reports"), t("planfeat.staff10"), t("planfeat.prioritySupport")],
      highlighted: true,
    },
  ];

  return (
    <div className="min-h-screen bg-background flex flex-col">
      {/* Header */}
      <div className="h-14 border-b border-border flex items-center justify-between px-6">
        <div className="flex items-center gap-2">
          <div className="w-7 h-7 rounded-lg bg-primary flex items-center justify-center">
            <Shield className="w-4 h-4 text-primary-foreground" />
          </div>
          <span className="font-serif font-bold">ClinicSquad</span>
        </div>
        <div className="flex items-center gap-2">
          <Button variant="ghost" size="icon" onClick={toggleTheme}>
            {theme === "dark" ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </Button>
          <Button variant="ghost" size="sm" onClick={logout} data-testid="button-logout">
            <LogOut className="w-4 h-4 mr-2" />{t("sidebar.signOut")}
          </Button>
        </div>
      </div>

      {/* Content */}
      <div className="flex-1 flex flex-col items-center justify-center p-6">
        <div className="max-w-3xl w-full text-center">
          {/* Alert */}
          <div className={`w-20 h-20 rounded-full flex items-center justify-center mx-auto mb-6 ${isDeactivated ? "bg-amber-500/10" : "bg-destructive/10"}`}>
            <AlertTriangle className={`w-10 h-10 ${isDeactivated ? "text-amber-600" : "text-destructive"}`} />
          </div>
            <Badge className={`mb-4 text-sm px-4 py-1 ${isDeactivated ? "bg-amber-500/10 text-amber-700 border-amber-500/20 dark:text-amber-300" : "bg-destructive/10 text-destructive border-destructive/20"}`}>
              {isDeactivated ? t("subx.deactivatedBadge") : t("subx.expiredBadge")}
            </Badge>
            <h1 className="text-3xl font-bold mb-3">{isDeactivated ? t("subx.deactivatedTitle") : t("subx.expiredTitle")}</h1>
            <p className="text-muted-foreground mb-2">
              {isDeactivated ? <>{t("subx.deactivatedDescPre")} <strong>{clinic?.name}</strong> {t("subx.deactivatedDescPost")}</> : <>{t("subx.expiredDescPre")} <strong>{clinic?.name}</strong> {t("subx.expiredDescPost")}</>}
            </p>
            <p className="text-muted-foreground mb-10">
              {isDeactivated ? t("subx.deactivatedAction") : t("subx.expiredAction")}
            </p>

          {/* Plans */}
          <div className="grid md:grid-cols-2 gap-6 mb-8">
            {plans.map((plan) => (
              <div
                key={plan.id}
                className={`p-6 rounded-2xl border-2 text-left flex flex-col ${
                  plan.highlighted ? "border-primary bg-primary/5" : "border-border bg-card"
                }`}
              >
                {plan.highlighted && (
                  <Badge className="self-start mb-3 bg-primary text-primary-foreground text-xs">{t("subx.recommended")}</Badge>
                )}
                <h3 className="font-bold text-lg mb-1">{plan.name}</h3>
                <p className="text-2xl font-bold mb-4">{plan.price}<span className="text-sm font-normal text-muted-foreground">{t("subx.perMonth")}</span></p>
                <ul className="space-y-2 flex-1 mb-5">
                  {plan.features.map(f => (
                    <li key={f} className="flex items-center gap-2 text-sm">
                      <CheckCircle className="w-3.5 h-3.5 text-primary shrink-0" />
                      {f}
                    </li>
                  ))}
                </ul>
                <Link href="/subscription">
                  <Button className="w-full" variant={plan.highlighted ? "default" : "outline"} data-testid={`select-plan-${plan.id}`}>
                    <Crown className="w-3.5 h-3.5 mr-2" />
                    {t("subx.choose")} {plan.id === "premium" ? t("plan.premium") : t("plan.basic")}
                  </Button>
                </Link>
              </div>
            ))}
          </div>

          {/* WhatsApp */}
          <div className="p-5 rounded-xl border border-border bg-card text-center">
            <p className="text-sm text-muted-foreground mb-3">{t("subx.helpChoose")}</p>
            <a
              href="https://wa.me/201009360198?text=I%20need%20help%20with%20my%20ClinicSquad%20subscription"
              target="_blank"
              rel="noopener noreferrer"
            >
              <Button variant="outline" className="border-green-600 text-green-700 hover:bg-green-50 dark:text-green-400 dark:hover:bg-green-900/20">
                <PhoneCall className="w-4 h-4 mr-2" />
                {t("subx.contactSupport")}
              </Button>
            </a>
          </div>
        </div>
      </div>
    </div>
  );
}
