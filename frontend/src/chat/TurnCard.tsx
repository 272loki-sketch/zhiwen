import { tr } from "@/i18n";
import { fmtTime } from "@/lib/format";
import { Markdown } from "./markdown";
import { HitlCard } from "./HitlCard";
import { ReferenceCard } from "./ReferenceCard";
import { ProposalCard } from "./ProposalCard";
import { ReasoningChain } from "./ReasoningChain";
import { ProcessTimeline, partitionTurnSteps } from "./ProcessTimeline";
import { useEvents } from "@/stores/events";
import type { TurnView } from "./eventsView";

export function TurnCard({
  turn,
  runId,
  activity,
  waiting = false,
}: {
  turn: TurnView;
  runId: string;
  activity?: "thinking" | "tools";
  waiting?: boolean;
}) {
  const resuming = useEvents((state) => state.byRun[runId]?.resuming);

  if (turn.role === "user") {
    return (
      <div className="flex gap-2.5">
        <div className="grid h-[26px] w-[26px] flex-none place-items-center rounded-[7px] border border-line-strong bg-panel2 text-[10px] text-tx2">
          {tr("你")}
        </div>
        <div className="min-w-0 flex-1">
          <div className="mb-1.5 flex items-center gap-2 text-[11.5px] font-semibold">
            {tr("你")}{turn.ts > 0 && <span className="text-[10px] font-normal text-tx3">{fmtTime(turn.ts)}</span>}
          </div>
          <div data-message className="rounded-[10px] border border-line bg-panel2 px-3 py-2.5 text-[13px] leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">{turn.text}</div>
        </div>
      </div>
    );
  }

  const isLive = Boolean(activity) || waiting;
  const steps = turn.steps ?? [];
  const hasSteps = steps.length > 0;
  const { processSteps, finalText } = hasSteps
    ? partitionTurnSteps(steps, isLive)
    : { processSteps: [], finalText: turn.text };
  const lastStep = steps[steps.length - 1];
  const isStreamingReasoning = Boolean(activity && lastStep?.reasoningStreaming);
  const statusBadge = activity
    ? isStreamingReasoning
      ? tr("思考中")
      : activity === "tools"
        ? tr("执行中")
        : tr("生成中")
    : waiting
      ? tr("等待人工")
      : "";

  return (
    <div className="flex gap-2.5">
      <img
        src={`${import.meta.env.BASE_URL}logo.svg`}
        alt={tr("翩若惊鸿")}
        width={26}
        height={26}
        className="h-[26px] w-[26px] flex-none rounded-[7px]"
      />
      <div className="min-w-0 flex-1">
        <div className="mb-1.5 flex flex-wrap items-center gap-2">
          <span className="text-[11.5px] font-semibold">jinghong</span>
          {turn.ts > 0 && <span className="text-[10px] text-tx3">
            {fmtTime(turn.ts)}
          </span>}
          {statusBadge && (
            <span className={waiting && !activity ? "flex items-center gap-1 text-[10px] text-amber" : "flex items-center gap-1 text-[10px] text-accent"}>
              <span className={waiting && !activity ? "h-1 w-1 rounded-full bg-amber" : "h-1 w-1 animate-[breath_2.6s_ease-in-out_infinite] rounded-full bg-accent"} />
              {statusBadge}
            </span>
          )}
        </div>

        {hasSteps ? (
          <ProcessTimeline
            runId={runId}
            processSteps={processSteps}
            isActive={isLive}
            activity={activity}
            hasFinalText={Boolean(finalText.trim())}
          />
        ) : (
          <>
            {turn.reasoning ? <ReasoningChain text={turn.reasoning} streaming={Boolean(activity)} /> : null}
            {activity && !turn.text.trim() && !turn.reasoning.trim() && (
              <ProcessTimeline
                runId={runId}
                processSteps={[]}
                isActive
                activity={activity}
                hasFinalText={false}
              />
            )}
          </>
        )}

        {finalText.trim() ? (
          <div data-message className={hasSteps && processSteps.length > 0 ? "mt-2" : ""}>
            <Markdown text={finalText} />
          </div>
        ) : null}

        {turn.hitl && (
          <HitlCard
            reason={turn.hitl.reason}
            disabled={resuming}
            onResume={(note) => void useEvents.getState().resume(runId, note)}
          />
        )}
        {turn.reference && <ReferenceCard runId={runId} reference={turn.reference} disabled={resuming} />}
        {turn.proposals?.map((proposal) => <ProposalCard key={proposal.proposalId} proposal={proposal} />)}
      </div>
    </div>
  );
}
