import { ReactNode, useEffect, useState } from "react";
import { Link, useLocation } from "wouter";
import { useAuth, type AuthClinic, type AuthUser } from "@/lib/auth";
import { useTheme } from "@/lib/theme";
import { useLang } from "@/lib/lang";
import { LanguageSwitcher } from "@/components/LanguageSwitcher";
import { GlobalSearch } from "@/components/GlobalSearch";
import { getTrialDaysLeft, getTrialUrgency } from "@/lib/utils";
import { customFetch } from "@workspace/api-client-react";
import { useQuery } from "@tanstack/react-query";
import {
  LayoutDashboard, Users, Calendar, TrendingUp,
  Settings, LogOut, Menu, X, Sun, Moon,
  AlertTriangle, Crown, ChevronRight, Shield, BarChart2, Pill,
  Stethoscope, Receipt, Megaphone, Building2, History, FolderOpen, ChevronDown, CalendarClock
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

interface Props {
  children: ReactNode;
}

type NavLeaf = { href: string; labelKey: string; icon: React.ComponentType<{ className?: string }> };
type NavItem = NavLeaf | { group: string; labelKey: string; icon: React.ComponentType<{ className?: string }>; children: NavLeaf[] };

type ImpersonatorReturnSession = { user: AuthUser; clinic: AuthClinic | null; token: string; sessionId?: string };

export function DashboardLayout({ children }: Props) {
  const { user, clinic, logout, login, token } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const { t, dir } = useLang();
  const [location] = useLocation();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [openGroups, setOpenGroups] = useState<Record<string, boolean>>({});
  const [returnSession, setReturnSession] = useState<ImpersonatorReturnSession | null>(null);

  useEffect(() => {
    if (user?.role === "superadmin") {
      setReturnSession(null);
      return;
    }
    try {
      const stored = localStorage.getItem("clinicsquad_impersonator_return");
      setReturnSession(stored ? JSON.parse(stored) as ImpersonatorReturnSession : null);
    } catch {
      localStorage.removeItem("clinicsquad_impersonator_return");
      setReturnSession(null);
    }
  }, [user?.role]);

  const exitImpersonation = () => {
    if (!returnSession) return;
    // Record the end of the support session with the superadmin's own token,
    // before the impersonated session is replaced.
    const supportClinicId = returnSession.clinic?.id ?? clinic?.id;
    if (supportClinicId) {
      void fetch(`/api/admin/clinics/${supportClinicId}/impersonate/end`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${returnSession.token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ sessionId: returnSession.sessionId }),
      }).catch(() => undefined);
    }
    login(returnSession.user, returnSession.clinic, returnSession.token);
    localStorage.removeItem("clinicsquad_impersonator_return");
    window.location.assign("/platform-clinics");
  };

  // A support session starts read-only. The superadmin can escalate it from
  // inside the session by giving a reason, which is audited before any write
  // is allowed; the escalated token is what carries that reason.
  const supportSessionReadOnly = (() => {
    if (!returnSession || !token) return false;
    try {
      const b64 = token.split(".")[0].replace(/-/g, "+").replace(/_/g, "/");
      const claims = JSON.parse(atob(b64)) as { imp?: { ro?: boolean } };
      return claims?.imp?.ro === true;
    } catch {
      return false;
    }
  })();
  const [escalating, setEscalating] = useState(false);
  const [writeAccessDialogOpen, setWriteAccessDialogOpen] = useState(false);
  const [writeAccessReason, setWriteAccessReason] = useState("");
  const [writeAccessError, setWriteAccessError] = useState<string | null>(null);
  const trimmedWriteAccessReason = writeAccessReason.trim();
  const writeAccessReasonTooShort = trimmedWriteAccessReason.length < 5;

  const openWriteAccessDialog = () => {
    setWriteAccessReason("");
    setWriteAccessError(null);
    setWriteAccessDialogOpen(true);
  };

  const closeWriteAccessDialog = () => {
    if (escalating) return;
    setWriteAccessDialogOpen(false);
    setWriteAccessReason("");
    setWriteAccessError(null);
  };

  const escalateSupportSession = async () => {
    if (!user || !token || escalating || writeAccessReasonTooShort) return;
    setEscalating(true);
    setWriteAccessError(null);
    try {
      const res = await fetch("/api/support/escalate", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ reason: trimmedWriteAccessReason }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.token) {
        throw new Error(data?.error ?? t("impersonation.writeAccessError"));
      }
      login(user, clinic, data.token);
      setWriteAccessDialogOpen(false);
      setWriteAccessReason("");
      window.location.reload();
    } catch (error: any) {
      setWriteAccessError(error?.message ?? t("impersonation.writeAccessError"));
    } finally {
      setEscalating(false);
    }
  };

  const isSuperAdmin = user?.role === "superadmin";
  // `admin` is retained as a legacy alias for clinic owners created before RBAC.
  const isDoctor = user?.role === "admin" || user?.role === "doctor";
  const canFinance = isSuperAdmin || user?.role === "admin" || (!!user && clinic?.ownerId === user.id);
  const isAssistant = user?.role === "assistant" || user?.role === "secretary" || user?.role === "nurse";

  // Super admin gets a platform-only nav. Clinic users get a focused menu for their role.
  const navItems: NavItem[] = isSuperAdmin
    ? [
        { href: "/admin", labelKey: "sidebar.admin", icon: Shield },
        { href: "/platform-clinics", labelKey: "sidebar.platformClinics", icon: Building2 },
        { href: "/platform-payments", labelKey: "sidebar.platformPayments", icon: Receipt },
        { href: "/platform-settings", labelKey: "sidebar.platformSettings", icon: Settings },
        { href: "/platform-finances", labelKey: "sidebar.platformFinances", icon: TrendingUp },
        { href: "/platform-growth", labelKey: "sidebar.platformGrowth", icon: Megaphone },
        { href: "/platform-logs", labelKey: "sidebar.platformLogs", icon: History },
      ]
    : user?.role === "manager"
      ? [
          { href: "/dashboard", labelKey: "sidebar.dashboard", icon: LayoutDashboard },
          { href: "/patients", labelKey: "sidebar.patients", icon: Users },
          { href: "/appointments", labelKey: "sidebar.appointments", icon: Calendar },
          { href: "/checkout", labelKey: "sidebar.checkout", icon: Receipt },
          { href: "/insights", labelKey: "sidebar.insights", icon: BarChart2 },
          { href: "/finances", labelKey: "sidebar.finances", icon: TrendingUp },
          { href: "/subscription", labelKey: "sidebar.subscription", icon: Crown },
          { href: "/team", labelKey: "sidebar.team", icon: Users },
          { href: "/settings", labelKey: "sidebar.settings", icon: Settings },
        ]
    : isDoctor
      ? [
          { href: "/dashboard", labelKey: "sidebar.dashboard", icon: LayoutDashboard },
          { href: "/patients", labelKey: "sidebar.patients", icon: Users },
          { href: "/waiting-list", labelKey: "sidebar.waitingList", icon: Stethoscope },
          { href: "/appointments", labelKey: "sidebar.appointments", icon: Calendar },
          {
            group: "records",
            labelKey: "sidebar.records",
            icon: FolderOpen,
            children: [{ href: "/prescriptions", labelKey: "sidebar.prescriptions", icon: Pill }],
          },
          ...(canFinance ? [
            { href: "/checkout", labelKey: "sidebar.checkout", icon: Receipt },
            { href: "/insights", labelKey: "sidebar.insights", icon: BarChart2 },
            { href: "/finances", labelKey: "sidebar.finances", icon: TrendingUp },
          ] : []),
          { href: "/subscription", labelKey: "sidebar.subscription", icon: Crown },
          ...(user?.role === "admin" || (!!user && clinic?.ownerId === user.id) ? [{ href: "/team", labelKey: "sidebar.team", icon: Users }] : []),
          { href: "/settings", labelKey: "sidebar.settings", icon: Settings },
        ]
      : [
          { href: "/dashboard", labelKey: "sidebar.dashboard", icon: LayoutDashboard },
          { href: "/patients", labelKey: "sidebar.patients", icon: Users },
          { href: "/waiting-list", labelKey: "sidebar.waitingList", icon: Stethoscope },
          // Checkout is desk work: secretary only, never nurse/assistant.
          ...(user?.role === "secretary" ? [
            { href: "/checkout", labelKey: "sidebar.checkout", icon: Receipt },
          ] : []),
          { href: "/appointments", labelKey: "sidebar.appointments", icon: Calendar },
          { href: "/settings", labelKey: "sidebar.settings", icon: Settings },
        ];

  const trialDaysLeft = clinic?.subscriptionStatus === "trial" && clinic.trialEndDate
    ? getTrialDaysLeft(clinic.trialEndDate)
    : null;
  const urgency = trialDaysLeft !== null ? getTrialUrgency(trialDaysLeft) : null;
  const broadcastsQ = useQuery<Array<{ id: string; title: string; message: string; active: boolean }>>({
    queryKey: ["/api/platform/messages"],
    queryFn: () => customFetch("/api/platform/messages"),
    enabled: !isSuperAdmin && !!user,
    staleTime: 60_000,
  });
  const latestBroadcast = broadcastsQ.data?.[0];
  const canOperateRecovery =
    user?.role === "admin" ||
    user?.role === "manager" ||
    user?.role === "secretary" ||
    (!!user && clinic?.ownerId === user.id);
  const hasRecoveryEntitlement =
    clinic?.subscriptionStatus === "premium" ||
    (clinic?.subscriptionStatus === "trial" &&
      (!clinic.trialEndDate || new Date(clinic.trialEndDate) > new Date()));
  const recoverySettingsQ = useQuery<{ enabled: boolean; entitled?: boolean }>({
    queryKey: ["appointment-recovery-settings", clinic?.id],
    queryFn: () => customFetch(`/api/clinics/${clinic?.id}/appointment-recovery/settings`),
    enabled: !!clinic?.id && canOperateRecovery && hasRecoveryEntitlement && !isSuperAdmin,
    staleTime: 60_000,
  });
  const recoveryNav = hasRecoveryEntitlement && recoverySettingsQ.data?.enabled && recoverySettingsQ.data?.entitled !== false
    ? [{ href: "/cancellation-waitlist", labelKey: "sidebar.cancellationWaitlist", icon: CalendarClock }]
    : [];
  const visibleNavItems: NavItem[] = recoveryNav.length
    ? [...navItems.slice(0, -1), ...recoveryNav, navItems[navItems.length - 1]]
    : navItems;

  return (
    <div className="flex h-screen bg-background overflow-hidden">
      {/* Mobile overlay */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/50 lg:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* Sidebar */}
      <aside className={cn(
        "fixed inset-y-0 start-0 z-50 w-64 flex flex-col bg-sidebar border-e border-sidebar-border transition-transform duration-300 lg:static lg:translate-x-0",
        sidebarOpen ? "translate-x-0" : dir === "rtl" ? "translate-x-full" : "-translate-x-full"
      )}>
        {/* Logo */}
        <div className="flex items-center gap-3 px-6 py-5 border-b border-sidebar-border">
          <div className="w-8 h-8 rounded-lg bg-primary flex items-center justify-center">
            <Shield className="w-4 h-4 text-primary-foreground" />
          </div>
          <span className="font-serif font-bold text-sidebar-foreground text-lg">ClinicSquad</span>
          <Button
            variant="ghost"
            size="icon"
            className="ms-auto text-sidebar-foreground lg:hidden hover:bg-sidebar-accent"
            onClick={() => setSidebarOpen(false)}
          >
            <X className="w-4 h-4" />
          </Button>
        </div>

        {/* Clinic info — hidden for super admin (no clinic context) */}
        {!isSuperAdmin && (
        <div className="px-4 py-4 border-b border-sidebar-border">
          <p className="text-xs text-sidebar-foreground/50 uppercase tracking-wider mb-1">{t("sidebar.clinic")}</p>
          <p className="text-sm font-semibold text-sidebar-foreground truncate">{clinic?.name}</p>
          <div className="mt-2 flex items-center gap-2">
            {clinic?.subscriptionStatus === "trial" && (
              <Badge className={cn(
                "text-xs",
                urgency === "danger" ? "bg-destructive text-destructive-foreground" :
                urgency === "warning" ? "bg-accent text-accent-foreground" :
                "bg-primary text-primary-foreground"
              )}>
                {trialDaysLeft}{t("common.trialLeft")}
              </Badge>
            )}
            {clinic?.subscriptionStatus === "basic" && (
              <Badge className="bg-secondary text-secondary-foreground text-xs">{t("plan.basic")}</Badge>
            )}
            {clinic?.subscriptionStatus === "premium" && (
              <Badge className="bg-accent text-accent-foreground text-xs">
                <Crown className="w-3 h-3 me-1" />{t("plan.premium")}
              </Badge>
            )}
            {clinic?.subscriptionStatus === "expired" && (
              <Badge className="bg-destructive text-destructive-foreground text-xs">{t("common.subExpired")}</Badge>
            )}
          </div>
        </div>
        )}

        {/* Nav */}
        <nav className="flex-1 px-3 py-4 space-y-1 overflow-y-auto">
          {visibleNavItems.map((item) => {
            if ("group" in item) {
              const GIcon = item.icon;
              const childActive = item.children.some((c) => location.startsWith(c.href));
              const isOpen = openGroups[item.group] ?? childActive;
              return (
                <div key={item.group}>
                  <button
                    type="button"
                    onClick={() => setOpenGroups((g) => ({ ...g, [item.group]: !isOpen }))}
                    aria-expanded={isOpen}
                    data-testid={`nav-group-${item.group}`}
                    className={cn(
                      "w-full flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-all duration-150",
                      childActive && !isOpen
                        ? "bg-sidebar-primary text-sidebar-primary-foreground"
                        : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-foreground"
                    )}
                  >
                    <GIcon className="w-4 h-4 shrink-0" />
                    <span className="flex-1 text-start">{t(item.labelKey)}</span>
                    <ChevronDown className={cn("w-3.5 h-3.5 transition-transform", isOpen && "rotate-180")} />
                  </button>
                  {isOpen && (
                    <div className="mt-1 ms-4 ps-2 border-s border-sidebar-border space-y-1">
                      {item.children.map(({ href, labelKey, icon: CIcon }) => (
                        <Link
                          key={href}
                          href={href}
                          data-testid={`nav-${labelKey.split(".")[1]}`}
                          className={cn(
                            "flex items-center gap-3 px-3 py-2 rounded-lg text-sm font-medium transition-all duration-150",
                            location.startsWith(href)
                              ? "bg-sidebar-primary text-sidebar-primary-foreground"
                              : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-foreground"
                          )}
                        >
                          <CIcon className="w-4 h-4 shrink-0" />
                          <span className="flex-1">{t(labelKey)}</span>
                        </Link>
                      ))}
                    </div>
                  )}
                </div>
              );
            }
            const { href, labelKey, icon: Icon } = item;
            const isPremiumOnly = href === "/insights";
            const hasPremiumEntitlements = clinic?.subscriptionStatus === "premium" || clinic?.subscriptionStatus === "trial";
            const isLocked = isPremiumOnly && !hasPremiumEntitlements;
            const isActive = location.startsWith(href);
            return (
              <Link
                key={href}
                href={href}
                data-testid={`nav-${labelKey.split(".")[1]}`}
                className={cn(
                  "flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium transition-all duration-150",
                  isActive
                    ? "bg-sidebar-primary text-sidebar-primary-foreground"
                    : "text-sidebar-foreground/70 hover:bg-sidebar-accent hover:text-sidebar-foreground"
                )}
              >
                <Icon className="w-4 h-4 shrink-0" />
                <span className="flex-1">{t(labelKey)}</span>
                {isLocked && <Crown className="w-3 h-3 text-accent" />}
              </Link>
            );
          })}


        </nav>

        {/* Trial warning banner */}
        {clinic?.subscriptionStatus === "trial" && urgency !== "safe" && (
          <div className={cn(
            "mx-3 mb-2 p-3 rounded-lg text-xs",
            urgency === "danger" ? "bg-destructive/20 text-destructive border border-destructive/30" :
            "bg-accent/20 text-accent-foreground border border-accent/30"
          )}>
            <div className="flex items-center gap-2 font-semibold mb-1">
              <AlertTriangle className="w-3 h-3" />
              {t("common.trialExpires")} {trialDaysLeft} {trialDaysLeft === 1 ? t("common.day") : t("common.days")}
            </div>
            <Link href="/subscription" className="flex items-center gap-1 hover:underline font-medium">
              {t("common.upgradeNow")} <ChevronRight className="w-3 h-3" />
            </Link>
          </div>
        )}

        {/* User */}
        <div className="px-3 py-4 border-t border-sidebar-border">
          <div className="flex items-center gap-3 px-3 py-2 rounded-lg">
            <div className="w-8 h-8 rounded-full bg-primary flex items-center justify-center text-primary-foreground text-xs font-bold">
              {user?.name?.charAt(0).toUpperCase()}
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-xs font-semibold text-sidebar-foreground truncate">{user?.name}</p>
              <p className="text-xs text-sidebar-foreground/50 capitalize">{user?.role && t("team.role." + user.role) !== "team.role." + user.role ? t("team.role." + user.role) : user?.role}</p>
            </div>
          </div>
          <div className="flex gap-2 mt-2 px-1">
            <Button
              variant="ghost"
              size="icon"
              className="text-sidebar-foreground/60 hover:bg-sidebar-accent hover:text-sidebar-foreground"
              onClick={toggleTheme}
              data-testid="toggle-theme"
            >
              {theme === "dark" ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="flex-1 text-sidebar-foreground/60 hover:bg-sidebar-accent hover:text-sidebar-foreground text-xs"
              onClick={logout}
              data-testid="button-logout"
            >
              <LogOut className="w-3 h-3 me-2" />
              {t("sidebar.signOut")}
            </Button>
          </div>
        </div>
      </aside>

      {/* Main */}
      <div className="flex-1 flex flex-col overflow-hidden">
        {returnSession && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-primary/20 bg-primary/10 px-4 py-2 text-sm text-foreground">
            <span>{t("impersonation.viewingAs")} <strong>{user?.name}</strong></span>
            <div className="flex items-center gap-2">
              {supportSessionReadOnly ? (
                <Button size="sm" variant="secondary" onClick={openWriteAccessDialog} disabled={escalating} data-testid="button-escalate-support-session">
                  {t("impersonation.enableWriteAccess")}
                </Button>
              ) : (
                <span className="text-xs font-medium text-destructive">{t("impersonation.writeAccessEnabled")}</span>
              )}
              <Button size="sm" variant="outline" onClick={exitImpersonation}>{t("impersonation.returnToAdmin")}</Button>
            </div>
          </div>
        )}
        <Dialog
          open={writeAccessDialogOpen}
          onOpenChange={(open) => {
            if (open) {
              setWriteAccessDialogOpen(true);
            } else {
              closeWriteAccessDialog();
            }
          }}
        >
          <DialogContent className="max-w-md" data-testid="dialog-enable-write-access">
            <DialogHeader>
              <DialogTitle>{t("impersonation.enableWriteAccessTitle")}</DialogTitle>
              <DialogDescription>{t("impersonation.enableWriteAccessDesc")}</DialogDescription>
            </DialogHeader>
            <div className="space-y-2">
              <Label htmlFor="write-access-reason">{t("impersonation.writeAccessReason")}</Label>
              <Textarea
                id="write-access-reason"
                value={writeAccessReason}
                onChange={(event) => {
                  setWriteAccessReason(event.target.value);
                  if (writeAccessError) setWriteAccessError(null);
                }}
                placeholder={t("impersonation.writeAccessReasonPlaceholder")}
                disabled={escalating}
                autoFocus
                data-testid="textarea-write-access-reason"
              />
              <p className="text-xs text-muted-foreground">{t("impersonation.writeAccessReasonHint")}</p>
              {writeAccessError && (
                <p className="text-sm text-destructive" role="alert" data-testid="write-access-error">
                  {writeAccessError}
                </p>
              )}
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={closeWriteAccessDialog}
                disabled={escalating}
                data-testid="button-cancel-write-access"
              >
                {t("common.cancel")}
              </Button>
              <Button
                type="button"
                onClick={escalateSupportSession}
                disabled={escalating || writeAccessReasonTooShort}
                data-testid="button-confirm-write-access"
              >
                {escalating ? t("impersonation.enablingWriteAccess") : t("impersonation.enableWriteAccess")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        {/* Top bar */}
        <header className="h-14 flex items-center gap-2 sm:gap-3 px-3 sm:px-4 border-b border-border bg-card">
          <Button
            variant="ghost"
            size="icon"
            className="lg:hidden"
            onClick={() => setSidebarOpen(true)}
          >
            <Menu className="w-5 h-5" />
          </Button>

          {/* Global patient search — clinic users only */}
          {!isSuperAdmin && <GlobalSearch />}

          <div className="hidden sm:block flex-1" />

          {/* Language switcher always visible in top bar */}
          <LanguageSwitcher />

          {/* Theme toggle */}
          <Button
            variant="ghost"
            size="icon"
            onClick={toggleTheme}
            className="hidden lg:flex"
            data-testid="toggle-theme-topbar"
          >
            {theme === "dark" ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
          </Button>

          {!isSuperAdmin && clinic?.subscriptionStatus === "trial" && (
            <Link href="/subscription">
              <Button size="sm" variant="outline" className="text-xs border-primary/30 text-primary hover:bg-primary/10">
                <Crown className="w-3.5 h-3.5 sm:w-3 sm:h-3 sm:me-1.5" />
                <span className="hidden sm:inline">{t("common.upgradePlan")}</span>
                <span className="sr-only sm:hidden">{t("common.upgradePlan")}</span>
              </Button>
            </Link>
          )}
          {!isSuperAdmin && clinic?.subscriptionStatus === "expired" && (
            <Link href="/subscription/expired">
              <Button size="sm" variant="destructive" className="text-xs">
                <AlertTriangle className="w-3 h-3 sm:me-1.5" />
                <span className="hidden sm:inline">{t("common.subExpired")}</span>
                <span className="sr-only sm:hidden">{t("common.subExpired")}</span>
              </Button>
            </Link>
          )}
        </header>

        {/* Content */}
        <main className="flex-1 overflow-y-auto">
          {!isSuperAdmin && latestBroadcast && (
            <div className="mx-4 mt-4 rounded-xl border border-primary/20 bg-primary/5 px-4 py-3 flex items-start gap-3">
              <Megaphone className="w-4 h-4 text-primary mt-0.5 shrink-0" />
              <div className="min-w-0"><p className="text-sm font-semibold">{latestBroadcast.title}</p><p className="text-sm text-muted-foreground mt-0.5">{latestBroadcast.message}</p></div>
            </div>
          )}
          {children}
        </main>
      </div>
    </div>
  );
}
