import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { CalendarCheck2, Crown, Loader2, Plus } from "lucide-react";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useLang } from "@/lib/lang";
import { useToast } from "@/hooks/use-toast";

type RecoverySettings = {
  clinicId: string;
  enabled: boolean;
  entitled?: boolean;
  subscriptionStatus?: string | null;
  monthlyUtilityLimit?: number;
  overagePriceEgp?: number;
  confirmationLeadHours: number;
  finalReminderLeadHours: number;
  offerHoldMinutes: number;
  quietHoursStart: string;
  quietHoursEnd: string;
};
type ClinicService = { id: string; name: string; durationMinutes: number; defaultFee: number | null; active: boolean };
type RecoveryMetrics = { confirmed: number; cancelledByPatient: number; filledSlots: number; noResponse: number; estimatedRecoveredValue: number; sentMessages: number; monthlyUtilityUsed?: number; monthlyUtilityLimit?: number; overagePriceEgp?: number };

export function AppointmentRecoverySettings({ clinicId }: { clinicId: string }) {
  const { t } = useLang();
  const { toast } = useToast();
  const qc = useQueryClient();
  const query = useQuery<RecoverySettings>({
    queryKey: ["appointment-recovery-settings", clinicId],
    queryFn: () => customFetch(`/api/clinics/${clinicId}/appointment-recovery/settings`),
    enabled: !!clinicId,
  });
  const services = useQuery<{ data: ClinicService[] }>({
    queryKey: ["appointment-recovery-services", clinicId],
    queryFn: () => customFetch(`/api/clinics/${clinicId}/appointment-recovery/services`),
    enabled: !!clinicId && query.data?.entitled === true,
  });
  const metrics = useQuery<RecoveryMetrics>({
    queryKey: ["appointment-recovery-metrics", clinicId],
    queryFn: () => customFetch(`/api/clinics/${clinicId}/appointment-recovery/metrics`),
    enabled: !!clinicId && query.data?.entitled === true,
  });
  const [form, setForm] = useState<RecoverySettings | null>(null);
  const [serviceName, setServiceName] = useState("");
  const [serviceDuration, setServiceDuration] = useState(30);
  const [serviceFee, setServiceFee] = useState("");

  useEffect(() => { if (query.data) setForm(query.data); }, [query.data]);

  const save = useMutation({
    mutationFn: (data: RecoverySettings) => customFetch<RecoverySettings>(`/api/clinics/${clinicId}/appointment-recovery/settings`, {
      method: "PUT",
      body: JSON.stringify({
        enabled: data.enabled,
        confirmationLeadHours: data.confirmationLeadHours,
        finalReminderLeadHours: data.finalReminderLeadHours,
        offerHoldMinutes: data.offerHoldMinutes,
        quietHoursStart: data.quietHoursStart,
        quietHoursEnd: data.quietHoursEnd,
      }),
    }),
    onSuccess: (data) => {
      setForm(data);
      qc.invalidateQueries({ queryKey: ["appointment-recovery-settings", clinicId] });
      toast({ title: t("recovery.saved") });
    },
    onError: () => toast({ title: t("recovery.failed"), variant: "destructive" }),
  });

  const createService = useMutation({
    mutationFn: () => customFetch(`/api/clinics/${clinicId}/appointment-recovery/services`, {
      method: "POST",
      body: JSON.stringify({ name: serviceName.trim(), durationMinutes: serviceDuration, defaultFee: serviceFee ? Number(serviceFee) : null }),
    }),
    onSuccess: () => {
      setServiceName(""); setServiceFee("");
      qc.invalidateQueries({ queryKey: ["appointment-recovery-services", clinicId] });
    },
    onError: () => toast({ title: t("recovery.failed"), variant: "destructive" }),
  });

  const toggleService = useMutation({
    mutationFn: (service: ClinicService) => customFetch(`/api/clinics/${clinicId}/appointment-recovery/services/${service.id}`, {
      method: "PUT", body: JSON.stringify({ active: !service.active }),
    }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["appointment-recovery-services", clinicId] }),
  });

  if (query.isError) return <div className="rounded-xl border border-border bg-card p-6"><h2 className="font-semibold">{t("recovery.title")}</h2><p className="mt-1 text-sm text-muted-foreground">{t("recovery.failed")}</p></div>;
  if (!form) return <div className="rounded-xl border border-border bg-card p-6"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>;
  if (form.entitled === false) return (
    <div className="rounded-xl border border-border bg-card p-6">
      <div className="flex items-start gap-3">
        <Crown className="mt-0.5 h-5 w-5 text-primary" />
        <div>
          <h2 className="font-semibold">{t("recovery.premiumRequiredTitle")}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{t("recovery.premiumRequiredDesc")}</p>
          <Button asChild className="mt-4"><Link href="/subscription">{t("recovery.upgradePremium")}</Link></Button>
        </div>
      </div>
    </div>
  );

  const numberField = (label: string, key: "confirmationLeadHours" | "finalReminderLeadHours" | "offerHoldMinutes") => (
    <div><Label>{label}</Label><Input className="mt-1" type="number" min={0} value={form[key]} onChange={(e) => setForm({ ...form, [key]: Number(e.target.value) })} /></div>
  );
  const metricItems = metrics.data ? [
    [t("recovery.confirmedCount"), metrics.data.confirmed],
    [t("recovery.earlyCancellations"), metrics.data.cancelledByPatient],
    [t("recovery.filledSlots"), metrics.data.filledSlots],
    [t("recovery.noResponseCount"), metrics.data.noResponse],
    [t("recovery.recoveredValue"), metrics.data.estimatedRecoveredValue],
    [t("recovery.messagesUsed"), metrics.data.sentMessages],
    [t("recovery.monthlyUsage"), `${metrics.data.monthlyUtilityUsed ?? 0} / ${metrics.data.monthlyUtilityLimit ?? form.monthlyUtilityLimit ?? 1500}`],
  ] : [];

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-border bg-card p-6">
        <div className="mb-4 flex items-start gap-3">
          <CalendarCheck2 className="mt-0.5 h-5 w-5 text-primary" />
          <div><h2 className="font-semibold">{t("recovery.title")}</h2><p className="text-sm text-muted-foreground">{t("recovery.subtitle")}</p></div>
        </div>
        <label className="mb-4 flex items-center justify-between gap-4 rounded-lg border border-border p-3">
          <span className="text-sm font-medium">{t("recovery.enabled")}</span>
          <input type="checkbox" className="h-5 w-5 accent-primary" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} />
        </label>
        <div className="grid gap-4 sm:grid-cols-3">
          {numberField(t("recovery.confirmationLead"), "confirmationLeadHours")}
          {numberField(t("recovery.finalLead"), "finalReminderLeadHours")}
          {numberField(t("recovery.offerHold"), "offerHoldMinutes")}
        </div>
        <p className="mt-4 rounded-lg bg-muted/50 p-3 text-sm text-muted-foreground">{t("recovery.allowance")}</p>
        <p className="mt-3 rounded-lg bg-muted/50 p-3 text-sm text-muted-foreground">{t("recovery.platformManaged")}</p>
        <div className="mt-4 flex justify-end"><Button onClick={() => save.mutate(form)} disabled={save.isPending}>{save.isPending && <Loader2 className="me-2 h-4 w-4 animate-spin" />}{t("recovery.save")}</Button></div>
      </div>

      <div className="rounded-xl border border-border bg-card p-6">
        <h3 className="mb-3 font-semibold">{t("recovery.metrics")}</h3>
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {metricItems.map(([label, value]) => <div key={label} className="rounded-lg bg-muted/40 p-3"><p className="text-xl font-bold">{value}</p><p className="text-xs text-muted-foreground">{label}</p></div>)}
        </div>
      </div>

      <div className="rounded-xl border border-border bg-card p-6">
        <h3 className="mb-4 font-semibold">{t("recovery.services")}</h3>
        <div className="grid gap-3 sm:grid-cols-[2fr_1fr_1fr_auto] sm:items-end">
          <div><Label>{t("recovery.serviceName")}</Label><Input className="mt-1" value={serviceName} onChange={(e) => setServiceName(e.target.value)} /></div>
          <div><Label>{t("recovery.duration")}</Label><Input className="mt-1" type="number" min={5} max={480} value={serviceDuration} onChange={(e) => setServiceDuration(Number(e.target.value))} /></div>
          <div><Label>{t("recovery.defaultFee")}</Label><Input className="mt-1" type="number" min={0} value={serviceFee} onChange={(e) => setServiceFee(e.target.value)} /></div>
          <Button disabled={!serviceName.trim() || createService.isPending} onClick={() => createService.mutate()}><Plus className="me-2 h-4 w-4" />{t("recovery.addService")}</Button>
        </div>
        <div className="mt-4 space-y-2">
          {!services.data?.data.length && <p className="text-sm text-muted-foreground">{t("recovery.noServices")}</p>}
          {services.data?.data.map((service) => (
            <div key={service.id} className="flex flex-wrap items-center gap-3 rounded-lg border border-border px-3 py-2 text-sm">
              <span className="flex-1 font-medium">{service.name}</span>
              <span className="text-muted-foreground">{service.durationMinutes} min{service.defaultFee != null ? ` · ${service.defaultFee}` : ""}</span>
              <Button variant="ghost" size="sm" onClick={() => toggleService.mutate(service)}>{service.active ? t("recovery.active") : t("recovery.inactive")}</Button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
