import { Languages } from "lucide-react";
import { useLang } from "@/lib/lang";
import { cn } from "@/lib/utils";

interface Props {
  className?: string;
  variant?: "ghost" | "outline";
  size?: "sm" | "default" | "icon";
  sidebar?: boolean;
}

/**
 * Language switch.
 *
 * It shows both languages at once with the active one on a filled pill, so at a
 * glance it reads as "you are in English, the other option is Arabic" rather
 * than as a mystery icon. One tap still flips the language, which is what the
 * whole app expects, and the globe marks it as a language control for anyone
 * who does not read the labels.
 */
export function LanguageSwitcher({ className, sidebar = false }: Props) {
  const { lang, setLang } = useLang();
  const isArabic = lang === "ar";

  return (
    <button
      type="button"
      onClick={() => setLang(isArabic ? "en" : "ar")}
      data-testid="toggle-lang"
      role="switch"
      aria-checked={isArabic}
      aria-label={isArabic ? "اللغة: العربية. التبديل إلى الإنجليزية" : "Language: English. Switch to Arabic"}
      title={isArabic ? "التبديل إلى الإنجليزية" : "Switch to Arabic"}
      className={cn(
        "group inline-flex h-9 items-center gap-1 rounded-full border p-1 text-xs font-semibold transition-colors select-none",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40",
        sidebar
          ? "border-sidebar-border bg-sidebar-accent/40 hover:bg-sidebar-accent"
          : "border-border bg-muted/40 hover:bg-muted",
        className
      )}
    >
      <Languages
        className={cn(
          "ms-1 me-0.5 h-4 w-4 shrink-0",
          sidebar ? "text-sidebar-foreground/70" : "text-muted-foreground"
        )}
        aria-hidden="true"
      />
      <span
        className={cn(
          "rounded-full px-2 py-1 leading-none transition-colors",
          !isArabic
            ? "bg-primary text-primary-foreground shadow-sm"
            : sidebar
              ? "text-sidebar-foreground/60"
              : "text-muted-foreground"
        )}
      >
        EN
      </span>
      <span
        className={cn(
          "rounded-full px-2 py-1 leading-none transition-colors",
          isArabic
            ? "bg-primary text-primary-foreground shadow-sm"
            : sidebar
              ? "text-sidebar-foreground/60"
              : "text-muted-foreground"
        )}
      >
        عربي
      </span>
    </button>
  );
}
