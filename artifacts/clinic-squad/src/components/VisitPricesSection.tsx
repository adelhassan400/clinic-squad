import { useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  useListPrices,
  getListPricesQueryKey,
  useCreatePrice,
  type ClinicVisitPrice,
} from "@workspace/api-client-react";
import { useLang } from "@/lib/lang";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Loader2, Banknote } from "lucide-react";
import { ALL_VISIT_TYPES, type VisitType } from "@/lib/visit-types";
import { useCurrency } from "@/lib/currency";

const STORAGE_PREFIX = "clinicsquad:visit-prices:";
const IMPORTED_PREFIX = "clinicsquad:visit-prices-imported:";

/**
 * Server-side versioned visit prices (owner-level). On first load, any legacy
 * localStorage prices for this clinic are imported once as price versions;
 * the marker key makes the import idempotent.
 */
export function VisitPricesSection({ clinicId }: { clinicId: string }) {
  const { t } = useLang();
  const { toast } = useToast();
  const qc = useQueryClient();
  const pricesQ = useListPrices(clinicId);
  const createMut = useCreatePrice();
  const { format: formatCurrency } = useCurrency();
  const [visitType, setVisitType] = useState<VisitType>("New Consultation");
  const [amount, setAmount] = useState("");

  // One-time idempotent import of legacy localStorage prices.
  useEffect(() => {
    if (!clinicId) return;
    try {
      const marker = window.localStorage.getItem(`${IMPORTED_PREFIX}${clinicId}`);
      const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${clinicId}`);
      if (marker || !raw) return;
      const parsed = JSON.parse(raw) as Record<string, number>;
      const entries = ALL_VISIT_TYPES.filter((vt) => typeof parsed?.[vt] === "number" && parsed[vt] > 0);
      if (entries.length === 0) {
        window.localStorage.setItem(`${IMPORTED_PREFIX}${clinicId}`, new Date().toISOString());
        return;
      }
      (async () => {
        for (const vt of entries) {
          try {
            await createMut.mutateAsync({ clinicId, data: { visitType: vt, amount: parsed[vt] } });
          } catch {
            // A conflict means an equivalent version already exists; skip it.
          }
        }
        window.localStorage.setItem(`${IMPORTED_PREFIX}${clinicId}`, new Date().toISOString());
        qc.invalidateQueries({ queryKey: getListPricesQueryKey(clinicId) });
      })();
    } catch {
      /* storage unavailable; skip import */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clinicId]);

  // Latest version per visit type (+ doctor) for display.
  const current = useMemo(() => {
    const rows = (pricesQ.data ?? []) as ClinicVisitPrice[];
    const seen = new Set<string>();
    const out: ClinicVisitPrice[] = [];
    for (const r of rows) {
      const key = `${r.visitType}|${r.doctorId ?? ""}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(r);
    }
    return out;
  }, [pricesQ.data]);

  const onAdd = async () => {
    const value = Number(amount);
    if (!visitType || !Number.isFinite(value) || value < 0) {
      toast({ title: t("prices.invalidAmount"), variant: "destructive" });
      return;
    }
    try {
      await createMut.mutateAsync({ clinicId, data: { visitType, amount: value } });
      setAmount("");
      toast({ title: t("prices.saved") });
      qc.invalidateQueries({ queryKey: getListPricesQueryKey(clinicId) });
    } catch (err: any) {
      toast({
        title: t("prices.saveFailed"),
        description: err?.message ?? "",
        variant: "destructive",
      });
    }
  };

  return (
    <div className="rounded-xl border border-border bg-card p-6">
      <h2 className="font-semibold mb-1 flex items-center gap-2">
        <Banknote className="w-4 h-4 text-primary" />
        {t("prices.title")}
      </h2>
      <p className="text-xs text-muted-foreground mb-4">{t("prices.subtitle")}</p>

      {pricesQ.isLoading ? (
        <div className="flex justify-center py-6">
          <Loader2 className="w-5 h-5 animate-spin text-muted-foreground" />
        </div>
      ) : current.length === 0 ? (
        <p className="text-sm text-muted-foreground mb-4">{t("prices.empty")}</p>
      ) : (
        <div className="space-y-2 mb-4">
          {current.map((p) => (
            <div key={p.id} className="flex items-center justify-between text-sm">
              <span>{p.visitType}{p.doctorId ? ` (${t("prices.doctorSpecific")})` : ""}</span>
              <span className="font-mono font-semibold">{formatCurrency(Number(p.amount))}</span>
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-col sm:flex-row gap-3 items-end">
        <div className="flex-1 w-full">
          <Label className="text-xs">{t("prices.visitType")}</Label>
          <select
            className="mt-1 w-full h-9 rounded-md border border-input bg-background px-3 text-sm"
            value={visitType}
            onChange={(e) => setVisitType(e.target.value as VisitType)}
            data-testid="select-price-visit-type"
          >
            {ALL_VISIT_TYPES.map((vt) => (
              <option key={vt} value={vt}>{vt}</option>
            ))}
          </select>
        </div>
        <div className="w-full sm:w-36">
          <Label className="text-xs">{t("prices.amount")}</Label>
          <Input
            type="number"
            min="0"
            step="0.01"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            className="mt-1"
            data-testid="input-price-amount"
          />
        </div>
        <Button onClick={onAdd} disabled={createMut.isPending} data-testid="button-add-price">
          {createMut.isPending && <Loader2 className="w-4 h-4 me-2 animate-spin" />}
          {t("prices.add")}
        </Button>
      </div>
      <p className="text-[11px] text-muted-foreground mt-3">{t("prices.note")}</p>
    </div>
  );
}
