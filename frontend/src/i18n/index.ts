import { english } from "./en";
import { getLocale } from "./locale";

type Message = keyof typeof english;
type Values<Key extends string> = Key extends `${string}{${number}}${infer Rest}`
  ? [unknown, ...Values<Rest>]
  : [];

export function tr<Key extends Message>(key: Key, ...values: Values<Key>): string {
  const translation = english[key];
  const text = getLocale() === "zh-CN" ? key
    : typeof translation === "string" ? translation
    : translation[Number(values[0]) === 1 ? 0 : 1];
  if (!values.length) return text;
  return text.replace(/\{(\d+)\}/g, (_, index: string) => String(values[Number(index)]));
}
