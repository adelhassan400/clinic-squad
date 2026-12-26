import { useState } from "react";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useTheme } from "@/lib/theme";
import { useLang } from "@/lib/lang";
import { useQuery } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { LanguageSwitcher } from "@/components/LanguageSwitcher";
import { formatPlanPrice } from "@/lib/plan-price";
import { WhatsAppSupportButton } from "@/components/WhatsAppSupportButton";
import {
  Shield, Users, Calendar, TrendingUp, CheckCircle,
  ArrowRight, Sun, Moon, Lock, Globe, PhoneCall,
  UserPlus, Settings as SettingsIcon, ClipboardList, BarChart3,
  MessageCircle, CalendarClock, ListChecks, XCircle, UsersRound
} from "lucide-react";

const screens = [
  { id: "dashboard", en: "Dashboard", ar: "لوحة التحكم" },
  { id: "queue", en: "Daily queue", ar: "قائمة اليوم" },
  { id: "patient", en: "Patient file", ar: "ملف المريض" },
] as const;

const faqs = [
  {
    q: { en: "How does the 15-day trial work?", ar: "إزاي بتشتغل تجربة الـ15 يومًا؟" },
    a: { en: "Register without a bank card. Our team reviews the request and activates the account; the 15 days start at activation. The active trial opens Premium features for testing, but real WhatsApp sending still needs the clinic number and approved templates to be set up.", ar: "سجّل من غير بطاقة بنكية. فريقنا يراجع الطلب ويفعّل الحساب، وعدّ الـ15 يومًا يبدأ من التفعيل. التجربة النشطة تفتح مزايا Premium للاختبار، لكن إرسال WhatsApp الحقيقي يحتاج إعداد رقم العيادة واعتماد القوالب أولًا." },
  },
  {
    q: { en: "How much are Basic and Premium?", ar: "سعر Basic وPremium كام؟" },
    a: { en: "Basic is EGP 400/month and does not include Appointment Recovery. Premium is EGP 1,499/month and includes recovery with up to 1,500 Utility WhatsApp messages monthly.", ar: "Basic بـ400 جنيه شهريًا ولا تشمل استرداد المواعيد. Premium بـ1,499 جنيهًا شهريًا وتشمل الاسترداد حتى 1,500 رسالة Utility عبر WhatsApp شهريًا." },
  },
  {
    q: { en: "Do you use our current clinic number?", ar: "هل تستخدمون رقم العيادة الحالي؟" },
    a: { en: "In the current activation route, we set up a dedicated number for ClinicSquad appointment confirmations so the reception number stays untouched.", ar: "في مسار التفعيل الحالي نجهّز رقمًا مخصصًا لتأكيدات Clinic Squad حتى يبقى رقم الاستقبال الحالي كما هو." },
  },
  {
    q: { en: "What if the patient does not reply?", ar: "ماذا لو لم يرد المريض؟" },
    a: { en: "No reply does not cancel the appointment automatically. It appears to reception as a case that needs follow-up.", ar: "عدم الرد لا يلغي الموعد تلقائيًا؛ يظهر للاستقبال كحالة تحتاج متابعة." },
  },
  {
    q: { en: "Can a patient stop WhatsApp messages?", ar: "هل يستطيع المريض إيقاف رسائل WhatsApp؟" },
    a: { en: "Yes. An opt-out request stops later appointment messages, and messages are only sent to patients recorded as agreeing to them.", ar: "نعم. طلب الإيقاف يوقف رسائل المواعيد اللاحقة، ولا تُرسل الرسائل إلا للمرضى المسجل موافقتهم عليها." },
  },
  {
    q: { en: "What happens after 1,500 messages?", ar: "ماذا يحدث بعد 1,500 رسالة؟" },
    a: { en: "Sending stops safely at the monthly limit. The published extra-message price is EGP 0.75; it will only be charged when overage billing is activated, so the current system does not silently send beyond the cap.", ar: "يتوقف الإرسال بأمان عند الحد الشهري. سعر الرسالة الإضافية المعلن 0.75 جنيه، ولن يُحصّل إلا عند تفعيل فوترة التجاوز؛ لذلك النظام الحالي لا يرسل بعد الحد من دون علم العيادة." },
  },
  {
    q: { en: "Is patient data protected?", ar: "هل بيانات المرضى محمية؟" },
    a: { en: "Passwords are stored hashed, access is role-based, clinic data is isolated, and nightly backups are encrypted. Appointment messages do not include diagnosis or sensitive treatment details. No system is perfectly secure; see the Privacy Policy for details.", ar: "كلمات المرور مخزنة بصورة مشفرة، والصلاحيات حسب الدور، وبيانات كل عيادة معزولة، والنسخ الاحتياطية الليلية مشفرة. رسائل المواعيد لا تشمل تشخيصًا أو تفاصيل علاج حساسة. لا يوجد نظام آمن تمامًا؛ راجع سياسة الخصوصية للتفاصيل." },
  },
  {
    q: { en: "Can we close the account and delete our data?", ar: "هل نقدر نقفل الحساب ونمسح بياناتنا؟" },
    a: { en: "Yes. You can ask us to close the account and delete clinic data. Encrypted backups are kept for about 30 days, so deleted data may remain in a backup for up to that period.", ar: "نعم. تقدر تطلب قفل الحساب وحذف بيانات العيادة. النسخ الاحتياطية المشفرة تُحفظ نحو 30 يومًا، فقد تبقى البيانات المحذوفة داخل نسخة احتياطية حتى نهاية تلك المدة." },
  },
] as const;

