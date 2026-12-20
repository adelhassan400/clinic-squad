import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { customFetch, useListPatients, useListTeamMembers } from "@workspace/api-client-react";
import { CalendarClock, Crown, Loader2, Pause, Play, Plus, Trash2 } from "lucide-react";
import { Link } from "wouter";
import { DashboardLayout } from "@/components/layout/DashboardLayout";
import { ProtectedRoute } from "@/components/ProtectedRoute";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useAuth } from "@/lib/auth";
import { useLang } from "@/lib/lang";
import { useToast } from "@/hooks/use-toast";

type WaitlistEntry = {
  id: string;
  patientId: string;
  patientName: string | null;
  patientPhone: string | null;
  doctorId: string | null;
  serviceId: string | null;
  durationMinutes: number;
  earliestDate: string | null;
  latestDate: string | null;
  preferredTimeFrom: string | null;
  preferredTimeTo: string | null;
  acceptsSameDay: boolean;
  priority: number;
  status: string;
  notes: string | null;
  createdAt: string;
};

type RecoveryTask = {
  id: string;
  type: string;
  status: string;
  dueAt: string;
  payload: Record<string, unknown>;
};

export default function CancellationWaitlistPage() {
  const { clinic, user } = useAuth();
  const { t } = useLang();
  const { toast } = useToast();
  const qc = useQueryClient();
  const clinicId = clinic?.id ?? "";
  const hasRecoveryEntitlement =
    clinic?.subscriptionStatus === "premium" ||
    (clinic?.subscriptionStatus === "trial" &&
      (!clinic.trialEndDate || new Date(clinic.trialEndDate) > new Date()));
  const [patientId, setPatientId] = useState("");
  const [durationMinutes, setDurationMinutes] = useState(30);
  const [priority, setPriority] = useState(0);
  const [notes, setNotes] = useState("");
  const [doctorId, setDoctorId] = useState("");
  const [serviceId, setServiceId] = useState("");
  const [earliestDate, setEarliestDate] = useState("");
  const [latestDate, setLatestDate] = useState("");
  const [preferredTimeFrom, setPreferredTimeFrom] = useState("");
  const [preferredTimeTo, setPreferredTimeTo] = useState("");
  const [acceptsSameDay, setAcceptsSameDay] = useState(true);

  const patients = useListPatients(
    clinicId,
    { limit: 1000 },
    { query: { enabled: !!clinicId && hasRecoveryEntitlement, queryKey: ["recovery-patients", clinicId] } },
  );
  const team = useListTeamMembers(clinicId, { query: { enabled: !!clinicId && hasRecoveryEntitlement, queryKey: ["appointment-team", clinicId] } });
  const doctors = (team.data?.members ?? []).filter((member) => ["doctor", "admin"].includes(member.role as string));
  const services = useQuery<{ data: Array<{ id: string; name: string; durationMinutes: number; active: boolean }> }>({ queryKey: ["appointment-recovery-services", clinicId], queryFn: () => customFetch(`/api/clinics/${clinicId}/appointment-recovery/services`), enabled: !!clinicId && hasRecoveryEntitlement });
  const waitlist = useQuery<{ data: WaitlistEntry[] }>({
    queryKey: ["cancellation-waitlist", clinicId],
    queryFn: () => customFetch(`/api/clinics/${clinicId}/appointment-recovery/waitlist`),
    enabled: !!clinicId && hasRecoveryEntitlement,
  });
  const tasks = useQuery<{ data: RecoveryTask[] }>({
    queryKey: ["appointment-recovery-tasks", clinicId],
    queryFn: () => customFetch(`/api/clinics/${clinicId}/appointment-recovery/tasks`),
    enabled: !!clinicId && hasRecoveryEntitlement,
  });

  const invalidate = () => {
    qc.invalidateQueries({ queryKey: ["cancellation-waitlist", clinicId] });
    qc.invalidateQueries({ queryKey: ["appointment-recovery-tasks", clinicId] });
  };

  const create = useMutation({
    mutationFn: () =>
      customFetch(`/api/clinics/${clinicId}/appointment-recovery/waitlist`, {
        method: "POST",
        body: JSON.stringify({
          patientId,
          doctorId: doctorId || null,
          serviceId: serviceId || null,
          durationMinutes,
          earliestDate: earliestDate || null,
          latestDate: latestDate || null,
          preferredTimeFrom: preferredTimeFrom || null,
          preferredTimeTo: preferredTimeTo || null,
          priority,
          notes: notes.trim() || null,
          acceptsSameDay,
        }),
      }),
    onSuccess: () => {
      setPatientId("");
      setNotes("");
      invalidate();
    },
    onError: () => toast({ title: t("recovery.failed"), variant: "destructive" }),
  });

  const update = useMutation({
    mutationFn: ({ id, status }: { id: string; status: string }) =>
      customFetch(`/api/clinics/${clinicId}/appointment-recovery/waitlist/${id}`, {
        method: "PUT",
        body: JSON.stringify({ status }),
      }),
    onSuccess: invalidate,
  });

  const remove = useMutation({
    mutationFn: (id: string) =>
      customFetch(`/api/clinics/${clinicId}/appointment-recovery/waitlist/${id}`, {
        method: "DELETE",
      }),
    onSuccess: invalidate,
  });

  const completeTask = useMutation({
    mutationFn: (id: string) =>
      customFetch(`/api/clinics/${clinicId}/appointment-recovery/tasks/${id}/complete`, {
        method: "POST",
      }),
    onSuccess: invalidate,
  });

  const canOperate =
    user?.role === "admin" ||
    user?.role === "manager" ||
    user?.role === "secretary" ||
    (!!user && clinic?.ownerId === user.id);

  return (
    <ProtectedRoute>
      <DashboardLayout>
        <div className="mx-auto max-w-6xl p-4 sm:p-6">
          <div className="mb-6 flex items-start gap-3">
            <CalendarClock className="mt-1 h-6 w-6 text-primary" />
            <div>
              <h1 className="text-2xl font-bold">{t("recovery.waitlistTitle")}</h1>
              <p className="mt-0.5 text-sm text-muted-foreground">{t("recovery.waitlistSubtitle")}</p>
            </div>
          </div>

          {!hasRecoveryEntitlement ? (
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
          ) : !canOperate ? (
            <div className="rounded-xl border border-border bg-card p-6 text-sm text-muted-foreground">
              {t("recovery.failed")}
            </div>
          ) : (
            <>
              <div className="mb-6 rounded-xl border border-border bg-card p-5">
                <h2 className="mb-4 font-semibold">{t("recovery.addPatient")}</h2>
                <div className="grid gap-4 md:grid-cols-3 md:items-end">
                  <div>
                    <Label>{t("recovery.patient")}</Label>
                    <select
                      className="mt-1 h-10 w-full rounded-md border border-input bg-background px-3 text-sm"
                      value={patientId}
                      onChange={(event) => setPatientId(event.target.value)}
                    >
                      <option value="">—</option>
                      {(patients.data?.data ?? []).map((patient) => (
                        <option key={patient.id} value={patient.id}>
                          {patient.name} · {patient.phone}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <Label>{t("recovery.duration")}</Label>
                    <Input
                      className="mt-1"
                      type="number"
                      min={5}
                      max={480}
                      value={durationMinutes}
                      onChange={(event) => setDurationMinutes(Number(event.target.value))}
                    />
                  </div>
                  <div>
                    <Label>{t("recovery.priority")}</Label>
                    <Input
                      className="mt-1"
                      type="number"
                      value={priority}
                      onChange={(event) => setPriority(Number(event.target.value))}
                    />
                  </div>
                  <div><Label>{t("recovery.doctor")}</Label><select className="mt-1 h-10 w-full rounded-md border border-input bg-background px-3 text-sm" value={doctorId} onChange={(e) => setDoctorId(e.target.value)}><option value="">{t("recovery.anyDoctor")}</option>{doctors.map((doctor) => <option key={doctor.id} value={doctor.id}>{doctor.name || doctor.email}</option>)}</select></div>
                  <div><Label>{t("recovery.service")}</Label><select className="mt-1 h-10 w-full rounded-md border border-input bg-background px-3 text-sm" value={serviceId} onChange={(e) => { setServiceId(e.target.value); const service = services.data?.data.find((item) => item.id === e.target.value); if (service) setDurationMinutes(service.durationMinutes); }}><option value="">{t("recovery.anyService")}</option>{(services.data?.data ?? []).filter((service) => service.active).map((service) => <option key={service.id} value={service.id}>{service.name}</option>)}</select></div>
                  <div><Label>{t("recovery.earliestDate")}</Label><Input className="mt-1" type="date" value={earliestDate} onChange={(e) => setEarliestDate(e.target.value)} /></div>
                  <div><Label>{t("recovery.latestDate")}</Label><Input className="mt-1" type="date" value={latestDate} onChange={(e) => setLatestDate(e.target.value)} /></div>
                  <div><Label>{t("recovery.preferredFrom")}</Label><Input className="mt-1" type="time" value={preferredTimeFrom} onChange={(e) => setPreferredTimeFrom(e.target.value)} /></div>
                  <div><Label>{t("recovery.preferredTo")}</Label><Input className="mt-1" type="time" value={preferredTimeTo} onChange={(e) => setPreferredTimeTo(e.target.value)} /></div>
                  <label className="flex items-center gap-2 text-sm"><input type="checkbox" className="h-4 w-4 accent-primary" checked={acceptsSameDay} onChange={(e) => setAcceptsSameDay(e.target.checked)} />{t("recovery.acceptsSameDay")}</label>
                  <div>
                    <Label>{t("recovery.notes")}</Label>
                    <Input
                      className="mt-1"
                      value={notes}
                      onChange={(event) => setNotes(event.target.value)}
                    />
                  </div>
                  <Button disabled={!patientId || create.isPending} onClick={() => create.mutate()}>
                    {create.isPending ? (
                      <Loader2 className="me-2 h-4 w-4 animate-spin" />
                    ) : (
                      <Plus className="me-2 h-4 w-4" />
                    )}
                    {t("recovery.add")}
                  </Button>
                </div>
              </div>

              <div className="overflow-hidden rounded-xl border border-border bg-card">
                {waitlist.isLoading ? (
                  <div className="p-8 text-center">
                    <Loader2 className="mx-auto h-6 w-6 animate-spin text-muted-foreground" />
                  </div>
                ) : !waitlist.data?.data.length ? (
                  <div className="p-10 text-center text-sm text-muted-foreground">{t("recovery.empty")}</div>
                ) : (
                  waitlist.data.data.map((entry) => (
                    <div
                      key={entry.id}
                      className="flex flex-wrap items-center gap-3 border-b border-border px-5 py-4 last:border-0"
                    >
                      <div className="min-w-48 flex-1">
                        <p className="font-medium">{entry.patientName ?? entry.patientId}</p>
                        <p className="text-sm text-muted-foreground">
                          {entry.patientPhone ?? ""} · {entry.durationMinutes} min
                          {entry.doctorId ? ` · ${doctors.find((d) => d.id === entry.doctorId)?.name ?? t("recovery.doctor")}` : ""}
                          {entry.serviceId ? ` · ${services.data?.data.find((service) => service.id === entry.serviceId)?.name ?? t("recovery.service")}` : ""}
                          {entry.earliestDate || entry.latestDate ? ` · ${entry.earliestDate ?? "…"} → ${entry.latestDate ?? "…"}` : ""}
                          {entry.preferredTimeFrom || entry.preferredTimeTo ? ` · ${entry.preferredTimeFrom ?? "…"}–${entry.preferredTimeTo ?? "…"}` : ""}
                          {` · ${entry.acceptsSameDay ? t("recovery.sameDay") : t("recovery.notSameDay")}`}
                          {entry.notes ? ` · ${entry.notes}` : ""}
                        </p>
                      </div>
                      <Badge variant="secondary">{t(`recovery.status.${entry.status}`)}</Badge>
                      {entry.status === "waiting" && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => update.mutate({ id: entry.id, status: "paused" })}
                        >
                          <Pause className="me-1 h-4 w-4" /> {t("recovery.pause")}
                        </Button>
                      )}
                      {entry.status === "paused" && (
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => update.mutate({ id: entry.id, status: "waiting" })}
                        >
                          <Play className="me-1 h-4 w-4" /> {t("recovery.resume")}
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="icon"
                        className="text-destructive"
                        title={t("recovery.delete")}
                        onClick={() => remove.mutate(entry.id)}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </div>
                  ))
                )}
              </div>

              {!!tasks.data?.data.length && (
                <div className="mt-6 rounded-xl border border-border bg-card p-5">
                  <h2 className="mb-3 font-semibold">{t("recovery.pendingTasks")}</h2>
                  <div className="space-y-2">
                    {tasks.data.data.slice(0, 20).map((task) => (
                      <div key={task.id} className="flex items-center gap-3 rounded-lg bg-muted/40 px-3 py-2 text-sm">
                        <span className="flex-1">
                          {t(`recovery.task.${task.type}`) === `recovery.task.${task.type}` ? t("recovery.task.generic") : t(`recovery.task.${task.type}`)} · {new Date(task.dueAt).toLocaleString()}
                        </span>
                        <Button variant="ghost" size="sm" onClick={() => completeTask.mutate(task.id)}>
                          {t("recovery.complete")}
                        </Button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </DashboardLayout>
    </ProtectedRoute>
  );
}
