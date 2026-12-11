import { useMemo, useState } from "react";
import {
  customFetch,
  useListPatients,
  useListTeamMembers,
  getListPatientsQueryKey,
  getListTeamMembersQueryKey,
} from "@workspace/api-client-react";
import { useAuth } from "@/lib/auth";
import { useLang } from "@/lib/lang";
import { DashboardLayout } from "@/components/layout/DashboardLayout";
import { ProtectedRoute } from "@/components/ProtectedRoute";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Loader2, Wallet, ListOrdered, DoorOpen } from "lucide-react";
import { useToast } from "@/hooks/use-toast";

/**
 * Reception: the visit-linked journey, wired to the gate endpoints.
 *
 * Local prototype for the approved design (Adel, Dec 11 2026): open a visit for
 * a patient, record the payment against that visit, then send the visit to the
 * queue. Waiving stays with the clinic owner and is not exposed here.
 *
 * Every endpoint behind this screen is closed unless VISITS_GATE_ENABLED is on,
 * so the screen is inert in any deployment where the flag is off.
 */

type Visit = {
  id: string;
  status?: string | null;
  visitType?: string | null;
  amount?: string | number | null;
  paymentStatus?: string | null;
  condition?: {
    queueable?: boolean;
    paidCashLinkedToVisit?: boolean;
    hasActiveWaiver?: boolean;
    paymentStatus?: string | null;
  } | null;
};

const METHODS = ["cash", "vodafone_cash", "instapay", "card", "other"] as const;

function apiError(error: unknown): string {
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message?: unknown }).message ?? "");
  }
  return "";
}

export default function ReceptionPage() {
  const { clinic } = useAuth();
  const { t } = useLang();
  const { toast } = useToast();
  const clinicId = clinic?.id ?? "";

  const [patientId, setPatientId] = useState("");
  const [doctorId, setDoctorId] = useState("none");
  const [visit, setVisit] = useState<Visit | null>(null);
  const [amount, setAmount] = useState("150");
  const [method, setMethod] = useState<string>("cash");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { data: patients } = useListPatients(clinicId, {}, {
    query: { enabled: !!clinicId, queryKey: getListPatientsQueryKey(clinicId, {}) },
  });
  const rows = useMemo(() => patients?.data ?? [], [patients]);

  const { data: team } = useListTeamMembers(clinicId, {
    query: { enabled: !!clinicId, queryKey: getListTeamMembersQueryKey(clinicId) },
  });
  const doctors = useMemo(
    // The generated client's TeamMemberRole enum is stale (admin/secretary/nurse)
    // while the server accepts doctor and assistant too, so compare as a string.
    () => (team?.members ?? []).filter((m) => (m.role as string) === "doctor"),
    [team],
  );

  async function run(step: string, work: () => Promise<void>) {
    setBusy(step);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(apiError(err));
    } finally {
      setBusy(null);
    }
  }

  function openVisit() {
    if (!patientId) return;
    return run("open", async () => {
      const created = await customFetch<Visit>(
        `/api/clinics/${clinicId}/patients/${patientId}/visits`,
        {
          method: "POST",
          body: JSON.stringify({
            visitType: "New Consultation",
            doctorId: doctorId === "none" ? null : doctorId,
          }),
        },
      );
      setVisit(created);
      toast({ title: "تم فتح الزيارة" });
    });
  }

  function refreshVisit(id: string) {
    return customFetch<Visit>(`/api/clinics/${clinicId}/visits/${id}`).then(setVisit);
  }

  function recordPayment() {
    if (!visit) return;
    return run("pay", async () => {
      await customFetch(`/api/clinics/${clinicId}/visits/${visit.id}/payments`, {
        method: "POST",
        body: JSON.stringify({ amount: Number(amount), method }),
      });
      await refreshVisit(visit.id);
      toast({ title: "تم تسجيل الدفع" });
    });
  }

  function sendToQueue() {
    if (!visit) return;
    return run("queue", async () => {
      await customFetch(`/api/clinics/${clinicId}/visits/${visit.id}/queue`, { method: "POST" });
      await refreshVisit(visit.id);
      toast({ title: "الزيارة دخلت الطابور" });
    });
  }

  const queueable = visit?.condition?.queueable === true;

  return (
    <ProtectedRoute>
      <DashboardLayout>
        <div className="space-y-6 max-w-3xl" dir="rtl">
          <div>
            <h1 className="text-2xl font-bold">{"الاستقبال"}</h1>
            <p className="text-sm text-muted-foreground mt-1">{"افتح زيارة للمريض، سجّل الدفع عليها، وبعدها أدخلها الطابور"}</p>
          </div>

          <Card>
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2">
                <DoorOpen className="h-4 w-4" />
                {"١. فتح الزيارة"}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <Label>{"المريض"}</Label>
              <Select value={patientId} onValueChange={setPatientId}>
                <SelectTrigger data-testid="select-patient">
                  <SelectValue placeholder={"اختر المريض"} />
                </SelectTrigger>
                <SelectContent>
                  {rows.map((p: { id: string; name: string; phone?: string | null }) => (
                    <SelectItem key={p.id} value={p.id}>
                      {p.name} — {p.phone ?? ""}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Label>الطبيب (اختياري)</Label>
              <Select value={doctorId} onValueChange={setDoctorId}>
                <SelectTrigger data-testid="select-doctor">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="none">بدون تعيين</SelectItem>
                  {doctors.map((d) => (
                    <SelectItem key={d.id} value={d.id}>
                      {d.name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                data-testid="button-open-visit"
                onClick={openVisit}
                disabled={!patientId || busy !== null}
              >
                {busy === "open" && <Loader2 className="h-4 w-4 animate-spin" />}
                {"فتح زيارة"}
              </Button>
              {visit && (
                <p className="text-sm" data-testid="text-visit-id">
                  {"الزيارة"}: {visit.id} — {visit.status ?? ""}
                </p>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2">
                <Wallet className="h-4 w-4" />
                {"٢. تسجيل الدفع"}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <Label>{"المبلغ"}</Label>
              <Input
                data-testid="input-amount"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                inputMode="decimal"
              />
              <Label>{"طريقة الدفع"}</Label>
              <Select value={method} onValueChange={setMethod}>
                <SelectTrigger data-testid="select-method">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {METHODS.map((m) => (
                    <SelectItem key={m} value={m}>
                      {t(`checkout.method.${m}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <Button
                data-testid="button-record-payment"
                onClick={recordPayment}
                disabled={!visit || busy !== null}
              >
                {busy === "pay" && <Loader2 className="h-4 w-4 animate-spin" />}
                {"تسجيل الدفع للزيارة"}
              </Button>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2">
                <ListOrdered className="h-4 w-4" />
                {"٣. دخول الطابور"}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <p className="text-sm text-muted-foreground" data-testid="text-condition">
                {visit
                  ? `${"جاهزة للطابور"}: ${queueable ? "نعم" : "لا"}`
                  : "افتح زيارة أولًا"}
              </p>
              <Button
                data-testid="button-queue"
                onClick={sendToQueue}
                disabled={!visit || busy !== null}
              >
                {busy === "queue" && <Loader2 className="h-4 w-4 animate-spin" />}
                {"إرسال إلى قائمة الانتظار"}
              </Button>
            </CardContent>
          </Card>

          {error && (
            <p className="text-sm text-destructive" data-testid="text-error">
              {error}
            </p>
          )}
        </div>
      </DashboardLayout>
    </ProtectedRoute>
  );
}
