import { tr } from "@/i18n";
import { create } from "zustand";
import type { ChatReference, Prompt, RunStatus, ToolCall, Turn, TurnStep } from "@/lib/types";
import { post } from "@/lib/api";
import { toast } from "./toast";
import { isToolResultFailure } from "@/chat/toolMeta";
import { VAULT_KINDS } from "@/vault/vaultMeta";

export interface TaskCheckpoint {
  label: string;
  completed: string[];
  nextAction: string;
  acceptanceCriteria: string[];
  savedAt: number;
}

export interface PlanRound {
  index: number;
  goal: string;
  startedAt: number;
  endedAt: number;
  status: RunStatus;
  toolCount: number;
  checkpoints: TaskCheckpoint[];
}

function appendCheckpoint(list: TaskCheckpoint[], next: TaskCheckpoint): TaskCheckpoint[] {
  const idx = list.findIndex((item) =>
    (next.savedAt > 0 && item.savedAt === next.savedAt)
    || (item.label === next.label && item.nextAction === next.nextAction && item.completed.length === next.completed.length)
  );
  if (idx >= 0) {
    const copy = list.slice();
    copy[idx] = next;
    return copy;
  }
  return [...list, next];
}

function readCheckpoint(value: unknown): TaskCheckpoint | null {
  if (!value || typeof value !== "object") return null;
  const checkpoint = value as Record<string, unknown>;
  const text = (entry: unknown) => typeof entry === "string" ? entry.trim() : "";
  const items = (entries: unknown) => Array.isArray(entries) ? entries.map(text).filter(Boolean) : [];
  const label = text(checkpoint.label);
  const completed = items(checkpoint.completed);
  const nextAction = text(checkpoint.next_action);
  const acceptanceCriteria = items(checkpoint.acceptance_criteria);
  if (!label && !completed.length && !nextAction && !acceptanceCriteria.length) return null;
  return { label, completed, nextAction, acceptanceCriteria, savedAt: Number(checkpoint.saved_at) || 0 };
}

interface RunSlice {
  turns: Turn[];
  toolCallsCount: number;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
    cached_tokens: number;
    calls: number;
  };
  status: RunStatus;
  startedAt: number;
  endedAt: number;
  pendingProposals: number;
  checkpoint: TaskCheckpoint | null;
  planRounds: PlanRound[];
  activity: "thinking" | "tools";
  resuming?: boolean;
}

const emptySlice = (): RunSlice => ({
  turns: [],
  toolCallsCount: 0,
  usage: { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0, calls: 0 },
  status: "idle",
  startedAt: 0,
  endedAt: 0,
  pendingProposals: 0,
  checkpoint: null,
  planRounds: [],
  activity: "thinking",
});

interface EventsState {
  byRun: Record<string, RunSlice>;
  ensure: (runId: string) => RunSlice;
  apply: (runId: string, ev: any) => void;
  hydrate: (runId: string, turns: Turn[], status?: RunStatus) => void;
  /**
   * Rebuild the turn/tool timeline from a persisted `events_json` list.
   * Used on reload: without this the conversation shows "0 次调用" and an empty
   * thread even though the run recorded dozens of tool calls, because the live
   * event stream only exists while the tab is open.
   */
  replay: (runId: string, raw: any[], status?: RunStatus, usage?: Partial<RunSlice["usage"]>, messages?: any[], pendingProposals?: Prompt[], savedCheckpoint?: unknown) => void;
  resume: (runId: string, note: string) => Promise<boolean>;
  resolveReference: (runId: string, decision: "approve" | "deny", scope: "once" | "session", requestId?: string) => Promise<boolean>;
  reset: (runId: string) => void;
}

const seen = new Map<string, number>();
const terminalStatuses = new Set<RunStatus>(["completed", "validation_failed", "stopped", "error"]);

function keyOf(runId: string, ev: any) {
  return [runId, ev.kind, ev.ts ?? 0, ev.msg_id ?? "", ev.step ?? "", ev.request_id ?? "", ev.tool_call_id ?? ev.call_id, ev.proposal_id, ev.id].join("|");
}

function nowTs() {
  return Date.now() / 1000;
}

// Older runs appended an `[操作员手动引用]` block to the user message; strip it from the
// visible prompt text while preserving the ids as structured reference chips.
function stripOperatorNote(text: string) {
  const at = text.indexOf("\n\n[操作员手动引用]");
  return at >= 0 ? text.slice(0, at) : text;
}

function maskAccountDisplay(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  if (s.includes("...") || s.includes("***")) return s;
  if (s.length <= 8) return `${s.slice(0, 2)}***`;
  return `${s.slice(0, 6)}...${s.slice(-4)}`;
}

function normalizeOneChatReference(raw: unknown): ChatReference | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const id = typeof item.id === "string" ? item.id.trim() : "";
  if (!id) return null;
  const rawKind = (
    typeof item.ref_kind === "string"
      ? item.ref_kind
      : typeof item.target_kind === "string"
        ? item.target_kind
        : typeof item.kind === "string" && item.kind !== "reference_used"
          ? item.kind
          : ""
  ).trim().toLowerCase();
  const kind: ChatReference["kind"] =
    rawKind === "vault" || (!rawKind && /^(?:vault_|cred_)/.test(id)) ? "vault" : "document";
  const label = (typeof item.label === "string" ? item.label.trim() : "") || id;
  const site = typeof item.site === "string" ? item.site.trim() : "";
  const entryKind = typeof item.entry_kind === "string"
    ? item.entry_kind.trim()
    : typeof item.entryKind === "string"
      ? item.entryKind.trim()
      : "";
  const accountMasked = typeof item.account_masked === "string"
    ? item.account_masked.trim()
    : typeof item.accountMasked === "string"
      ? item.accountMasked.trim()
      : "";
  const authorization = typeof item.authorization === "string" ? item.authorization.trim() : "";
  return {
    id,
    kind,
    label,
    ...(site ? { site } : {}),
    ...(entryKind ? { entryKind } : {}),
    ...(accountMasked ? { accountMasked } : {}),
    ...(authorization ? { authorization } : {}),
  };
}

function normalizeChatReferences(raw: unknown): ChatReference[] {
  if (!Array.isArray(raw)) return [];
  return mergeChatReferences(undefined, raw.map(normalizeOneChatReference).filter((x): x is ChatReference => x !== null));
}

