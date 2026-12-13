import { Languages } from "lucide-react";
import { toggleLocale, useLocale } from "@/i18n/locale";

export function LanguageToggle({ variant, onSelect }: {
  variant: "rail" | "menu" | "login";
  onSelect?: () => void;
}) {
  const english = useLocale() === "en";
  const target = english ? "简体中文" : "English";
  const label = english ? "Switch to 简体中文" : "切换到 English";
  const layout = {
    rail: "grid h-8 w-[38px] place-items-center",
    menu: "flex h-11 items-center gap-2 px-3 text-[12px]",
    login: "ml-auto flex min-h-8 items-center gap-1.5 px-2 text-[11.5px]",
  };

  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={`${layout[variant]} rounded-lg text-tx3 transition-colors hover:bg-accent/10 hover:text-tx`}
      onClick={() => {
        toggleLocale();
        onSelect?.();
      }}
    >
      <Languages size={16} strokeWidth={1.7} aria-hidden />
      {variant !== "rail" && <span lang={english ? "zh-CN" : "en"}>{target}</span>}
    </button>
  );
}
