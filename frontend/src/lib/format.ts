import { bilingual, getLocale } from "@/i18n/locale";

export const esc = (s: unknown) =>
  String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function fmtBytes(bytes: number) {
  const n = Number(bytes || 0);
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export function fmtTime(tsSec: number) {
  const d = tsSec ? new Date(tsSec * 1000) : new Date();
  return d.toLocaleTimeString(getLocale(), { hour: "2-digit", minute: "2-digit" });
}

export function fmtDay(tsSec: number) {
  if (!tsSec) return "—";
  return new Date(tsSec * 1000).toLocaleDateString(getLocale(), { month: "2-digit", day: "2-digit" });
}

export function fmtDuration(sec: number) {
  const total = Number.isFinite(sec) ? Math.max(0, Math.floor(sec)) : 0;
  const parts = [
    [Math.floor(total / 86400), bilingual("天", "d")],
    [Math.floor(total / 3600) % 24, bilingual("小时", "h")],
    [Math.floor(total / 60) % 60, bilingual("分", "m")],
    [total % 60, bilingual("秒", "s")],
  ] as const;
  const first = parts.findIndex(([value]) => value > 0);
  return parts.slice(first < 0 ? -1 : first).map(([value, unit]) => `${value}${unit}`).join(" ");
}

const englishTime = new Intl.RelativeTimeFormat("en");

export function fmtRelative(tsSec: number) {
  if (!tsSec) return bilingual("尚未", "Never");
  const diff = Math.floor(Date.now() / 1000 - tsSec);
  if (diff >= 0 && diff < 15) return bilingual("刚刚", "just now");
  if (getLocale() === "en") {
    const seconds = Math.abs(diff);
    if (seconds < 60) return englishTime.format(-diff, "second");
    if (seconds < 3600) return englishTime.format(-Math.floor(diff / 60), "minute");
    if (seconds < 86400) return englishTime.format(-Math.floor(diff / 3600), "hour");
    return englishTime.format(-Math.floor(diff / 86400), "day");
  }
  if (diff < 0) {
    const future = Math.abs(diff);
    if (future < 60) return `${future} 秒后`;
    if (future < 3600) return `${Math.ceil(future / 60)} 分钟后`;
    if (future < 86400) return `${Math.ceil(future / 3600)} 小时后`;
    return `${Math.ceil(future / 86400)} 天后`;
  }
  if (diff < 60) return `${diff} 秒前`;
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  return `${Math.floor(diff / 86400)} 天前`;
}

export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  }
}

export async function copyAsyncText(loader: () => Promise<string>): Promise<boolean> {
  let pending: Promise<string> | null = null;
  const loadOnce = () => (pending ??= loader());
  if (typeof ClipboardItem !== "undefined" && navigator.clipboard?.write) {
    try {
      const item = new ClipboardItem({
        "text/plain": loadOnce().then((text) => new Blob([text], { type: "text/plain" })),
      });
      await navigator.clipboard.write([item]);
      return true;
    } catch {
      /* 非 HTTPS 或剪贴板权限受限时走下方降级 */
    }
  }
  const text = await loadOnce();
  return copyText(text);
}