const planFeatures = {
  basic: {
    en: ["Patient records & ePrescription", "Daily queue, check-in & checkout", "Appointment scheduling", "Basic financial tracking", "2 team members besides the owner", "Standard support"],
    ar: ["سجلات المرضى والوصفات الإلكترونية", "قائمة اليوم وتسجيل الحضور والانتهاء", "جدولة المواعيد", "متابعة مالية أساسية", "عضوا فريق غير صاحب الحساب", "دعم قياسي"],
  },
  premium: {
    en: ["Everything in Basic", "Appointment Recovery on WhatsApp", "Up to 1,500 Utility messages/month", "Cancellation waitlist and recovery results", "Insights & analytics", "Up to 10 team members besides the owner", "Priority support"],
    ar: ["كل مزايا Basic", "استرداد المواعيد عبر WhatsApp", "حتى 1,500 رسالة Utility شهريًا", "قائمة انتظار الإلغاءات ونتائج الاسترداد", "الرؤى والتحليلات", "حتى 10 أعضاء فريق غير صاحب الحساب", "دعم ذو أولوية"],
  },
};

const recoverySteps = [
  {
    icon: MessageCircle,
    title: { en: "The patient confirms on WhatsApp", ar: "المريض يؤكد على WhatsApp" },
    desc: { en: "The patient can confirm, ask to reschedule, or cancel from the appointment message.", ar: "المريض يقدر يؤكد أو يطلب تغيير الموعد أو يلغيه من رسالة التأكيد." },
  },
  {
    icon: CalendarClock,
    title: { en: "A cancellation appears early", ar: "الإلغاء يظهر بدري" },
    desc: { en: "Reception sees the opened slot before the appointment time instead of discovering an empty chair.", ar: "الاستقبال يشوف المكان الفاضي قبل وقت الموعد بدل اكتشاف كرسي فاضي وقت الجلسة." },
  },
  {
    icon: ListChecks,
    title: { en: "The slot is offered to a waiting patient", ar: "المكان يُعرض على مريض منتظر" },
    desc: { en: "ClinicSquad offers it to a suitable patient from the cancellation waitlist; staff handle exceptions only.", ar: "Clinic Squad يعرض المكان على مريض مناسب من قائمة انتظار الإلغاءات، والفريق يتدخل في الاستثناءات فقط." },
  },
] as const;

interface PublicPricing {
  basicMonthlyPrice: string;
  premiumMonthlyPrice: string;
  updatedAt: string | null;
}