function parseOperatorReferences(text: string): ChatReference[] {
  const at = text.indexOf("\n\n[操作员手动引用]");
  if (at < 0) return [];
  const block = text.slice(at);
  const refs: ChatReference[] = [];
  for (const line of block.split(/\r?\n/)) {
    const match = /^\s*-\s*(document|vault)\s*:\s*([A-Za-z0-9_-]+)/i.exec(line);
    if (!match) continue;
    const kind = match[1].toLowerCase() === "vault" ? "vault" : "document";
    const id = match[2].trim();
    if (!id) continue;
    refs.push({ id, kind, label: id });
  }
  return mergeChatReferences(undefined, refs);
}

function mergeChatReferences(existing: ChatReference[] | undefined, incoming: ChatReference[]): ChatReference[] {
  if (!incoming.length) return existing ? existing.slice() : [];
  const out: ChatReference[] = existing ? existing.map((item) => ({ ...item })) : [];
  const indexByKey = new Map<string, number>();
  out.forEach((item, idx) => indexByKey.set(`${item.kind}:${item.id}`, idx));
  for (const item of incoming) {
    const key = `${item.kind}:${item.id}`;
    const idx = indexByKey.get(key);
    if (idx === undefined) {
      indexByKey.set(key, out.length);
      out.push({ ...item });
    } else {
      const cur = out[idx];
      out[idx] = {
        ...cur,
        label: cur.label && cur.label !== cur.id ? cur.label : (item.label || cur.label),
        site: cur.site || item.site,
        entryKind: cur.entryKind || item.entryKind,
        accountMasked: cur.accountMasked || item.accountMasked,
        authorization: cur.authorization || item.authorization,
      };
    }
  }
  return out;
}

function extractToolReference(toolName: string, rawResult: string): ChatReference | null {
  if ((toolName !== "document_reference" && toolName !== "vault_reference") || !rawResult) return null;
  try {
    const parsed = JSON.parse(rawResult);
    if (!parsed || typeof parsed !== "object" || parsed.ok !== true) return null;
    if (toolName === "document_reference") {
      const id = String(parsed.doc_id || "").trim();
      if (!id) return null;
      const site = String(parsed.site || "").trim();
      const label = String(parsed.title || "").trim() || id;
      const authorization = String(parsed.authorization || "").trim();
      return {
        id,
        kind: "document",
        label,
        ...(site ? { site } : {}),
        ...(authorization ? { authorization } : {}),
      };
    }
    const id = String(parsed.entry_id || "").trim();
    if (!id) return null;
    const site = String(parsed.site || "").trim();
    const label = String(parsed.label || "").trim() || site || id;
    const entryKind = String(parsed.kind || "").trim();
    const accountMasked = parsed.account_masked
      ? String(parsed.account_masked).trim()
      : maskAccountDisplay(String(parsed.account || ""));
    const authorization = String(parsed.authorization || "").trim();
    return {
      id,
      kind: "vault",
      label,
      ...(site ? { site } : {}),
      ...(entryKind ? { entryKind } : {}),
      ...(accountMasked ? { accountMasked } : {}),
      ...(authorization ? { authorization } : {}),
    };
  } catch {
    return null;
  }
}

function lastAssistant(turns: Turn[]) {
  for (let i = turns.length - 1; i >= 0; i -= 1) if (turns[i].role === "assistant") return turns[i];
  return null;
}

function currentAssistant(turns: Turn[], ts: number, id?: string) {
  const last = turns[turns.length - 1];
  if (last?.role === "assistant") return last;
  const turn: Turn = {
    id: `a_${id || turns.length}`, role: "assistant", text: "", reasoning: "", tools: [], steps: [], ts,
  };
  turns.push(turn);
  return turn;
}

function cloneStep(step: TurnStep): TurnStep {
  return { ...step, tools: step.tools.slice() };
}

function stopStepsStreaming(turn: Turn, now = nowTs()): TurnStep[] {
  const steps = turn.steps ?? [];
  return steps.map((step) => {
    if (!step.reasoningStreaming && !step.textStreaming) return step;
    const duration =
      step.reasoningStreaming && !step.reasoningDurationMs && step.reasoningStartedAt
        ? Math.max(1, Math.round((now - step.reasoningStartedAt) * 1000))
        : step.reasoningDurationMs;
    return {
      ...step,
      reasoningStreaming: false,
      textStreaming: false,
      reasoningDurationMs: duration,
    };
  });
}

function syncTurnDerived(turn: Turn) {
  const steps = turn.steps ?? [];
  turn.tools = steps.flatMap((step) => step.tools);
  turn.reasoning = steps.map((step) => step.reasoning).filter((part) => part.trim()).join("\n\n");
  const last = steps[steps.length - 1];
  if (last && last.tools.length === 0 && last.text.trim()) {
    turn.text = last.text;
  } else {
    turn.text = steps.map((step) => step.text).filter((part) => part.trim()).join("\n\n");
  }
  if (!turn.ts) {
    const firstTs = steps.find((step) => step.ts > 0)?.ts ?? 0;
    if (firstTs > 0) turn.ts = firstTs;
  }
}

function ensureStepForEvent(
  turn: Turn,
  ev: any,
  opts: { createNew?: boolean; callId?: string } = {}
): { steps: TurnStep[]; index: number } {
  const baseSteps = opts.createNew ? stopStepsStreaming(turn, Number(ev?.ts) || nowTs()) : (turn.steps ?? []).slice();
  const msgId = ev?.msg_id ? String(ev.msg_id) : "";
  const stepNum = ev?.step != null && Number.isFinite(Number(ev.step)) ? Number(ev.step) : undefined;
  const evTs = Number(ev?.ts) || nowTs();

  if (opts.callId) {
    for (let i = baseSteps.length - 1; i >= 0; i -= 1) {
      if (baseSteps[i].tools.some((tool) => tool.callId === opts.callId)) {
        baseSteps[i] = cloneStep(baseSteps[i]);
        return { steps: baseSteps, index: i };
      }
    }
  }

  if (msgId) {
    for (let i = baseSteps.length - 1; i >= 0; i -= 1) {
      if (baseSteps[i].msgId === msgId) {
        baseSteps[i] = cloneStep(baseSteps[i]);
        return { steps: baseSteps, index: i };
      }
    }
  }

  if (!opts.createNew && stepNum !== undefined) {
    for (let i = baseSteps.length - 1; i >= 0; i -= 1) {
      if (baseSteps[i].step === stepNum && (!msgId || !baseSteps[i].msgId || baseSteps[i].msgId === msgId)) {
        baseSteps[i] = cloneStep(baseSteps[i]);
        if (msgId && !baseSteps[i].msgId) baseSteps[i].msgId = msgId;
        return { steps: baseSteps, index: i };
      }
    }
  }

  if (!opts.createNew && !msgId && stepNum === undefined && baseSteps.length > 0) {
    const idx = baseSteps.length - 1;
    baseSteps[idx] = cloneStep(baseSteps[idx]);
    return { steps: baseSteps, index: idx };
  }

  const last = baseSteps[baseSteps.length - 1];
  if (
    opts.createNew &&
    last &&
    !last.reasoning &&
    !last.text &&
    last.tools.length === 0 &&
    (!msgId || !last.msgId || last.msgId === msgId)
  ) {
    const idx = baseSteps.length - 1;
    baseSteps[idx] = { ...cloneStep(last), msgId: msgId || last.msgId, step: stepNum ?? last.step, ts: last.ts || evTs };
    return { steps: baseSteps, index: idx };
  }

  const fresh: TurnStep = {
    id: msgId || `s_${baseSteps.length}_${Math.random().toString(36).slice(2, 6)}`,
    step: stepNum,
    msgId: msgId || undefined,
    reasoning: "",
    text: "",
    tools: [],
    ts: evTs,
  };
  baseSteps.push(fresh);
  return { steps: baseSteps, index: baseSteps.length - 1 };
}

