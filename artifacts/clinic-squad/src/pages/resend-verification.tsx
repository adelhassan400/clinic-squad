import { useState } from "react";
import { Link } from "wouter";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { z } from "zod";
import { useResendVerification } from "@workspace/api-client-react";
import { useLang } from "@/lib/lang";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { LanguageSwitcher } from "@/components/LanguageSwitcher";
import { Shield, Loader2, CheckCircle2 } from "lucide-react";

const schema = z.object({
  email: z.string().email("Enter a valid email"),
});
type FormData = z.infer<typeof schema>;

export default function ResendVerificationPage() {
  const { t } = useLang();
  const resendMut = useResendVerification();
  const [done, setDone] = useState<string | null>(null);

  const { register, handleSubmit, formState: { errors } } = useForm<FormData>({
    resolver: zodResolver(schema),
  });

  const onSubmit = (data: FormData) => {
    resendMut.mutate(
      { data },
      {
        onSuccess: (response: any) => setDone(response?.message ?? ""),
        onError: () => setDone(""),
      },
    );
  };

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
        <div className="w-full max-w-md">
          {done !== null ? (
            <div className="rounded-xl border border-primary/40 bg-primary/5 p-6 text-center">
              <CheckCircle2 className="w-10 h-10 text-primary mx-auto mb-3" />
              <h1 className="text-xl font-bold mb-2">{t("resend.title.key")}</h1>
              {done && <p className="text-sm text-muted-foreground mb-4">{done}</p>}
              <Link href="/login" className="inline-block text-primary underline font-medium">
                {t("resend.backToLogin")}
              </Link>
            </div>
          ) : (
            <>
              <div className="mb-6 text-center">
                <h1 className="text-2xl font-bold mb-2">{t("resend.title.key")}</h1>
                <p className="text-sm text-muted-foreground">{t("resend.subtitle")}</p>
              </div>
              <form onSubmit={handleSubmit(onSubmit)} className="space-y-4">
                <div>
                  <Label htmlFor="email">{t("auth.login.email")}</Label>
                  <Input
                    id="email"
                    type="email"
                    {...register("email")}
                    className="mt-1.5"
                    data-testid="input-resend-email"
                  />
                  {errors.email && (
                    <p className="text-xs text-destructive mt-1">{errors.email.message}</p>
                  )}
                </div>
                <Button
                  type="submit"
                  className="w-full"
                  disabled={resendMut.isPending}
                  data-testid="button-resend-submit"
                >
                  {resendMut.isPending && <Loader2 className="w-4 h-4 me-2 animate-spin" />}
                  {t("resend.submit")}
                </Button>
              </form>
            </>
          )}
        </div>
      </main>
    </div>
  );
}