export default function LandingPage() {
  const { theme, toggleTheme } = useTheme();
  const { t, lang } = useLang();
  const [screen, setScreen] = useState<(typeof screens)[number]["id"]>("dashboard");
  const pricingQ = useQuery<PublicPricing>({
    queryKey: ["/api/platform/public-pricing"],
    queryFn: () => customFetch<PublicPricing>("/api/platform/public-pricing"),
    staleTime: 60_000,
  });

  const priceState: "loading" | "error" | "ok" = pricingQ.isError ? "error" : pricingQ.data ? "ok" : "loading";
  const pilotText = lang === "ar"
    ? "أهلًا، عندي عيادة أسنان/جلدية وتجميل وعايز أعرف هل Clinic Squad مناسب لطلب Pilot لاسترداد المواعيد."
    : "Hello, I run a dental or dermatology/aesthetic clinic and would like to ask about a ClinicSquad Appointment Recovery pilot.";
  const pilotHref = `https://wa.me/201009360198?text=${encodeURIComponent(pilotText)}`;

  const features = [
    { icon: Users, titleKey: "feat.patients.title", descKey: "feat.patients.desc" },
    { icon: Calendar, titleKey: "feat.scheduling.title", descKey: "feat.scheduling.desc" },
    { icon: TrendingUp, titleKey: "feat.finance.title", descKey: "feat.finance.desc" },
    { icon: UsersRound, titleKey: "feat.realtime.title", descKey: "feat.realtime.desc" },
    { icon: Lock, titleKey: "feat.secure.title", descKey: "feat.secure.desc" },
    { icon: Globe, titleKey: "feat.bilingual.title", descKey: "feat.bilingual.desc" },
  ];

  const plans = [
    {
      nameKey: "pricing.basic.name",
      price: formatPlanPrice(pricingQ.data?.basicMonthlyPrice, priceState, lang),
      period: lang === "ar" ? "/شهر" : "/month",
      descKey: "pricing.basic.desc",
      features: planFeatures.basic[lang],
      highlighted: false,
    },
    {
      nameKey: "pricing.premium.name",
      price: formatPlanPrice(pricingQ.data?.premiumMonthlyPrice, priceState, lang),
      period: lang === "ar" ? "/شهر" : "/month",
      descKey: "pricing.premium.desc",
      features: planFeatures.premium[lang],
      highlighted: true,
    },
  ];

  const comparisonRows = [
    [lang === "ar" ? "إدارة المرضى والمواعيد" : "Patient and appointment management", lang === "ar" ? "نعم" : "Yes", lang === "ar" ? "نعم" : "Yes"],
    [lang === "ar" ? "استرداد المواعيد عبر WhatsApp" : "Appointment Recovery on WhatsApp", lang === "ar" ? "لا" : "No", lang === "ar" ? "نعم" : "Yes"],
    [lang === "ar" ? "رسائل Utility مشمولة" : "Included Utility messages", "—", lang === "ar" ? "1,500 شهريًا" : "1,500/month"],
    [lang === "ar" ? "بعد حد الرسائل" : "After the message cap", "—", lang === "ar" ? "الإرسال يقف؛ التجاوز المعلن 0.75 جنيه عند تفعيل تحصيله" : "Sending stops; published overage is EGP 0.75 when billing is activated"],
    [lang === "ar" ? "التحليلات" : "Insights", lang === "ar" ? "لا" : "No", lang === "ar" ? "نعم" : "Yes"],
    [lang === "ar" ? "أعضاء الفريق غير صاحب الحساب" : "Team members besides the owner", "2", "10"],
  ] as const;

  return (
    <div className="min-h-screen bg-background text-foreground">
      {/* Nav */}
      <nav className="sticky top-0 z-50 border-b border-border bg-background/90 backdrop-blur-md">
        <div className="max-w-6xl mx-auto px-3 sm:px-6 h-16 flex items-center gap-2 sm:gap-6">
          <div className="flex items-center gap-2 shrink-0">
            <div className="w-8 h-8 rounded-lg bg-primary flex items-center justify-center">
              <Shield className="w-4 h-4 text-primary-foreground" />
            </div>
            <span className="font-serif font-bold text-lg">ClinicSquad</span>
          </div>
          <div className="hidden md:flex items-center gap-6 ms-6 text-sm text-muted-foreground">
            <a href="#recovery" className="hover:text-foreground transition-colors">{lang === "ar" ? "استرداد المواعيد" : "Appointment Recovery"}</a>
            <a href="#features" className="hover:text-foreground transition-colors">{t("nav.features")}</a>
            <a href="#how-it-works" className="hover:text-foreground transition-colors">{t("nav.howItWorks")}</a>
            <a href="#pricing" className="hover:text-foreground transition-colors">{t("nav.pricing")}</a>
          </div>
          <div className="ms-auto flex items-center gap-1 sm:gap-2 min-w-0">
            <LanguageSwitcher />
            <Button variant="ghost" size="icon" onClick={toggleTheme} data-testid="toggle-theme-nav" className="hidden sm:inline-flex">
              {theme === "dark" ? <Sun className="w-4 h-4" /> : <Moon className="w-4 h-4" />}
            </Button>
            <Link href="/login">
              <Button variant="ghost" size="sm" className="px-2 sm:px-3" data-testid="link-login">{t("nav.signIn")}</Button>
            </Link>
            <Link href="/register">
              <Button size="sm" data-testid="link-register" className="flex px-2.5 sm:px-3">
                {t("nav.startTrial")}
                <ArrowRight className="w-3 h-3 ms-1.5" />
              </Button>
            </Link>
          </div>
        </div>
      </nav>

      {/* Hero */}
      <section className="max-w-6xl mx-auto px-6 pt-24 pb-20 text-center">
        <Badge className="mb-6 bg-primary/10 text-primary border-primary/20 text-sm px-4 py-1.5">
          {t("hero.badge")}
        </Badge>
        <h1 className="text-5xl md:text-7xl font-serif font-bold mb-6 leading-tight">
          {t("hero.title1")}
          <span className="text-primary"> {t("hero.title2")}</span>
        </h1>
        <p className="text-xl text-muted-foreground max-w-2xl mx-auto mb-10 leading-relaxed">
          {t("hero.subtitle")}
        </p>
        <div className="flex flex-col sm:flex-row gap-4 justify-center">
          <Link href="/register">
            <Button size="lg" className="text-base px-8" data-testid="hero-cta-primary">
              {t("hero.cta1")}
              <ArrowRight className="w-4 h-4 ms-2" />
            </Button>
          </Link>
          <a href={pilotHref} target="_blank" rel="noopener noreferrer">
            <Button size="lg" variant="outline" className="text-base px-8" data-testid="hero-cta-secondary">
              <PhoneCall className="w-4 h-4 me-2" />
              {t("hero.cta2")}
            </Button>
          </a>
        </div>

        <p className="mt-5 text-sm text-muted-foreground">
          {lang === "ar"
            ? "من غير بطاقة بنكية. عدّ التجربة يبدأ بعد تفعيل الحساب، والتجربة تفتح Premium للاختبار."
            : "No bank card required. The trial starts after account activation and opens Premium for testing."}
        </p>

        {/* Reassurance points */}
        <div className="mt-14 grid grid-cols-3 gap-4 sm:gap-8 max-w-2xl mx-auto">
          {[
            { value: "15 " + (lang === "ar" ? "يومًا" : "days"), key: "hero.stat.trial" },
            { value: lang === "ar" ? "بدون بطاقة" : "No card", key: "hero.stat.patients" },
            { value: lang === "ar" ? "عربي / EN" : "Arabic / EN", key: "hero.stat.langs" },
          ].map(({ value, key }) => (
            <div key={key} className="text-center">
              <div className="text-2xl sm:text-3xl font-bold text-primary mb-1">{value}</div>
              <div className="text-xs sm:text-sm text-muted-foreground">{t(key)}</div>
            </div>
          ))}
        </div>
      </section>

      {/* Appointment Recovery */}
      <section id="recovery" className="border-t border-border bg-primary/5 py-20">
        <div className="max-w-6xl mx-auto px-6">
          <div className="max-w-3xl mx-auto text-center mb-12">
            <Badge className="mb-4 bg-primary/10 text-primary border-primary/20">
              {lang === "ar" ? "ضمن Premium" : "Included in Premium"}
            </Badge>
            <h2 className="text-3xl md:text-4xl font-serif font-bold mb-4">
              {lang === "ar" ? "إلغاء واحد ممكن يتحول لموعد ممتلئ" : "One cancellation can become a filled appointment"}
            </h2>
            <p className="text-muted-foreground leading-relaxed">
              {lang === "ar"
                ? "مصمم أولًا لعيادات الأسنان والجلدية والتجميل ذات المواعيد محددة المدة، حيث للإلغاء المتأخر والفراغ تكلفة واضحة."
                : "Built first for dental and dermatology/aesthetic clinics with fixed-length appointments, where late cancellations and empty slots have a clear cost."}
            </p>
          </div>

          <div className="grid lg:grid-cols-[1.15fr_0.85fr] gap-8 items-stretch">
            <div className="grid sm:grid-cols-3 lg:grid-cols-1 gap-4">
              {recoverySteps.map(({ icon: Icon, title, desc }, idx) => (
                <div key={title.en} className="rounded-xl border border-border bg-card p-5 flex gap-4">
                  <div className="w-11 h-11 shrink-0 rounded-lg bg-primary/10 flex items-center justify-center">
                    <Icon className="w-5 h-5 text-primary" />
                  </div>
                  <div>
                    <p className="text-xs font-semibold text-primary mb-1">{lang === "ar" ? `الخطوة ${idx + 1}` : `Step ${idx + 1}`}</p>
                    <h3 className="font-semibold mb-1">{title[lang]}</h3>
                    <p className="text-sm text-muted-foreground leading-relaxed">{desc[lang]}</p>
                  </div>
                </div>
              ))}
            </div>

            <div className="rounded-2xl border border-border bg-card p-6 shadow-sm" data-testid="recovery-waitlist-preview">
              <div className="flex items-center justify-between gap-4 mb-5">
                <div>
                  <h3 className="font-bold">{lang === "ar" ? "قائمة انتظار الإلغاءات" : "Cancellation waitlist"}</h3>
                  <p className="text-sm text-muted-foreground">{lang === "ar" ? "تمثيل ببيانات تجريبية نظيفة" : "Illustrative preview with sample data"}</p>
                </div>
                <Badge variant="outline">{lang === "ar" ? "مكان فتح" : "Slot opened"}</Badge>
              </div>
              <div className="rounded-xl bg-primary/5 border border-primary/15 p-4 mb-4">
                <p className="text-sm text-muted-foreground">{lang === "ar" ? "الموعد المتاح" : "Opened appointment"}</p>
                <p className="font-semibold mt-1">{lang === "ar" ? "اليوم — 6:30 مساءً — جلسة 45 دقيقة" : "Today — 6:30 PM — 45-minute session"}</p>
              </div>
              <div className="space-y-3">
                {[
                  { name: lang === "ar" ? "مريض منتظر 1" : "Waiting patient 1", meta: lang === "ar" ? "يقبل نفس اليوم — بانتظار الرد" : "Accepts same day — awaiting reply" },
                  { name: lang === "ar" ? "مريض منتظر 2" : "Waiting patient 2", meta: lang === "ar" ? "المرشح التالي عند الرفض" : "Next candidate if declined" },
                ].map((row) => (
                  <div key={row.name} className="flex items-center justify-between gap-4 rounded-lg border border-border px-4 py-3">
                    <div>
                      <p className="font-medium text-sm">{row.name}</p>
                      <p className="text-xs text-muted-foreground mt-0.5">{row.meta}</p>
                    </div>
                    <ListChecks className="w-4 h-4 text-primary shrink-0" />
                  </div>
                ))}
              </div>
              <p className="mt-5 text-sm text-muted-foreground leading-relaxed">
                {lang === "ar"
                  ? "متاح في Premium حتى 1,500 رسالة Utility شهريًا. يُفعَّل بعد إعداد رقم WhatsApp المخصص للعيادة واعتماد قوالب الرسائل."
                  : "Available in Premium with up to 1,500 Utility messages monthly. Activation follows setup of the clinic's dedicated WhatsApp number and approved message templates."}
              </p>
              <a href={pilotHref} target="_blank" rel="noopener noreferrer" className="inline-flex mt-5">
                <Button variant="outline" data-testid="recovery-pilot-cta">
                  <PhoneCall className="w-4 h-4 me-2" />
                  {lang === "ar" ? "اطلب Pilot لعيادتك" : "Request a pilot"}
                </Button>
              </a>
            </div>
          </div>
        </div>
      </section>

      {/* Product screens */}
      <section id="screens" className="bg-primary/5 border-t border-border py-20">
      <div className="max-w-5xl mx-auto px-6">
        <div className="text-center mb-8">
          <h2 className="text-3xl md:text-4xl font-serif font-bold mb-3">{lang === "ar" ? "شوف النظام من جوّه" : "See it in action"}</h2>
          <p className="text-muted-foreground">
            {lang === "ar" ? "صور حقيقية من النظام ببيانات تجريبية." : "Real screens from the app, with sample data."}
          </p>
        </div>
        <div className="flex justify-center gap-2 mb-6 flex-wrap">
          {screens.map((s) => (
            <Button
              key={s.id}
              size="sm"
              variant={screen === s.id ? "default" : "outline"}
              onClick={() => setScreen(s.id)}
              data-testid={`screen-tab-${s.id}`}
            >
              {s[lang]}
            </Button>
          ))}
        </div>
        <div
          className="relative rounded-xl border border-border overflow-hidden shadow-lg bg-card"
          style={{ aspectRatio: screen === "dashboard" ? "1090 / 655" : "1090 / 748" }}
        >
          <img
            src={`/screens/${screen}-${lang}.webp`}
            alt={screens.find((s) => s.id === screen)![lang]}
            width={1360}
            height={820}
            loading="lazy"
            className="absolute max-w-none block"
            style={{
              width: "124.77%",
              left: lang === "ar" ? "0" : "-24.77%",
              top: screen === "dashboard" ? "-25.19%" : "-9.63%",
            }}
            data-testid="screen-image"
          />
        </div>
      </div>
      </section>

      {/* Features */}
      <section id="features" className="bg-card border-y border-border py-20">
        <div className="max-w-6xl mx-auto px-6">
          <div className="text-center mb-14">
            <h2 className="text-3xl md:text-4xl font-serif font-bold mb-4">{t("feat.title")}</h2>
            <p className="text-muted-foreground max-w-xl mx-auto">{t("feat.subtitle")}</p>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {features.map(({ icon: Icon, titleKey, descKey }) => (
              <div key={titleKey} className="p-6 rounded-xl border border-border bg-background hover:border-primary/30 transition-colors">
                <div className="w-10 h-10 bg-primary/10 rounded-lg flex items-center justify-center mb-4">
                  <Icon className="w-5 h-5 text-primary" />
                </div>
                <h3 className="font-semibold mb-2">{t(titleKey)}</h3>
                <p className="text-sm text-muted-foreground leading-relaxed">{t(descKey)}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* How It Works */}
      <section id="how-it-works" className="py-20 max-w-6xl mx-auto px-6">
        <div className="text-center mb-14">
          <h2 className="text-3xl md:text-4xl font-serif font-bold mb-4">{t("how.title")}</h2>
          <p className="text-muted-foreground max-w-xl mx-auto">{t("how.subtitle")}</p>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
          {[
            { num: "01", icon: UserPlus, titleKey: "how.step1.title", descKey: "how.step1.desc" },
            { num: "02", icon: SettingsIcon, titleKey: "how.step2.title", descKey: "how.step2.desc" },
            { num: "03", icon: ClipboardList, titleKey: "how.step3.title", descKey: "how.step3.desc" },
            { num: "04", icon: BarChart3, titleKey: "how.step4.title", descKey: "how.step4.desc" },
          ].map(({ num, icon: Icon, titleKey, descKey }, idx) => (
            <div
              key={num}
              className="relative p-6 rounded-xl border border-border bg-card hover:border-primary/40 transition-colors"
              data-testid={`how-step-${idx + 1}`}
            >
              <span className="absolute top-4 end-4 text-4xl font-serif font-bold text-primary/20 leading-none select-none">
                {num}
              </span>
              <div className="w-11 h-11 rounded-lg bg-primary/10 flex items-center justify-center mb-4">
                <Icon className="w-5 h-5 text-primary" />
              </div>
              <h3 className="font-semibold mb-2">{t(titleKey)}</h3>
              <p className="text-sm text-muted-foreground leading-relaxed">{t(descKey)}</p>
            </div>
          ))}
        </div>
      </section>

      {/* Pricing */}
      <section id="pricing" className="bg-card border-y border-border py-20"><div className="max-w-6xl mx-auto px-6">
        <div className="text-center mb-14">
          <h2 className="text-3xl md:text-4xl font-serif font-bold mb-4">{t("pricing.title")}</h2>
          <p className="text-muted-foreground">{t("pricing.subtitle")}</p>
        </div>
        <div className="grid md:grid-cols-2 gap-8 max-w-3xl mx-auto">
          {plans.map((plan) => (
            <div
              key={plan.nameKey}
              className={`p-8 rounded-2xl border-2 flex flex-col ${
                plan.highlighted ? "border-primary bg-primary/5" : "border-border bg-card"
              }`}
            >
              {plan.highlighted && (
                <Badge className="self-start mb-4 bg-primary text-primary-foreground">{t("pricing.popular")}</Badge>
              )}
              <h3 className="text-xl font-bold mb-1">{t(plan.nameKey)}</h3>
              <p className="text-sm text-muted-foreground mb-4">{t(plan.descKey)}</p>
              <div className="flex items-baseline gap-1 mb-6">
                <span className="text-4xl font-bold">{plan.price}</span>
                <span className="text-muted-foreground">{plan.period}</span>
              </div>
              <ul className="space-y-3 mb-8 flex-1">
                {plan.features.map((f) => (
                  <li key={f} className="flex items-center gap-2.5 text-sm">
                    <CheckCircle className="w-4 h-4 text-primary shrink-0" />
                    {f}
                  </li>
                ))}
                {!plan.highlighted && (
                  <li className="flex items-center gap-2.5 text-sm text-muted-foreground">
                    <XCircle className="w-4 h-4 shrink-0" />
                    {lang === "ar" ? "لا تشمل استرداد المواعيد" : "Does not include Appointment Recovery"}
                  </li>
                )}
              </ul>
              <Link href="/register">
                <Button className="w-full" variant={plan.highlighted ? "default" : "outline"}>
                  {t("pricing.cta")}
                </Button>
              </Link>
            </div>
          ))}
        </div>

        <div className="max-w-3xl mx-auto mt-12 space-y-3 sm:hidden" data-testid="pricing-comparison-mobile">
          <h3 className="text-lg font-semibold">{lang === "ar" ? "المقارنة" : "Comparison"}</h3>
          {comparisonRows.map(([label, basic, premium]) => (
            <div key={label} className="rounded-2xl border border-border bg-background p-4">
              <h4 className="font-semibold leading-relaxed">{label}</h4>
              <dl className="mt-3 grid grid-cols-2 gap-3 text-sm">
                <div className="rounded-xl bg-muted/40 p-3">
                  <dt className="flex flex-wrap items-baseline gap-x-1.5 font-semibold">
                    <bdi>Basic</bdi>
                    <span className="text-muted-foreground">{lang === "ar" ? "400 جنيه" : "EGP 400"}</span>
                  </dt>
                  <dd className="mt-1 text-muted-foreground leading-relaxed">{basic}</dd>
                </div>
                <div className="rounded-xl bg-primary/5 p-3">
                  <dt className="flex flex-wrap items-baseline gap-x-1.5 font-semibold">
                    <bdi>Premium</bdi>
                    <span className="text-muted-foreground">{lang === "ar" ? "1,499 جنيهًا" : "EGP 1,499"}</span>
                  </dt>
                  <dd className="mt-1 leading-relaxed">{premium}</dd>
                </div>
              </dl>
            </div>
          ))}
        </div>

        <div className="max-w-3xl mx-auto mt-12 hidden overflow-x-auto rounded-2xl border border-border bg-background sm:block" data-testid="pricing-comparison-desktop">
          <table className="w-full min-w-[560px] text-sm">
            <thead>
              <tr className="border-b border-border bg-muted/40 text-start">
                <th className="p-4 font-semibold text-start">{lang === "ar" ? "المقارنة" : "Comparison"}</th>
                <th className="p-4 font-semibold text-start">
                  <span className="inline-flex flex-wrap items-baseline gap-x-1.5"><bdi>Basic</bdi><span>—</span><span>{lang === "ar" ? "400 جنيه" : "EGP 400"}</span></span>
                </th>
                <th className="p-4 font-semibold text-start">
                  <span className="inline-flex flex-wrap items-baseline gap-x-1.5"><bdi>Premium</bdi><span>—</span><span>{lang === "ar" ? "1,499 جنيهًا" : "EGP 1,499"}</span></span>
                </th>
              </tr>
            </thead>
            <tbody>
              {comparisonRows.map(([label, basic, premium]) => (
                <tr key={label} className="border-b border-border last:border-0">
                  <td className="p-4 font-medium">{label}</td>
                  <td className="p-4 text-muted-foreground">{basic}</td>
                  <td className="p-4">{premium}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <div className="max-w-3xl mx-auto mt-6 grid sm:grid-cols-2 gap-4 text-sm">
          <div className="rounded-xl border border-border bg-background p-5">
            <h3 className="font-semibold mb-2">{lang === "ar" ? "تفعيل WhatsApp" : "WhatsApp activation"}</h3>
            <p className="text-muted-foreground leading-relaxed">
              {lang === "ar"
                ? "استرداد المواعيد لا يبدأ فور التسجيل؛ يُفعَّل بعد إعداد رقم مخصص للعيادة واعتماد قوالب الرسائل واختبار الإرسال."
                : "Recovery does not start immediately at sign-up; it is activated after the dedicated clinic number, approved templates, and a sending test are ready."}
            </p>
          </div>
          <div className="rounded-xl border border-border bg-background p-5">
            <h3 className="font-semibold mb-2">{lang === "ar" ? "حماية البيانات" : "Data protection"}</h3>
            <p className="text-muted-foreground leading-relaxed">
              {lang === "ar"
                ? "صلاحيات منفصلة لصاحب العيادة والطبيب والاستقبال، نسخ احتياطية ليلية مشفرة، وبيانات كل عيادة معزولة. لا نرسل تشخيصًا أو تفاصيل علاج حساسة في رسائل المواعيد."
                : "Separate permissions for owner, doctor, and reception; encrypted nightly backups; isolated clinic data; and no diagnosis or sensitive treatment details in appointment messages."}
            </p>
          </div>
        </div>
        </div>
      </section>

      {/* FAQ */}
      <section id="faq" className="py-20 max-w-3xl mx-auto px-6">
        <h2 className="text-3xl md:text-4xl font-serif font-bold mb-8 text-center">{lang === "ar" ? "أسئلة شائعة" : "Frequently asked questions"}</h2>
        <div className="space-y-3">
          {faqs.map((f, i) => (
            <details key={i} className="group rounded-xl border border-border bg-card px-5 py-4" data-testid={`faq-${i}`}>
              <summary className="cursor-pointer list-none font-semibold flex items-center justify-between gap-4">
                {f.q[lang]}
                <span className="text-primary text-xl leading-none transition-transform group-open:rotate-45" aria-hidden>+</span>
              </summary>
              <p className="mt-3 text-muted-foreground leading-relaxed">{f.a[lang]}</p>
            </details>
          ))}
        </div>
      </section>

      {/* CTA */}
      <section className="bg-primary/10 border-t border-primary/20">
      <div className="py-24 max-w-6xl mx-auto px-6 text-center">
        <h2 className="text-4xl md:text-5xl font-serif font-bold mb-6">
          {t("cta.title")}
        </h2>
        <p className="text-xl text-muted-foreground mb-10 max-w-xl mx-auto">
          {t("cta.subtitle")}
        </p>
        <div className="flex flex-col sm:flex-row gap-4 justify-center">
          <Link href="/register">
            <Button size="lg" className="text-base px-10">
              {t("cta.btn1")}
              <ArrowRight className="w-4 h-4 ms-2" />
            </Button>
          </Link>
          <a href={pilotHref} target="_blank" rel="noopener noreferrer">
            <Button size="lg" variant="outline" className="text-base px-10">
              <PhoneCall className="w-4 h-4 me-2" />
              {t("cta.btn2")}
            </Button>
          </a>
        </div>
      </div>
      </section>

      {/* Footer */}
      <footer className="border-t border-border py-8">
        <div className="max-w-6xl mx-auto px-6 flex flex-col md:flex-row items-center justify-between gap-4 text-sm text-muted-foreground">
          <div className="flex items-center gap-2">
            <div className="w-6 h-6 rounded bg-primary flex items-center justify-center">
              <Shield className="w-3 h-3 text-primary-foreground" />
            </div>
            <span className="font-semibold text-foreground">ClinicSquad</span>
          </div>
          <p className="flex flex-wrap items-baseline justify-center gap-x-1.5 text-center md:justify-start md:text-start">
            <span>2026</span>
            <bdi>ClinicSquad.</bdi>
            <span>{lang === "ar" ? "لعيادات الأسنان والجلدية والتجميل في مصر." : "For dental and dermatology/aesthetic clinics in Egypt."}</span>
          </p>
          <div className="flex items-center gap-4">
            <a href="https://wa.me/201009360198" target="_blank" rel="noopener noreferrer" className="hover:text-foreground hover:underline" data-testid="footer-whatsapp">{lang === "ar" ? "واتساب" : "WhatsApp"}</a>
            <Link href="/terms" className="hover:text-foreground hover:underline">{lang === "ar" ? "شروط الخدمة" : "Terms"}</Link>
            <Link href="/privacy" className="hover:text-foreground hover:underline">{lang === "ar" ? "الخصوصية" : "Privacy"}</Link>
          </div>
        </div>
      </footer>

      <WhatsAppSupportButton />
    </div>
  );
}
