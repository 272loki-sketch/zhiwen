import { tr } from "@/i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Copy, Eye, EyeOff } from "lucide-react";
import { IconButton } from "@/components/ui/primitives";

const HOLD_MS = 8000;

export function useSecretReveal() {
  const [shown, setShown] = useState<Record<string, string>>({});
  const [remaining, setRemaining] = useState<Record<string, number>>({});
  const timers = useRef<Record<string, number>>({});
  const tickers = useRef<Record<string, number>>({});

  const hide = useCallback((id: string) => {
    window.clearTimeout(timers.current[id]);
    window.clearInterval(tickers.current[id]);
    delete timers.current[id];
    delete tickers.current[id];
    setShown((s) => {
      const next = { ...s };
      delete next[id];
      return next;
    });
    setRemaining((s) => {
      const next = { ...s };
      delete next[id];
      return next;
    });
  }, []);

  const show = useCallback(
    (id: string, secret: string) => {
      window.clearTimeout(timers.current[id]);
      window.clearInterval(tickers.current[id]);
      setShown((s) => ({ ...s, [id]: secret }));
      setRemaining((s) => ({ ...s, [id]: HOLD_MS / 1000 }));
      tickers.current[id] = window.setInterval(() => {
        setRemaining((s) => {
          const left = (s[id] ?? 1) - 1;
          return left <= 0 ? { ...s, [id]: 0 } : { ...s, [id]: left };
        });
      }, 1000);
      timers.current[id] = window.setTimeout(() => hide(id), HOLD_MS);
    },
    [hide]
  );

  const hideAll = useCallback(() => {
    Object.keys(timers.current).forEach(hide);
  }, [hide]);

  useEffect(() => {
    const onHide = () => Object.keys(timers.current).forEach(hide);
    window.addEventListener("jh:hide-secrets", onHide);
    return () => {
      window.removeEventListener("jh:hide-secrets", onHide);
      Object.keys(timers.current).forEach((id) => {
        window.clearTimeout(timers.current[id]);
        window.clearInterval(tickers.current[id]);
      });
    };
  }, [hide]);

  return { shown, remaining, show, hide, hideAll };
}

export function SecretCell({
  value,
  mask = "••••••••",
  onReveal,
  onHide,
  onCopy,
  copied = false,
  copying = false,
  secondsLeft,
  label,
}: {
  value?: string;
  mask?: string;
  onReveal: () => void;
  onHide: () => void;
  onCopy?: () => void;
  copied?: boolean;
  copying?: boolean;
  secondsLeft?: number;
  label: string;
}) {
  const visible = typeof value === "string";
  return (
    <span className="inline-flex min-w-0 items-center gap-0.5">
      <code
        className="max-w-[92px] truncate font-mono text-[11px] tracking-[.1em] text-tx3"
        title={visible ? tr("正在显示明文") : tr("已隐藏")}
      >
        {visible ? value : mask}
      </code>
      <IconButton
        label={visible ? tr("立即隐藏{0}", label) : tr("显示{0}", label)}
        onClick={visible ? onHide : onReveal}
        className={visible ? "text-amber" : undefined}
      >
        {visible ? <EyeOff size={14} strokeWidth={1.7} /> : <Eye size={14} strokeWidth={1.7} />}
      </IconButton>
      {onCopy && (
        <IconButton
          label={copied ? tr("已复制") : tr("直接复制{0}（不显示明文）", label)}
          onClick={onCopy}
          disabled={copying}
          className={copied ? "text-teal" : undefined}
        >
          {copied ? <Check size={13} strokeWidth={1.9} /> : <Copy size={13} strokeWidth={1.7} />}
        </IconButton>
      )}
      {visible && typeof secondsLeft === "number" && (
        <span className="font-mono text-[9.5px] text-amber">{secondsLeft}s</span>
      )}
    </span>
  );
}
