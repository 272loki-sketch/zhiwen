import { tr } from "@/i18n";
import { cn } from "@/components/ui/cn";

type Tone = "proto" | "browser" | "hitl" | "done" | "stop" | "fail" | "offline";

const MAP: Record<string, { tone: Tone; label: string; live: boolean }> = {
  idle: { tone: "offline", get label() { return tr("待命"); }, live: false },
  running: { tone: "proto", get label() { return tr("执行中"); }, live: true },
  browser: { tone: "browser", get label() { return tr("浏览器接管"); }, live: true },
  waiting_for_human: { tone: "hitl", get label() { return tr("等待人工"); }, live: true },
  completed: { tone: "done", get label() { return tr("已完成"); }, live: false },
  validation_failed: { tone: "hitl", get label() { return tr("待核验"); }, live: false },
  stopped: { tone: "stop", get label() { return tr("已停止"); }, live: false },
  error: { tone: "fail", get label() { return tr("执行中断"); }, live: false },
  breaker: { tone: "fail", get label() { return tr("熔断"); }, live: false },
};

const TONE_CLS: Record<Tone, string> = {
  proto: "text-accent bg-accent/10 border-accent/24",
  browser: "text-teal bg-teal/12 border-teal/24",
  hitl: "text-amber bg-amber/13 border-amber/30",
  done: "text-teal bg-teal/12 border-teal/20",
  stop: "text-tx3 bg-accent/6 border-line",
  fail: "text-danger bg-danger/12 border-danger/26",
  offline: "text-tx3 bg-accent/5 border-line",
};

const DOT_CLS: Record<Tone, string> = {
  proto: "bg-accent",
  browser: "bg-teal",
  hitl: "bg-amber",
  done: "bg-teal",
  stop: "bg-tx3",
  fail: "bg-danger",
  offline: "bg-tx3",
};

export function RunStatusPulse({
  status,
  onClick,
  compact = false,
}: {
  status: string;
  onClick?: () => void;
  compact?: boolean;
}) {
  const meta = MAP[status] ?? MAP.idle;
  const body = (
    <>
      <span className="relative flex h-1.5 w-1.5">
        <span className={cn("h-1.5 w-1.5 rounded-full", DOT_CLS[meta.tone])} />
        {meta.live && (
          <span
            className={cn("absolute inset-0 rounded-full border animate-[ring_2.2s_ease-out_infinite]", DOT_CLS[meta.tone])}
            style={{ borderColor: "currentColor" }}
          />
        )}
      </span>
      {(!compact || meta.live) && <span className="whitespace-nowrap">{meta.label}</span>}
    </>
  );

  const cls = cn(
    "inline-flex h-[23px] items-center gap-1.5 rounded-md border px-2 text-[10.5px] font-medium",
    TONE_CLS[meta.tone]
  );

  if (!onClick) {
    return (
      <span className={cls} role="status" aria-live="polite">
        {body}
      </span>
    );
  }
  return (
    <button type="button" className={cls} onClick={onClick} title={tr("当前状态：{0}", meta.label)}>
      {body}
    </button>
  );
}
