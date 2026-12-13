import { useEffect, useState } from "react";
import { useLocation } from "wouter";
import { useAuth } from "@/lib/auth";
import { useLang } from "@/lib/lang";
import { LanguageSwitcher } from "@/components/LanguageSwitcher";
import { Button } from "@/components/ui/button";
import { SUPPORT_WHATSAPP, whatsappUrl } from "@/lib/whatsapp";
import { Shield, Clock, MessageCircle, Check, Copy, LogOut, Loader2 } from "lucide-react";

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
  const [copied, setCopied] = useState(false);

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

  const requestNumber = clinic.requestNumber ?? null;
  const whatsappMessage = buildWhatsappMessage(user.name, requestNumber);
  const whatsappSupportUrl = whatsappUrl(SUPPORT_WHATSAPP, whatsappMessage);

  async function copyRequestNumber() {
    if (!requestNumber) return;
    try {
      await navigator.clipboard.writeText(requestNumber);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="min-h-screen bg-background flex flex-col">
      <header className="px-5 sm:px-8 py-4 flex items-center justify-between border-b border-border/60">
        <div className="flex items-center gap-2.5">
          <div className="w-8 h-8 rounded-xl bg-primary flex items-center justify-center">
            <Shield className="w-4 h-4 text-primary-foreground" />
          </div>
          <span className="font-serif font-bold text-lg">ClinicSquad</span>
        </div>
        <div className="flex items-center gap-2">
          <LanguageSwitcher />
          <Button
            variant="ghost"
            size="sm"
            onClick={() => { logout(); setLocation("/login"); }}
            data-testid="button-logout"
          >
            <LogOut className="w-4 h-4 sm:mr-2" />
            <span className="hidden sm:inline">{t("sidebar.signOut")}</span>
          </Button>
        </div>
      </header>

      <main className="flex-1 px-5 sm:px-8 py-8 sm:py-14">
        <div className="w-full max-w-xl mx-auto">
          <div className="flex items-center gap-2 text-sm font-medium text-primary">
            <span className="relative flex h-2.5 w-2.5">
              <span className="absolute inline-flex h-full w-full rounded-full bg-primary/40 motion-safe:animate-ping" />
              <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-primary" />
            </span>
            {t("pending.status")}
          </div>

          <h1
            className="mt-3 text-2xl sm:text-3xl font-serif font-bold text-foreground leading-snug"
            data-testid="text-pending-headline"
          >
            {t("pending.headline")}
          </h1>
          <p
            className="mt-3 text-muted-foreground leading-relaxed"
            data-testid="text-pending-body"
          >
            {t("pending.body")}
          </p>

          <div className="mt-7 rounded-2xl border border-primary/20 bg-primary/[0.04] p-5">
            <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              {t("pending.reqNum")}
            </p>
            <div className="mt-2 flex items-center gap-3">
              <p
                className="font-mono text-2xl sm:text-3xl font-bold tracking-[0.08em] text-foreground break-all"
                data-testid="text-request-number"
              >
                {requestNumber ?? t("x.assignedOnActivation")}
              </p>
              {requestNumber && (
                <button
                  type="button"
                  onClick={copyRequestNumber}
                  aria-label={copied ? t("pending.copied") : t("pending.copy")}
                  data-testid="button-copy-request-number"
                  className="shrink-0 inline-flex items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40"
                >
                  {copied ? <Check className="w-3.5 h-3.5 text-primary" /> : <Copy className="w-3.5 h-3.5" />}
                  {copied ? t("pending.copied") : t("pending.copy")}
                </button>
              )}
            </div>
            <p className="mt-2 text-sm text-muted-foreground">{t("pending.reqNumNote")}</p>
          </div>

          <div className="mt-7">
            <h2 className="text-sm font-semibold text-foreground">{t("pending.next")}</h2>
            <ol className="mt-4 space-y-4">
              <li className="flex gap-3">
                <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground">
                  <Check className="w-3 h-3" />
                </span>
                <div>
                  <p className="text-sm font-medium text-foreground">{t("pending.step1")}</p>
                  <p className="text-xs text-muted-foreground mt-0.5">{t("pending.step1Note")}</p>
                </div>
              </li>
              <li className="flex gap-3">
                <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 border-primary bg-card">
                  <Clock className="w-3 h-3 text-primary" />
                </span>
                <div>
                  <p className="text-sm font-medium text-foreground">{t("pending.step2b")}</p>
                  <p className="text-xs text-muted-foreground mt-0.5">{t("pending.step2Note")}</p>
                </div>
              </li>
              <li className="flex gap-3 opacity-60">
                <span className="mt-0.5 h-5 w-5 shrink-0 rounded-full border-2 border-muted-foreground/40" />
                <div>
                  <p className="text-sm font-medium text-foreground">{t("pending.step3")}</p>
                  <p className="text-xs text-muted-foreground mt-0.5">{t("pending.step3Note")}</p>
                </div>
              </li>
            </ol>
          </div>

          <div className="mt-7 rounded-xl border border-border bg-muted/30 p-4">
            <p className="text-sm leading-relaxed text-muted-foreground">{t("pending.expectation")}</p>
          </div>

          <div className="mt-6 flex flex-col gap-1 text-sm">
            <p className="text-muted-foreground">{t("pending.supportLead")}</p>
            <a
              href={whatsappSupportUrl}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="link-whatsapp-activate"
              className="inline-flex w-fit items-center gap-1.5 font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 rounded"
            >
              <MessageCircle className="w-4 h-4" />
              {t("pending.support")}
            </a>
          </div>

          <dl className="mt-8 grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-3 border-t border-border/60 pt-5 text-sm">
            <div>
              <dt className="text-xs uppercase tracking-wide text-muted-foreground">{t("pending.clinic")}</dt>
              <dd className="mt-0.5 font-medium text-foreground" data-testid="text-clinic-name">
                {clinic.name}
              </dd>
            </div>
            <div>
              <dt className="text-xs uppercase tracking-wide text-muted-foreground">{t("pending.account")}</dt>
              <dd className="mt-0.5 font-medium text-foreground" data-testid="text-user-name">
                {user.name}
              </dd>
            </div>
          </dl>

          <p className="mt-6 text-xs text-muted-foreground">{t("pending.footer")}</p>
        </div>
      </main>
    </div>
  );
}
