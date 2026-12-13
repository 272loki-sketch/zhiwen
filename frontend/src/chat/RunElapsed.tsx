import { useEffect, useState } from "react";
import { tr } from "@/i18n";
import { fmtDuration } from "@/lib/format";
import { useRunSlice } from "@/stores/events";
import { useRuns } from "@/stores/runs";

export function RunElapsed({ runId }: { runId: string }) {
  const slice = useRunSlice(runId);
  const run = useRuns((state) => state.runs.find((item) => item.id === runId));
  const status = slice?.status ?? run?.status;
  const running = status === "running" || status === "waiting_for_human";
  const startedAt = slice?.startedAt || run?.created_at;
  const [now, setNow] = useState(() => Date.now() / 1000);

  useEffect(() => {
    if (!running || !startedAt) return;
    const tick = () => setNow(Date.now() / 1000);
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [runId, running, startedAt]);

  const endedAt = running ? now : slice?.endedAt || run?.updated_at;
  return (
    <span className="font-mono tabular-nums" title={tr("运行耗时")}>
      {startedAt && endedAt ? fmtDuration(endedAt - startedAt) : "—"}
    </span>
  );
}
