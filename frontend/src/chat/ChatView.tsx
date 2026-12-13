import { tr } from "@/i18n";
import { useEffect, useState } from "react";
import { get, listOf } from "@/lib/api";
import type { Prompt, RunStatus, Usage } from "@/lib/types";
import { events } from "@/lib/ws";
import { useEvents } from "@/stores/events";
import { useRuns } from "@/stores/runs";
import { useUi } from "@/stores/ui";
import { toast } from "@/stores/toast";
import { PaneGrid } from "@/panes/PaneGrid";
import { Thread } from "./Thread";
import { Composer } from "./Composer";
import { EmptyState } from "./EmptyState";
import { hydrateJournal } from "./toolJournal";

interface History {
  events?: Record<string, unknown>[];
  status?: RunStatus;
  usage?: Usage;
  messages?: unknown[];
  checkpoint?: unknown;
}

function RunHistory({ runId }: { runId: string }) {
  useEffect(() => {
    const controller = new AbortController();
    const buffered: Record<string, unknown>[] = [];
    const unsubscribe = events.subscribe(({ event, data }) => {
      if (event === "agent_event" && data?.run_id === runId) buffered.push(data);
    });
    Promise.all([
      get<History & { run?: History }>(`/api/agent/runs/${encodeURIComponent(runId)}?include_messages=true`, controller.signal),
      get<unknown>("/api/proposals?status=pending", controller.signal).catch(() => null),
    ]).then(([data, proposals]) => {
      if (controller.signal.aborted) return;
      const run = data.run ?? data;
      const history = run.events ?? [];
      const store = useEvents.getState();
      store.replay(runId, history, run.status, run.usage, run.messages, listOf<Prompt>(proposals, ["proposals", "items"]), run.checkpoint);
      const lastTimestamp = Number(history.at(-1)?.ts ?? 0);
      const recent = buffered.filter((event) => !event.ts || Number(event.ts) > lastTimestamp);
      for (const event of recent) store.apply(runId, event);
      hydrateJournal(runId, [...history, ...recent]);
    }).catch((error) => {
      if (!controller.signal.aborted) toast(error instanceof Error ? error.message : tr("会话历史读取失败"), true);
    }).finally(unsubscribe);
    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [runId]);
  return null;
}

function ChatPane({ runId, paneId, draftKey }: { runId: string; paneId: string; draftKey: string }) {
  const [text, setText] = useState("");
  const findOpen = useUi((state) => state.findPane === paneId);
  const folderId = useUi((state) => paneId === "main" && !runId ? state.draftFolderId : "");
  const draftRevision = useUi((state) => paneId === "main" && !runId ? state.draftRevision : 0);
  const onStart = (id: string) => {
    const ui = useUi.getState();
    if (paneId === "main") {
      if (!ui.activeRunId && ui.draftRevision === draftRevision) ui.openRun(id);
    } else {
      ui.setPaneRun(paneId, id);
    }
  };
  return (
    <div data-pane={paneId} className="flex min-h-0 flex-1 flex-col">
      <Thread runId={runId} findOpen={findOpen}>
        {!runId && <EmptyState fill={setText} />}
      </Thread>
      <Composer runId={runId} draftKey={draftKey} folderId={folderId} text={text} setText={setText} onStart={onStart} />
    </div>
  );
}

export function ChatView() {
  const loadRuns = useRuns((state) => state.load);
  const active = useUi((state) => state.activeRunId);
  const draftRevision = useUi((state) => state.draftRevision);
  const panes = useUi((state) => state.panes);
  const ids = new Set([active, ...panes.map((pane) => pane.runId)].filter(Boolean));

  useEffect(() => {
    void loadRuns();
  }, [loadRuns]);

  return (
    <>
      {Array.from(ids, (runId) => <RunHistory key={runId} runId={runId} />)}
      <PaneGrid>{(runId, id) => {
        const pane = panes.find((item) => item.id === id);
        const rev = id === "main" ? draftRevision : (pane?.draftRevision ?? 1);
        const draftKey = `draft:${id}:${rev}`;
        return (
          <ChatPane
            key={!runId ? draftKey : runId}
            runId={runId}
            paneId={id}
            draftKey={draftKey}
          />
        );
      }}</PaneGrid>
    </>
  );
}
