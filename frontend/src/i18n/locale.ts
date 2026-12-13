import { useSyncExternalStore } from "react";

export type Locale = "zh-CN" | "en";

const storageKey = "jh.locale";
const subscribers = new Set<() => void>();

function readPreference(): Locale {
  try {
    return localStorage.getItem(storageKey) === "en" ? "en" : "zh-CN";
  } catch {
    return "zh-CN";
  }
}

let locale = readPreference();
document.documentElement.lang = locale;

function applyLocale(next: Locale) {
  if (locale === next) return;
  locale = next;
  document.documentElement.lang = next;
  subscribers.forEach((notify) => notify());
}

function onStorage(event: StorageEvent) {
  if (event.key === storageKey || event.key === null) applyLocale(readPreference());
}

function subscribe(notify: () => void) {
  if (!subscribers.size) window.addEventListener("storage", onStorage);
  subscribers.add(notify);
  return () => {
    subscribers.delete(notify);
    if (!subscribers.size) window.removeEventListener("storage", onStorage);
  };
}

export function toggleLocale() {
  const next = locale === "en" ? "zh-CN" : "en";
  applyLocale(next);
  try {
    localStorage.setItem(storageKey, next);
  } catch {
    return;
  }
}

export const getLocale = () => locale;
export const useLocale = () => useSyncExternalStore(subscribe, getLocale);
export const bilingual = (chinese: string, english: string) => locale === "en" ? english : chinese;
