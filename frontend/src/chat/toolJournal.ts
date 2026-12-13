import { events } from "@/lib/ws";
import { eventsToToolEvents, type ToolEvent } from "./eventsView";

export type RawToolEvent = ToolEvent & { runId: string };
type Listener = (runId: string) => void;

const MAX_PER_RUN = 600;
const EMPTY_JOURNAL: RawToolEvent[] = [];
const journal = new Map<string, RawToolEvent[]>();
const listeners = new Set<Listener>();

export function getJournal(runId: string): RawToolEvent[] {
  return journal.get(runId) ?? EMPTY_JOURNAL;
}

export function hydrateJournal(runId: string, raw: unknown[]): void {
  const records = eventsToToolEvents(raw).slice(-MAX_PER_RUN);
  journal.set(runId, records.map((record) => ({ ...record, runId })));
  listeners.forEach((notify) => notify(runId));
}

export function subscribeJournal(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

events.subscribe(({ event, data }) => {
  if (event !== "agent_event" || !data?.run_id) return;
  if (data.kind !== "tool_start" && data.kind !== "tool_end") return;
  const [record] = eventsToToolEvents([data]);
  if (!record) return;
  const runId = String(data.run_id);
  const list = getJournal(runId).slice();
  const index = list.findIndex((item) => item.callId === record.callId);
  if (index < 0) {
    list.push({ ...record, runId });
  } else {
    const previous = list[index];
    list[index] = {
      ...record, runId,
      args: record.args ?? previous.args,
      ts: previous.ts || record.ts,
      step: data.step ?? previous.step,
      name: data.tool ?? data.name ?? previous.name,
    };
  }
  journal.set(runId, list.slice(-MAX_PER_RUN));
  listeners.forEach((notify) => notify(runId));
});
