import { useEffect, useRef, useState } from "react";
import { Link } from "wouter";
import { useVerifyEmail } from "@workspace/api-client-react";
import { useLang } from "@/lib/lang";
import { LanguageSwitcher } from "@/components/LanguageSwitcher";
import { Shield, Loader2, CheckCircle2, AlertTriangle } from "lucide-react";

export default function VerifyEmailPage() {
  const { t } = useLang();
  const verifyMut = useVerifyEmail();
  const [result, setResult] = useState<{ ok: boolean; kind?: string } | null>(null);
  const fired = useRef(false);

  const token = new URLSearchParams(window.location.search).get("token") ?? "";

  useEffect(() => {
    if (!token || fired.current) return;
    fired.current = true;
    verifyMut.mutate(
      { data: { token } },
      {
        onSuccess: (response: any) =>
          setResult({ ok: true, kind: response?.kind ?? response?.status }),
        onError: () => setResult({ ok: false }),
      },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  return (
    <div className="min-h-screen bg-background flex flex-col">
      <header className="flex items-center justify-between p-4 border-b border-border">
        <div className="flex items-center gap-2">
          <div className="w-8 h-8 rounded-lg bg-primary flex items-center justify-center">
            <Shield className="w-4 h-4 text-primary-foreground" />
          </div>
          <span className="font-serif font-bold">ClinicSquad</span>
        </div>
        <LanguageSwitcher />
      </header>

      <main className="flex-1 flex items-center justify-center p-6">
        <div className="w-full max-w-md text-center">
          {!token || (!result && !verifyMut.isError) ? (
            <div className="flex items-center justify-center py-20">
              <Loader2 className="w-6 h-6 animate-spin text-muted-foreground" />
            </div>
          ) : result?.ok ? (
            <div className="rounded-xl border border-primary/40 bg-primary/5 p-6">
              <CheckCircle2 className="w-10 h-10 text-primary mx-auto mb-3" />
              <h1 className="text-xl font-bold mb-2">{t("verify.title")}</h1>
              <p className="text-sm text-muted-foreground mb-4">
                {result.kind === "invitation"
                  ? t("verify.success.invitation")
                  : t("verify.success.account")}
              </p>
              <Link href="/login" className="inline-block text-primary underline font-medium">
                {t("auth.login.submit")}
              </Link>
            </div>
          ) : (
            <div className="rounded-xl border border-destructive/30 bg-destructive/10 p-6">
              <AlertTriangle className="w-10 h-10 text-destructive mx-auto mb-3" />
              <h1 className="text-xl font-bold mb-2">{t("verify.title")}</h1>
              <p className="text-sm text-muted-foreground mb-4">{t("verify.failed")}</p>
              <Link href="/resend-verification" className="inline-block text-primary underline font-medium">
                {t("resend.title.key")}
              </Link>
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