export const useEvents = create<EventsState>((set, get) => ({
  byRun: {},
  ensure: (runId) => get().byRun[runId] ?? emptySlice(),
  hydrate: (runId, turns, status) =>
    set((s) => ({
      byRun: {
        ...s.byRun,
        [runId]: { ...(s.byRun[runId] ?? emptySlice()), turns, status: status ?? s.byRun[runId]?.status ?? "idle" },
      },
    })),
  reset: (runId) =>
    set((s) => ({ byRun: { ...s.byRun, [runId]: emptySlice() } })),
  resume: async (runId, note) => {
    const current = get().byRun[runId];
    if (current?.status !== "waiting_for_human" || current.resuming) return false;
    const handoff = lastAssistant(current.turns)?.hitl;
    const setBusy = (resuming: boolean) => set((state) => ({
      byRun: { ...state.byRun, [runId]: { ...state.byRun[runId], resuming } },
    }));
    setBusy(true);
    try {
      await post(`/api/agent/runs/${encodeURIComponent(runId)}/resume`, { note });
      const latest = get().byRun[runId];
      if (latest.status === "waiting_for_human" && lastAssistant(latest.turns)?.hitl === handoff) {
        get().apply(runId, { kind: "human_resumed", ts: nowTs() });
      }
      toast(tr("已提交人工确认"));
      return true;
    } catch (error) {
      toast(error instanceof Error ? error.message : tr("恢复执行失败"), true);
      return false;
    } finally {
      setBusy(false);
    }
  },
  resolveReference: async (runId, decision, scope, requestId) => {
    const current = get().byRun[runId];
    if (current?.status !== "waiting_for_human" || current.resuming) return false;
    const pending = lastAssistant(current.turns)?.reference;
    const reqId = (requestId ?? pending?.requestId ?? "").trim();
    const setBusy = (resuming: boolean) => set((state) => ({
      byRun: { ...state.byRun, [runId]: { ...state.byRun[runId], resuming } },
    }));
    setBusy(true);
    try {
      await post(`/api/agent/runs/${encodeURIComponent(runId)}/reference-approval`, {
        decision,
        scope,
        request_id: reqId,
      });
      const latest = get().byRun[runId];
      const latestPending = lastAssistant(latest?.turns ?? [])?.reference;
      if (latest?.status === "waiting_for_human" && latestPending && (!reqId || latestPending.requestId === reqId)) {
        get().apply(runId, { kind: "reference_decision", request_id: reqId, decision, scope, ts: nowTs() });
      }
      return true;
    } catch (error) {
      toast(error instanceof Error ? error.message : tr("授权提交失败"), true);
      return false;
    } finally {
      setBusy(false);
    }
  },
  replay: (runId, raw, status, usage, messages, pendingProposals, savedCheckpoint) => {
    for (const key of seen.keys()) if (key.startsWith(`${runId}|`)) seen.delete(key);
    const list = Array.isArray(raw) ? raw : [];
    let toolCallsCount = 0;
    let handoff: Turn["hitl"];
    let inferred: RunStatus = "idle";
    let checkpoint = readCheckpoint(savedCheckpoint);
    let latestRequestAt = 0;
    let endedAt = 0;
    let reference: Turn["reference"];
    let activity: RunSlice["activity"] = "thinking";
    const eventRounds: PlanRound[] = [];
    const orphan: { toolCount: number; checkpoints: TaskCheckpoint[] } = { toolCount: 0, checkpoints: [] };
    const toolEventsById = new Map<string, {
      callId: string;
      name: string;
      args?: unknown;
      result: string;
      durationMs: number;
      status: ToolCall["status"];
      repeatFailure: boolean;
      step?: number;
      ts: number;
    }>();
    const reasoningMetaByMsgId = new Map<string, { durationMs: number; ts: number; text: string; step?: number }>();
    const userEventTs: number[] = [];
    const userEventRefs: ChatReference[][] = [];
    const roundUsedRefs: ChatReference[][] = [];
    let orphanUsedRefs: ChatReference[] = [];
    let pendingPickedRefs: ChatReference[] = [];
    for (const ev of list) {
      if (!ev || typeof ev !== "object" || !ev.kind) continue;
      seen.set(keyOf(runId, ev), Date.now());
      if (ev.kind === "reference_picked") {
        pendingPickedRefs = mergeChatReferences(pendingPickedRefs, normalizeChatReferences(ev.targets));
      }
      if (ev.kind === "reference_used") {
        const usedRef = normalizeOneChatReference(ev);
        if (usedRef) {
          if (roundUsedRefs.length > 0) {
            const rIdx = roundUsedRefs.length - 1;
            roundUsedRefs[rIdx] = mergeChatReferences(roundUsedRefs[rIdx], [usedRef]);
          } else {
            orphanUsedRefs = mergeChatReferences(orphanUsedRefs, [usedRef]);
          }
        }
      }
      if (ev.kind === "user_message") {
        const ts = Number(ev.ts) || 0;
        const rawUserText = String(ev.content ?? ev.text ?? "");
        const evRefs = mergeChatReferences(
          mergeChatReferences(pendingPickedRefs, normalizeChatReferences(ev.references)),
          parseOperatorReferences(rawUserText),
        );
        pendingPickedRefs = [];
        userEventTs.push(ts);
        userEventRefs.push(evRefs);
        roundUsedRefs.push([]);
        const prev = eventRounds[eventRounds.length - 1];
        if (prev && !terminalStatuses.has(prev.status)) {
          prev.status = "completed";
          prev.endedAt ||= ts;
        }
        eventRounds.push({
          index: eventRounds.length + 1,
          goal: stripOperatorNote(rawUserText),
          startedAt: ts,
          endedAt: 0,
          status: "running",
          toolCount: 0,
          checkpoints: [],
        });
        latestRequestAt = ts || latestRequestAt;
        endedAt = 0;
        inferred = "running";
      }
      if (ev.kind === "thinking" || ev.kind === "user_message") activity = "thinking";
      if (ev.kind === "tool_start" || ev.kind === "tool_end") activity = "tools";
      if (ev.kind === "reasoning" && ev.msg_id) {
        reasoningMetaByMsgId.set(String(ev.msg_id), {
          durationMs: Number(ev.duration_ms ?? 0) || 0,
          ts: Number(ev.ts ?? 0) || 0,
          text: String(ev.text ?? ev.content ?? ""),
          step: ev.step != null ? Number(ev.step) : undefined,
        });
      }
      if (ev.kind === "task_checkpoint") {
        const recorded = readCheckpoint(ev.checkpoint);
        if (recorded) {
          if (recorded.savedAt >= (checkpoint?.savedAt ?? 0)) checkpoint = recorded;
          const active = eventRounds[eventRounds.length - 1];
          if (active) active.checkpoints = appendCheckpoint(active.checkpoints, recorded);
          else orphan.checkpoints = appendCheckpoint(orphan.checkpoints, recorded);
        }
      }
      if (ev.kind === "tool_start") {
        toolCallsCount += 1;
        const active = eventRounds[eventRounds.length - 1];
        if (active) active.toolCount += 1;
        else orphan.toolCount += 1;
        const callId = String(ev.tool_call_id ?? ev.call_id ?? ev.id ?? "");
        if (callId) {
          toolEventsById.set(callId, {
            callId,
            name: String(ev.tool ?? ev.name ?? "tool"),
            args: ev.arguments ?? ev.args,
            result: "",
            durationMs: 0,
            status: "running",
            repeatFailure: false,
            step: ev.step != null ? Number(ev.step) : undefined,
            ts: Number(ev.ts ?? 0) || 0,
          });
        }
      }
      if (ev.kind === "tool_end") {
        const callId = String(ev.tool_call_id ?? ev.call_id ?? ev.id ?? "");
        if (callId) {
          const prev = toolEventsById.get(callId);
          const rawRes = String(ev.result_preview ?? ev.result ?? ev.error ?? "");
          toolEventsById.set(callId, {
            callId,
            name: String(ev.tool ?? prev?.name ?? "tool"),
            args: prev?.args,
            result: rawRes,
            durationMs: Number(ev.duration_ms ?? prev?.durationMs ?? 0) || 0,
            status: ev.skipped
              ? "skipped"
              : ev.repeat_failure || ev.ok === false || (ev.ok !== true && isToolResultFailure(rawRes, ev.error))
                ? "fail"
                : "ok",
            repeatFailure: Boolean(ev.repeat_failure),
            step: ev.step != null ? Number(ev.step) : prev?.step,
            ts: prev?.ts || Number(ev.ts ?? 0) || 0,
          });
        }
      }
      if (ev.kind === "waiting_for_human") {
        inferred = "waiting_for_human";
        handoff = { reason: String(ev.reason || ev.note || tr("需要人工确认")), note: "", at: Number(ev.ts || 0) };
      }
      if (ev.kind === "reference_requested") {
        inferred = "waiting_for_human";
        reference = {
          requestId: String(ev.request_id || ""),
          tool: String(ev.tool || ""),
          target: String(ev.target || ""),
          label: String(ev.label || ""),
          kind: String(ev.target_kind || (ev.tool === "vault_reference" ? "vault" : "document")),
        };
      }
      if (ev.kind === "reference_decision" || ev.kind === "reference_timeout") {
        const reqId = String(ev.request_id || "");
        if (!reqId || !reference?.requestId || reference.requestId === reqId) {
          reference = undefined;
          inferred = "running";
        }
      }
      if (ev.kind === "human_resumed") inferred = "running";
      if (ev.kind === "status_change" && ev.status) {
        inferred = ev.status === "error" && String(inferred) === "validation_failed" ? "validation_failed" : ev.status;
      }
      if (ev.kind === "task_completion") {
        inferred = ev.validation === "failed" ? "validation_failed" : (ev.status || "completed");
      }
      if (ev.kind === "error" || ev.kind === "failure_breaker") inferred = "error";
      const activeRound = eventRounds[eventRounds.length - 1];
      if (activeRound) {
        activeRound.status = inferred;
        if (
          terminalStatuses.has(inferred) &&
          (ev.kind === "status_change" || ev.kind === "task_completion" || ev.kind === "error" || ev.kind === "failure_breaker")
        ) activeRound.endedAt ||= Number(ev.ts) || 0;
      }
      if (
        terminalStatuses.has(inferred) &&
        (ev.kind === "status_change" || ev.kind === "task_completion" || ev.kind === "error")
      ) endedAt ||= Number(ev.ts) || 0;
      if (inferred !== "waiting_for_human") handoff = undefined;
    }
    const runStatus = status === "error" && inferred === "validation_failed" ? "validation_failed" : (status ?? inferred);
    const turns: Turn[] = [];
    const history = Array.isArray(messages) ? messages : [];
    const toolResultById = new Map<string, { content: string; name: string }>();
    for (const message of history) {
      if (message?.role === "tool" && message.tool_call_id) {
        toolResultById.set(String(message.tool_call_id), {
          content: String(message.content ?? ""),
          name: String(message.name ?? ""),
        });
      }
    }
    const seenCallIds = new Set<string>();
    const seenMsgIds = new Set<string>();
    for (const message of history) {
      const role = message?.role;
      if (role === "user") {
        const rawContent = String(message?.content ?? "");
        const text = stripOperatorNote(rawContent);
        if (!text.trim() || /^\[(?:熔断|恢复信息|系统|内部|提示)/.test(text)) continue;
        const userRefs = mergeChatReferences(
          normalizeChatReferences(message?.references),
          parseOperatorReferences(rawContent),
        );
        turns.push({
          id: `u_${turns.length}`,
          role: "user",
          text,
          reasoning: "",
          tools: [],
          steps: [],
          ...(userRefs.length ? { references: userRefs } : {}),
          ts: Number(message?.ts ?? 0),
        });
      } else if (role === "assistant") {
        const text = String(message?.content ?? "");
        const reasoning = String(message?.reasoning ?? message?.reasoning_content ?? "");
        const rawTcs = Array.isArray(message?.tool_calls) ? message.tool_calls : [];
        if (!text.trim() && !reasoning.trim() && rawTcs.length === 0) continue;
        const msgId = message?.msg_id ? String(message.msg_id) : "";
        if (msgId) seenMsgIds.add(msgId);
        const rMeta = msgId ? reasoningMetaByMsgId.get(msgId) : undefined;
        const stepTs = Number(message?.ts ?? rMeta?.ts ?? 0);
        const assistant = currentAssistant(turns, stepTs);
        const steps = assistant.steps ?? (assistant.steps = []);
        const tools: ToolCall[] = rawTcs.map((tc: any, idx: number) => {
          const callId = String(tc?.id ?? `tc_${steps.length}_${idx}`);
          seenCallIds.add(callId);
          const name = String(tc?.name ?? tc?.function?.name ?? "tool");
          let args = tc?.arguments ?? tc?.function?.arguments;
          if (typeof args === "string") {
            try {
              args = JSON.parse(args);
            } catch {
              /* keep raw string */
            }
          }
          const evMeta = toolEventsById.get(callId);
          const msgRes = toolResultById.get(callId);
          const rawResult = evMeta?.result || msgRes?.content || "";
          const usedRef = extractToolReference(name, msgRes?.content || rawResult);
          if (usedRef) {
            assistant.references = mergeChatReferences(assistant.references, [usedRef]);
          }
          const callStatus: ToolCall["status"] = evMeta
            ? evMeta.status
            : msgRes
              ? (isToolResultFailure(rawResult) ? "fail" : "ok")
              : (runStatus === "running" ? "running" : "ok");
          return {
            callId,
            name,
            args: args ?? evMeta?.args,
            result: rawResult ? rawResult.slice(0, 1200) : "",
            status: callStatus,
            startedAt: evMeta?.ts || stepTs || undefined,
            durationMs: evMeta?.durationMs || undefined,
            repeatFailure: evMeta?.repeatFailure,
            step: evMeta?.step ?? (typeof message?.step === "number" ? message.step : undefined),
          };
        });
        const stepObj: TurnStep = {
          id: msgId || `s_${steps.length}`,
          step: typeof message?.step === "number" ? message.step : rMeta?.step,
          msgId: msgId || undefined,
          reasoning,
          reasoningDurationMs: Number(message?.reasoning_ms ?? rMeta?.durationMs ?? 0) || undefined,
          text,
          tools,
          ts: stepTs || tools[0]?.startedAt || 0,
        };
        steps.push(stepObj);
        syncTurnDerived(assistant);
      }
    }
    const pending = (pendingProposals ?? []).filter((item) =>
      item.run_id === runId && item.id && (!item.status || item.status === "pending")
    );
    if (pending.length) {
      currentAssistant(turns, 0).proposals = pending.map((item) => ({
        kind: item.kind === "credential" ? "credential" : "document",
        proposalId: item.id, title: item.title || item.site, site: item.site,
      }));
    }
    if ((runStatus === "running" || runStatus === "waiting_for_human") && turns.length) {
      const assistant = currentAssistant(turns, 0);
      const steps = assistant.steps ?? (assistant.steps = []);
      let tailStart = 0;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (list[i]?.kind === "user_message") {
          tailStart = i + 1;
          break;
        }
      }
      const trailingEvents = list.slice(tailStart);
      for (const ev of trailingEvents) {
        if (!ev || typeof ev !== "object") continue;
        if (ev.kind === "reference_used") {
          const usedRef = normalizeOneChatReference(ev);
          if (usedRef) assistant.references = mergeChatReferences(assistant.references, [usedRef]);
        }
        if (ev.kind === "tool_start") {
          const callId = String(ev.tool_call_id ?? ev.call_id ?? ev.id ?? "");
          if (!callId || seenCallIds.has(callId)) continue;
          seenCallIds.add(callId);
          const evMeta = toolEventsById.get(callId);
          const stepNum = ev.step != null ? Number(ev.step) : undefined;
          let targetStep = steps.find((s) => stepNum !== undefined && s.step === stepNum);
          if (!targetStep) {
            targetStep = { id: `s_live_${steps.length}`, step: stepNum, reasoning: "", text: "", tools: [], ts: Number(ev.ts ?? 0) };
            steps.push(targetStep);
          }
          targetStep.tools.push({
            callId,
            name: evMeta?.name ?? String(ev.tool ?? ev.name ?? "tool"),
            args: evMeta?.args ?? ev.arguments ?? ev.args,
            result: evMeta?.result ?? "",
            status: evMeta?.status ?? "running",
            startedAt: evMeta?.ts || Number(ev.ts ?? 0) || undefined,
            durationMs: evMeta?.durationMs || undefined,
            repeatFailure: evMeta?.repeatFailure,
            step: stepNum,
          });
          syncTurnDerived(assistant);
        }
      }
      if (runStatus === "running") {
        const lastEv = trailingEvents[trailingEvents.length - 1];
        if (lastEv?.kind === "thinking") {
          const mid = lastEv.msg_id ? String(lastEv.msg_id) : "";
          if (!mid || !seenMsgIds.has(mid)) {
            steps.push({
              id: mid || `s_live_${steps.length}`,
              msgId: mid || undefined,
              step: lastEv.step != null ? Number(lastEv.step) : undefined,
              reasoning: "",
              text: "",
              tools: [],
              ts: Number(lastEv.ts ?? 0),
            });
          }
        }
        assistant.streaming = true;
      }
    }
    if (runStatus === "waiting_for_human" && reference) {
      currentAssistant(turns, 0).reference = reference;
    } else if (runStatus === "waiting_for_human") {
      currentAssistant(turns, handoff?.at ?? 0).hitl = handoff ?? { reason: tr("需要人工确认"), note: "", at: 0 };
    }
    const userTurns = turns.filter((turn) => turn.role === "user");
    const roundAssistants: (Turn | null)[] = [];
    let assistCursor = -1;
    for (const turn of turns) {
      if (turn.role === "user") {
        assistCursor += 1;
        roundAssistants[assistCursor] = null;
      } else if (assistCursor >= 0) {
        roundAssistants[assistCursor] = turn;
      }
    }
    const tsOffset = userTurns.length - userEventTs.length;
    for (let j = 0; j < userEventTs.length; j += 1) {
      const targetIdx = tsOffset + j;
      if (targetIdx >= 0 && targetIdx < userTurns.length) {
        if (!userTurns[targetIdx].ts && userEventTs[j] > 0) {
          userTurns[targetIdx].ts = userEventTs[j];
        }
        if (userEventRefs[j]?.length) {
          userTurns[targetIdx].references = mergeChatReferences(userTurns[targetIdx].references, userEventRefs[j]);
        }
        if (roundUsedRefs[j]?.length) {
          const targetAssistant = roundAssistants[targetIdx];
          if (targetAssistant) {
            targetAssistant.references = mergeChatReferences(targetAssistant.references, roundUsedRefs[j]);
          } else if (targetIdx === userTurns.length - 1) {
            const created = currentAssistant(turns, 0);
            created.references = mergeChatReferences(created.references, roundUsedRefs[j]);
            roundAssistants[targetIdx] = created;
          }
        }
      }
    }
    if (orphanUsedRefs.length > 0) {
      if (roundAssistants.length > 0) {
        const orphanIdx = roundUsedRefs.length > 0 ? Math.max(0, tsOffset - 1) : roundAssistants.length - 1;
        const dstAssistant = roundAssistants[orphanIdx];
        if (dstAssistant) {
          dstAssistant.references = mergeChatReferences(dstAssistant.references, orphanUsedRefs);
        }
      } else {
        const dstAssistant = lastAssistant(turns);
        if (dstAssistant) {
          dstAssistant.references = mergeChatReferences(dstAssistant.references, orphanUsedRefs);
        }
      }
    } else if (userTurns.length === 0 && roundUsedRefs.length > 0) {
      const dstAssistant = lastAssistant(turns);
      if (dstAssistant) {
        const allUsed = roundUsedRefs.reduce<ChatReference[]>((acc, refs) => mergeChatReferences(acc, refs), []);
        if (allUsed.length) dstAssistant.references = mergeChatReferences(dstAssistant.references, allUsed);
      }
    }
    const totalHistoryTools = turns.reduce((sum, turn) => sum + turn.tools.length, 0);
    if (totalHistoryTools > toolCallsCount) toolCallsCount = totalHistoryTools;
    let planRounds: PlanRound[] = [];
    if (userTurns.length > 0) {
      const assistantToolCounts: number[] = [];
      let roundCursor = -1;
      for (const turn of turns) {
        if (turn.role === "user") {
          roundCursor += 1;
          assistantToolCounts[roundCursor] = 0;
        } else if (roundCursor >= 0) {
          assistantToolCounts[roundCursor] += turn.tools.length;
        }
      }
      planRounds = userTurns.map((turn, idx) => ({
        index: idx + 1,
        goal: turn.text,
        startedAt: turn.ts,
        endedAt: 0,
        status: idx === userTurns.length - 1 ? runStatus : "completed",
        toolCount: assistantToolCounts[idx] ?? 0,
        checkpoints: [],
      }));
      const offset = planRounds.length - eventRounds.length;
      for (let j = 0; j < eventRounds.length; j += 1) {
        const targetIdx = offset + j;
        if (targetIdx < 0 || targetIdx >= planRounds.length) continue;
        const src = eventRounds[j];
        const dst = planRounds[targetIdx];
        dst.startedAt = src.startedAt || dst.startedAt;
        dst.endedAt = src.endedAt;
        dst.toolCount = Math.max(dst.toolCount, src.toolCount);
        dst.checkpoints = src.checkpoints.slice();
        dst.status = targetIdx === planRounds.length - 1
          ? runStatus
          : (terminalStatuses.has(src.status) ? src.status : "completed");
      }
      if (orphan.toolCount > 0 || orphan.checkpoints.length > 0) {
        const orphanIdx = eventRounds.length > 0 ? Math.max(0, offset - 1) : planRounds.length - 1;
        const dst = planRounds[orphanIdx];
        if (dst) {
          dst.toolCount = Math.max(dst.toolCount, orphan.toolCount);
          for (const cp of orphan.checkpoints) dst.checkpoints = appendCheckpoint(dst.checkpoints, cp);
        }
      }
    } else if (eventRounds.length > 0) {
      planRounds = eventRounds.map((round, idx) => ({
        ...round,
        index: idx + 1,
        status: idx === eventRounds.length - 1 ? runStatus : (terminalStatuses.has(round.status) ? round.status : "completed"),
      }));
    }
    const persistedCp = readCheckpoint(savedCheckpoint);
    if (persistedCp && planRounds.length > 0) {
      let targetIdx = planRounds.length - 1;
      if (persistedCp.savedAt > 0) {
        for (let i = planRounds.length - 1; i >= 0; i -= 1) {
          if (planRounds[i].startedAt > 0 && planRounds[i].startedAt <= persistedCp.savedAt) {
            targetIdx = i;
            break;
          }
        }
      }
      planRounds[targetIdx].checkpoints = appendCheckpoint(planRounds[targetIdx].checkpoints, persistedCp);
    }
    set((s) => ({
      byRun: {
        ...s.byRun,
        [runId]: {
          ...(s.byRun[runId] ?? emptySlice()),
          turns,
          toolCallsCount,
          status: runStatus,
          startedAt: latestRequestAt,
          endedAt: terminalStatuses.has(runStatus) ? endedAt : 0,
          activity,
          checkpoint: checkpoint && checkpoint.savedAt >= latestRequestAt ? checkpoint : null,
          planRounds,
          pendingProposals: pending.length,
          usage: {
            prompt_tokens: Number(usage?.prompt_tokens ?? 0),
            completion_tokens: Number(usage?.completion_tokens ?? 0),
            cached_tokens: Number(usage?.cached_tokens ?? 0),
            calls: Number(usage?.calls ?? 0),
          },
        },
      },
    }));
  },
  apply: (runId, ev) => {
    const kind = ev?.proposal_id && VAULT_KINDS.includes(ev.kind)
      ? "vault_proposal_created"
      : String(ev?.kind ?? "");
    if (!kind) return;
    const k = keyOf(runId, ev);
    if (ev.ts && seen.has(k)) return;
    if (ev.ts) seen.set(k, Date.now());

    const cur = get().byRun[runId] ?? emptySlice();
    const turns = cur.turns.slice();
    const latest = turns.length - 1;
    if (latest >= 0) turns[latest] = { ...turns[latest] };
    let status = cur.status;
    let startedAt = cur.startedAt;
    let pending = cur.pendingProposals;
    let toolCallsCount = cur.toolCallsCount;
    let checkpoint = cur.checkpoint;
    let activity = cur.activity;
    const planRounds = cur.planRounds.map((round) => ({ ...round }));
    const usage = { ...cur.usage };

    const pushAssistant = () => {
      const turn = currentAssistant(turns, Number(ev.ts) || nowTs(), ev.msg_id);
      turn.streaming = true;
      return turn;
    };

    switch (kind) {
      case "thinking": {
        status = "running";
        activity = "thinking";
        const t = pushAssistant();
        const { steps } = ensureStepForEvent(t, ev, { createNew: true });
        t.steps = steps;
        syncTurnDerived(t);
        break;
      }
      case "user_message": {
        status = "running";
        startedAt = Number(ev.ts) || nowTs();
        activity = "thinking";
        checkpoint = null;
        const rawUserText = String(ev.content ?? ev.text ?? "");
        const cleanText = stripOperatorNote(rawUserText);
        const userRefs = mergeChatReferences(
          normalizeChatReferences(ev.references),
          parseOperatorReferences(rawUserText),
        );
        const prevRound = planRounds[planRounds.length - 1];
        if (prevRound && !terminalStatuses.has(prevRound.status)) {
          prevRound.status = "completed";
          prevRound.endedAt ||= startedAt;
        }
        planRounds.push({
          index: planRounds.length + 1,
          goal: cleanText,
          startedAt,
          endedAt: 0,
          status: "running",
          toolCount: 0,
          checkpoints: [],
        });
        turns.push({
          id: `u_${ev.msg_id || Math.random().toString(36).slice(2, 8)}`,
          role: "user",
          text: cleanText,
          reasoning: "",
          tools: [],
          steps: [],
          ...(userRefs.length ? { references: userRefs } : {}),
          ts: startedAt,
        });
        break;
      }
      case "assistant_delta": {
        activity = "thinking";
        const t = pushAssistant();
        const { steps, index } = ensureStepForEvent(t, ev);
        const stepObj = steps[index];
        const ts = Number(ev.ts) || nowTs();
        if (stepObj.reasoningStreaming) {
          stepObj.reasoningStreaming = false;
          if (!stepObj.reasoningDurationMs && stepObj.reasoningStartedAt) {
            stepObj.reasoningDurationMs = Math.max(1, Math.round((ts - stepObj.reasoningStartedAt) * 1000));
          }
        }
        stepObj.textStreaming = true;
        stepObj.text += String(ev.delta ?? "");
        t.steps = steps;
        syncTurnDerived(t);
        break;
      }
      case "assistant_message": {
        const t = pushAssistant();
        const content = String(ev.content ?? ev.text ?? "");
        const { steps, index } = ensureStepForEvent(t, ev);
        const stepObj = steps[index];
        const ts = Number(ev.ts) || nowTs();
        if (stepObj.reasoningStreaming) {
          stepObj.reasoningStreaming = false;
          if (!stepObj.reasoningDurationMs && stepObj.reasoningStartedAt) {
            stepObj.reasoningDurationMs = Math.max(1, Math.round((ts - stepObj.reasoningStartedAt) * 1000));
          }
        }
        stepObj.text = content;
        stepObj.textStreaming = false;
        stepObj.hasToolCalls = Boolean(ev.has_tool_calls) || stepObj.tools.length > 0;
        t.steps = steps;
        t.streaming = Boolean(ev.has_tool_calls);
        syncTurnDerived(t);
        break;
      }
      case "reasoning_delta": {
        status = "running";
        activity = "thinking";
        const t = pushAssistant();
        const { steps, index } = ensureStepForEvent(t, ev);
        const stepObj = steps[index];
        const ts = Number(ev.ts) || nowTs();
        if (!stepObj.reasoningStartedAt) stepObj.reasoningStartedAt = ts;
        stepObj.reasoningStreaming = true;
        stepObj.reasoning += String(ev.delta ?? "");
        t.steps = steps;
        syncTurnDerived(t);
        break;
      }
      case "reasoning": {
        const t = pushAssistant();
        const { steps, index } = ensureStepForEvent(t, ev);
        const stepObj = steps[index];
        const ts = Number(ev.ts) || nowTs();
        const incoming = String(ev.content ?? ev.text ?? "");
        if (!stepObj.reasoning || incoming.length > stepObj.reasoning.length) {
          stepObj.reasoning = incoming;
        }
        stepObj.reasoningStreaming = false;
        const explicitMs = Number(ev.duration_ms ?? 0);
        if (explicitMs > 0) {
          stepObj.reasoningDurationMs = explicitMs;
        } else if (!stepObj.reasoningDurationMs && stepObj.reasoningStartedAt) {
          stepObj.reasoningDurationMs = Math.max(1, Math.round((ts - stepObj.reasoningStartedAt) * 1000));
        }
        t.steps = steps;
        syncTurnDerived(t);
        break;
      }
      case "tool_start": {
        activity = "tools";
        const t = pushAssistant();
        const ts = Number(ev.ts) || nowTs();
        const { steps, index } = ensureStepForEvent(t, ev);
        const stepObj = steps[index];
        if (stepObj.reasoningStreaming) {
          stepObj.reasoningStreaming = false;
          if (!stepObj.reasoningDurationMs && stepObj.reasoningStartedAt) {
            stepObj.reasoningDurationMs = Math.max(1, Math.round((ts - stepObj.reasoningStartedAt) * 1000));
          }
        }
        stepObj.textStreaming = false;
        const callId = String(ev.tool_call_id ?? ev.call_id ?? ev.id ?? `c${t.tools.length}`);
        const alreadyExists = stepObj.tools.some((item) => item.callId === callId);
        if (!alreadyExists) {
          toolCallsCount += 1;
          const activeRound = planRounds[planRounds.length - 1];
          if (activeRound) activeRound.toolCount += 1;
          const call: ToolCall = {
            callId,
            name: String(ev.tool ?? ev.name ?? "tool"),
            args: ev.arguments ?? ev.args,
            status: "running",
            startedAt: ts,
            step: ev.step != null ? Number(ev.step) : stepObj.step,
          };
          stepObj.tools = [...stepObj.tools, call];
        }
        t.steps = steps;
        syncTurnDerived(t);
        break;
      }
      case "tool_end": {
        activity = "tools";
        const t = pushAssistant();
        const ts = Number(ev.ts) || nowTs();
        const id = String(ev.tool_call_id ?? ev.call_id ?? ev.id ?? "");
        const { steps, index } = ensureStepForEvent(t, ev, { callId: id || undefined });
        const stepObj = steps[index];
        const rawResult = String(ev.result_preview ?? ev.result ?? "");
        const nextStatus: ToolCall["status"] = ev.skipped
          ? "skipped"
          : ev.repeat_failure || isToolResultFailure(rawResult, ev.error)
            ? "fail"
            : "ok";
        let matched = false;
        stepObj.tools = stepObj.tools.map((c) => {
          if (c.callId === id || (!id && !matched && c.status === "running")) {
            matched = true;
            const durationMs = Number(ev.duration_ms ?? 0) || (c.startedAt ? Math.max(1, Math.round((ts - c.startedAt) * 1000)) : 0);
            return {
              ...c,
              status: nextStatus,
              result: rawResult,
              endedAt: ts,
              durationMs: durationMs || c.durationMs,
              repeatFailure: Boolean(ev.repeat_failure),
            };
          }
          return c;
        });
        if (!matched && id) {
          stepObj.tools = [
            ...stepObj.tools,
            {
              callId: id,
              name: String(ev.tool ?? ev.name ?? "tool"),
              status: nextStatus,
              result: rawResult,
              startedAt: ts,
              endedAt: ts,
              durationMs: Number(ev.duration_ms ?? 0) || undefined,
              repeatFailure: Boolean(ev.repeat_failure),
              step: ev.step != null ? Number(ev.step) : stepObj.step,
            },
          ];
        }
        t.steps = steps;
        if (nextStatus === "ok") {
          const usedRef = extractToolReference(String(ev.tool ?? ev.name ?? ""), rawResult);
          if (usedRef) t.references = mergeChatReferences(t.references, [usedRef]);
        }
        syncTurnDerived(t);
        break;
      }
      case "reference_used": {
        const usedRef = normalizeOneChatReference(ev);
        if (usedRef) {
          const t = pushAssistant();
          t.references = mergeChatReferences(t.references, [usedRef]);
        }
        break;
      }
      case "waiting_for_human": {
        const t = pushAssistant();
        t.steps = stopStepsStreaming(t, Number(ev.ts) || nowTs());
        t.streaming = false;
        t.hitl = { reason: String(ev.reason || tr("需要人工确认")), note: "", at: Number(ev.ts) || nowTs() };
        status = "waiting_for_human";
        break;
      }
      case "reference_requested": {
        const t = pushAssistant();
        t.steps = stopStepsStreaming(t, Number(ev.ts) || nowTs());
        t.streaming = false;
        t.reference = {
          requestId: String(ev.request_id || ""),
          tool: String(ev.tool || ""),
          target: String(ev.target || ""),
          label: String(ev.label || ""),
          kind: String(ev.target_kind || (ev.tool === "vault_reference" ? "vault" : "document")),
        };
        status = "waiting_for_human";
        break;
      }
      case "reference_decision": {
        const t = lastAssistant(turns);
        const reqId = String(ev.request_id || "");
        if (!reqId || !t?.reference?.requestId || t.reference.requestId === reqId) {
          if (t) t.reference = undefined;
          status = "running";
        }
        break;
      }
      case "reference_timeout": {
        const t = lastAssistant(turns);
        const reqId = String(ev.request_id || "");
        if (!reqId || !t?.reference?.requestId || t.reference.requestId === reqId) {
          if (t) t.reference = undefined;
          status = "running";
          toast(tr("引用授权已超时，任务继续执行"));
        }
        break;
      }
      case "human_resumed": {
        const t = lastAssistant(turns);
        if (t) t.hitl = undefined;
        status = "running";
        break;
      }
      case "usage": {
        usage.prompt_tokens = Number(ev.prompt_tokens ?? ev.totals?.prompt_tokens ?? usage.prompt_tokens);
        usage.completion_tokens = Number(ev.completion_tokens ?? ev.totals?.completion_tokens ?? usage.completion_tokens);
        usage.cached_tokens = Number(ev.cached_tokens ?? ev.totals?.cached_tokens ?? usage.cached_tokens);
        usage.calls += 1;
        break;
      }
      case "status_change": {
        const next = String(ev.status ?? "");
        if (next) status = next as RunStatus;
        break;
      }
      case "task_checkpoint": {
        const recorded = readCheckpoint(ev.checkpoint);
        if (recorded) {
          checkpoint = recorded;
          const activeRound = planRounds[planRounds.length - 1];
          if (activeRound) activeRound.checkpoints = appendCheckpoint(activeRound.checkpoints, recorded);
        }
        break;
      }
      case "vault_proposal_created":
      case "document_proposal_created": {
        const proposalId = String(ev.proposal_id ?? "");
        if (!proposalId) break;
        const nextTitle = String(ev.title ?? ev.site ?? "");
        const nextSite = String(ev.site ?? "");
        let updatedExisting = false;
        for (const turn of turns) {
          if (!turn.proposals?.length) continue;
          const idx = turn.proposals.findIndex((item) => item.proposalId === proposalId);
          if (idx >= 0) {
            turn.proposals = turn.proposals.map((item, i) =>
              i === idx ? { ...item, title: nextTitle || item.title, site: nextSite || item.site } : item
            );
            updatedExisting = true;
            break;
          }
        }
        if (!updatedExisting) {
          pending += 1;
          const turn = currentAssistant(turns, Number(ev.ts) || nowTs());
          turn.proposals = [...(turn.proposals ?? []), {
            kind: kind === "vault_proposal_created" ? "credential" : "document",
            proposalId,
            title: nextTitle,
            site: nextSite,
          }];
        }
        break;
      }
      case "failure_breaker":
      case "error": {
        status = "error";
        const t = lastAssistant(turns);
        if (t) t.streaming = false;
        break;
      }
      case "task_completion": {
        status = (ev.validation === "failed" ? "validation_failed" : String(ev.status ?? "completed")) as RunStatus;
        const t = lastAssistant(turns);
        if (t) t.streaming = false;
        break;
      }
      default:
        break;
    }

    const assistant = lastAssistant(turns);
    if (assistant && status !== "waiting_for_human") assistant.hitl = undefined;
    if (assistant && status !== "waiting_for_human") assistant.reference = undefined;
    const terminal = terminalStatuses.has(status);
    if (assistant && terminal) {
      assistant.streaming = false;
      assistant.steps = stopStepsStreaming(assistant, Number(ev.ts) || nowTs());
    }
    const endedAt = terminal ? cur.endedAt || Number(ev.ts) || nowTs() : 0;
    const latestRound = planRounds[planRounds.length - 1];
    if (latestRound) {
      latestRound.status = status;
      if (terminal) latestRound.endedAt ||= endedAt;
    }
    set((s) => ({
      byRun: { ...s.byRun, [runId]: { ...cur, turns, status, startedAt, endedAt, usage, pendingProposals: pending, toolCallsCount, checkpoint, planRounds, activity } },
    }));
  },
}));

export const useRunSlice = (runId: string) => useEvents((s) => s.byRun[runId]);
