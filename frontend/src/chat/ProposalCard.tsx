import { tr } from "@/i18n";
import { FileText, KeyRound } from "lucide-react";
import { Pill } from "@/components/ui/primitives";
import { useUi } from "@/stores/ui";
import type { Turn } from "@/lib/types";

export function ProposalCard({ proposal }: { proposal: NonNullable<Turn["proposals"]>[number] }) {
  const setView = useUi((s) => s.setView);
  const isCred = proposal.kind === "credential";
  return (
    <div className="my-3 overflow-hidden rounded-[10px] border border-line-strong bg-panel">
      <div className="flex items-center gap-2 border-b border-line px-3 py-2 text-[11.5px] font-medium">
        <Pill tone="idle">{isCred ? tr("凭据提案") : tr("文档提案")}</Pill>
        <span>{tr("待写入")}{isCred ? tr("保险库") : tr("文档库")}</span>
        <span className="ml-auto truncate font-mono text-[10px] text-tx3">{proposal.proposalId}</span>
      </div>
      <div className="flex flex-col gap-2 px-3 py-2.5">
        <div className="flex gap-2 text-[11.5px]">
          <span className="w-12 flex-none text-tx3">{tr("站点")}</span>
          <span className="min-w-0 break-words text-tx2">{proposal.site || proposal.title || "—"}</span>
        </div>
        <div className="flex justify-end">
          <button
            type="button"
            className="inline-flex h-6 items-center gap-1 rounded-md border border-line-strong px-2 text-[10.5px] text-tx2 hover:bg-accent/10 hover:text-tx"
            onClick={() => setView("review")}
          >
            {isCred ? <KeyRound size={12} strokeWidth={1.7} /> : <FileText size={12} strokeWidth={1.7} />}
            {tr("去审核")}
          </button>
        </div>
      </div>
    </div>
  );
}
