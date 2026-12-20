import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { CalendarCheck2, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useLang } from "@/lib/lang";
import { useToast } from "@/hooks/use-toast";

type RecoverySettings = {
  clinicId: string;
  enabled: boolean;
  confirmationLeadHours: number;
  finalReminderLeadHours: number;
  offerHoldMinutes: number;
  quietHoursStart: string;
  quietHoursEnd: string;
  whatsappProvider: string;
  whatsappSenderId: string | null;
};

export function AppointmentRecoverySettings({ clinicId }: { clinicId: string }) {
  const { t } = useLang();
  const { toast } = useToast();
  const qc = useQueryClient();
  const query = useQuery<RecoverySettings>({
    queryKey: ["appointment-recovery-settings", clinicId],
    queryFn: () => customFetch(`/api/clinics/${clinicId}/appointment-recovery/settings`),
    enabled: !!clinicId,
  });
  const [form, setForm] = useState<RecoverySettings | null>(null);

  useEffect(() => {
    if (query.data) setForm(query.data);
  }, [query.data]);

  const save = useMutation({
    mutationFn: (data: RecoverySettings) =>
      customFetch<RecoverySettings>(`/api/clinics/${clinicId}/appointment-recovery/settings`, {
        method: "PUT",
        body: JSON.stringify({
          enabled: data.enabled,
          confirmationLeadHours: data.confirmationLeadHours,
          finalReminderLeadHours: data.finalReminderLeadHours,
          offerHoldMinutes: data.offerHoldMinutes,
          quietHoursStart: data.quietHoursStart,
          quietHoursEnd: data.quietHoursEnd,
          whatsappSenderId: data.whatsappSenderId,
          whatsappProvider: data.whatsappProvider,
        }),
      }),
    onSuccess: (data) => {
      setForm(data);
      qc.invalidateQueries({ queryKey: ["appointment-recovery-settings", clinicId] });
      toast({ title: t("recovery.saved") });
    },
    onError: () => toast({ title: t("recovery.failed"), variant: "destructive" }),
  });

  if (query.isError) {
    return (
      <div className="rounded-xl border border-border bg-card p-6">
        <h2 className="font-semibold">{t("recovery.title")}</h2>
        <p className="mt-1 text-sm text-muted-foreground">{t("recovery.failed")}</p>
      </div>
    );
  }

  if (!form) {
    return (
      <div className="rounded-xl border border-border bg-card p-6">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const numberField = (
    label: string,
    key: "confirmationLeadHours" | "finalReminderLeadHours" | "offerHoldMinutes",
  ) => (
    <div>
      <Label>{label}</Label>
      <Input
        className="mt-1"
        type="number"
        min={0}
        value={form[key]}
        onChange={(event) => setForm({ ...form, [key]: Number(event.target.value) })}
      />
    </div>
  );

  return (
    <div className="rounded-xl border border-border bg-card p-6">
      <div className="mb-4 flex items-start gap-3">
        <CalendarCheck2 className="mt-0.5 h-5 w-5 text-primary" />
        <div>
          <h2 className="font-semibold">{t("recovery.title")}</h2>
          <p className="text-sm text-muted-foreground">{t("recovery.subtitle")}</p>
        </div>
      </div>

      <label className="mb-4 flex items-center justify-between gap-4 rounded-lg border border-border p-3">
        <span className="text-sm font-medium">{t("recovery.enabled")}</span>
        <input
          type="checkbox"
          className="h-5 w-5 accent-primary"
          checked={form.enabled}
          onChange={(event) => setForm({ ...form, enabled: event.target.checked })}
        />
      </label>

      <div className="grid gap-4 sm:grid-cols-3">
        {numberField(t("recovery.confirmationLead"), "confirmationLeadHours")}
        {numberField(t("recovery.finalLead"), "finalReminderLeadHours")}
        {numberField(t("recovery.offerHold"), "offerHoldMinutes")}
      </div>

      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        <div>
          <Label>{t("recovery.provider")}</Label>
          <select
            className="mt-1 h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
            value={form.whatsappProvider}
            onChange={(event) => setForm({ ...form, whatsappProvider: event.target.value })}
          >
            <option value="disabled">{t("recovery.providerDisabled")}</option>
            <option value="meta">{t("recovery.providerMeta")}</option>
          </select>
        </div>
        <div>
          <Label>{t("recovery.senderId")}</Label>
          <Input
            className="mt-1"
            value={form.whatsappSenderId ?? ""}
            onChange={(event) =>
              setForm({ ...form, whatsappSenderId: event.target.value.trim() || null })
            }
          />
        </div>
      </div>

      <p className="mt-4 rounded-lg bg-muted/50 p-3 text-sm text-muted-foreground">
        {t("recovery.disabledNote")}
      </p>

      <div className="mt-4 flex justify-end">
        <Button onClick={() => save.mutate(form)} disabled={save.isPending}>
          {save.isPending && <Loader2 className="me-2 h-4 w-4 animate-spin" />}
          {t("recovery.save")}
        </Button>
      </div>
    </div>
  );
}
