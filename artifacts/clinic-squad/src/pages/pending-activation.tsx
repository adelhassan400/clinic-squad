import { useEffect } from "react";
import { useLocation } from "wouter";
import { useAuth } from "@/lib/auth";
import { useLang } from "@/lib/lang";
import { LanguageSwitcher } from "@/components/LanguageSwitcher";
import { WhatsAppSupportButton } from "@/components/WhatsAppSupportButton";
import { Button } from "@/components/ui/button";
import { SUPPORT_WHATSAPP, whatsappUrl } from "@/lib/whatsapp";
import { Shield, Clock, MessageCircle, CheckCircle, LogOut, Loader2 } from "lucide-react";

function buildWhatsappMessage(name: string | undefined, requestNumber: string | null | undefined): string {
  const safeName = (name ?? "").trim() || "there";
  const safeRequestNumber = (requestNumber ?? "").trim() || "not available";
  return (
    `Hello, I want to activate my 15-day free trial for ClinicSquad. ` +
    `Request Number: ${safeRequestNumber}. My Name: ${safeName}`
  );
}

export default function PendingActivationPage() {
  const { user, clinic, isAuthenticated, isLoading, logout } = useAuth();
  const { t } = useLang();
  const [, setLocation] = useLocation();

  useEffect(() => {
    if (isLoading) return;
    if (!isAuthenticated) {
      setLocation("/login");
      return;
    }
    if (
      clinic &&
      clinic.status === "active" &&
      clinic.subscriptionStatus !== "expired"
    ) {
      setLocation("/dashboard");
    }
  }, [isAuthenticated, isLoading, clinic, setLocation]);

  if (isLoading || !user || !clinic) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <Loader2 className="w-8 h-8 animate-spin text-primary" />
      </div>
    );
  }

  const whatsappMessage = buildWhatsappMessage(user.name, clinic.requestNumber);
  const whatsappActivateUrl = whatsappUrl(SUPPORT_WHATSAPP, whatsappMessage);

  return (
    <div className="min-h-screen bg-background flex flex-col">
      <header className="px-6 py-5 flex items-center justify-between border-b border-border/60">
        <div className="flex items-center gap-2">
          <div className="w-8 h-8 rounded-xl bg-primary flex items-center justify-center">
            <Shield className="w-4 h-4 text-primary-foreground" />
          </div>
          <span className="font-serif font-bold text-lg">ClinicSquad</span>
        </div>
        <div className="flex items-center gap-4">
          <LanguageSwitcher />
          <Button
            variant="ghost"
            size="sm"
            onClick={() => { logout(); setLocation("/login"); }}
            data-testid="button-logout"
          >
            <LogOut className="w-4 h-4 mr-2" />
            {t("sidebar.signOut")}
          </Button>
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center p-6">
        <div className="w-full max-w-2xl">
          <div className="relative overflow-hidden rounded-3xl border border-border bg-card shadow-xl">
            <div
              className="absolute inset-x-0 top-0 h-32 opacity-90"
              style={{
                background:
                  "linear-gradient(135deg, hsl(175 84% 32%) 0%, hsl(265 60% 65%) 100%)",
              }}
            />
            <div className="relative p-8 sm:p-10">
              <div className="flex items-center gap-3 mb-6">
                <div className="w-14 h-14 rounded-2xl bg-card border border-border shadow-md flex items-center justify-center">
                  <Clock className="w-7 h-7 text-primary" />
                </div>
                <span className="px-3 py-1 rounded-full text-xs font-semibold bg-accent/15 text-accent-foreground border border-accent/20">
                  {t("pending.status")}
                </span>
              </div>

              <h1
                className="text-2xl sm:text-3xl font-serif font-bold text-foreground leading-tight"
                data-testid="text-pending-headline"
              >
                {t("pending.title")}
              </h1>
              <p
                className="mt-3 text-muted-foreground leading-relaxed"
                data-testid="text-pending-body"
              >
                {t("pending.body")}
              </p>

              <div className="mt-6 grid sm:grid-cols-2 gap-3">
                <div className="rounded-xl border border-border bg-muted/30 p-4">
                  <p className="text-xs text-muted-foreground uppercase tracking-wide">{t("pending.clinic")}</p>
                  <p className="font-semibold text-foreground mt-1" data-testid="text-clinic-name">
                    {clinic.name}
                  </p>
                </div>
                <div className="rounded-xl border border-border bg-muted/30 p-4">
                  <p className="text-xs text-muted-foreground uppercase tracking-wide">{t("pending.account")}</p>
                  <p className="font-semibold text-foreground mt-1" data-testid="text-user-name">
                    {user.name}
                  </p>
                </div>
                <div className="rounded-xl border border-primary/25 bg-primary/5 p-4 sm:col-span-2">
                  <p className="text-xs text-muted-foreground uppercase tracking-wide">{t("pending.reqNum")}</p>
                  <p className="font-mono font-bold text-primary mt-1 tracking-wide" data-testid="text-request-number">
                    {clinic.requestNumber ?? t("x.assignedOnActivation")}
                  </p>
                  <p className="text-xs text-muted-foreground mt-1">
                    {t("pending.reqNumNote")}
                  </p>
                </div>
              </div>

              <a
                href={whatsappActivateUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="link-whatsapp-activate"
                className="group mt-8 flex items-center justify-center gap-3 w-full rounded-2xl px-6 py-5 text-base sm:text-lg font-semibold text-white shadow-lg transition-all hover:shadow-xl hover:scale-[1.01] active:scale-[0.99]"
                style={{
                  background:
                    "linear-gradient(135deg, #25D366 0%, #128C7E 100%)",
                }}
              >
                <MessageCircle className="w-6 h-6" />
                {t("pending.whatsapp")}
                <span className="hidden sm:inline text-sm font-normal opacity-90">
                  (+20 100 936 0198)
                </span>
              </a>

              <ul className="mt-8 space-y-2 text-sm text-muted-foreground">
                <li className="flex items-start gap-2">
                  <CheckCircle className="w-4 h-4 text-primary mt-0.5 shrink-0" />
                  {t("pending.step1")}
                </li>
                <li className="flex items-start gap-2">
                  <CheckCircle className="w-4 h-4 text-primary mt-0.5 shrink-0" />
                  {t("pending.step2")}
                </li>
                <li className="flex items-start gap-2">
                  <CheckCircle className="w-4 h-4 text-primary mt-0.5 shrink-0" />
                  {t("pending.step3")}
                </li>
              </ul>
            </div>
          </div>

          <p className="mt-6 text-center text-xs text-muted-foreground">
            {t("pending.footer")}
          </p>
        </div>
      </main>

      <WhatsAppSupportButton message={whatsappMessage} />
    </div>
  );
}
