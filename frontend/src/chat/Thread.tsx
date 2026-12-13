import { tr } from "@/i18n";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ChevronDown, ChevronUp, Search, X } from "lucide-react";
import { useUi } from "@/stores/ui";
import { useRunSlice } from "@/stores/events";
import { useTurnViews } from "./eventsView";
import { TurnCard } from "./TurnCard";

const CHUNK = 30;

export function Thread({ runId, findOpen, children }: { runId: string; findOpen: boolean; children?: ReactNode }) {
  const { turns } = useTurnViews(runId);
  const slice = useRunSlice(runId);
  const scroller = useRef<HTMLDivElement>(null);
  const [stick, setStick] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const setFindPane = useUi((state) => state.setFindPane);
  const [query, setQuery] = useState("");
  const [matchIndex, setMatchIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  const [matches, setMatches] = useState<Range[]>([]);
  const active = Math.min(matchIndex, Math.max(0, matches.length - 1));
  const step = (direction: number) => {
    if (matches.length) setMatchIndex((active + direction + matches.length) % matches.length);
  };

  useLayoutEffect(() => {
    if (findOpen) {
      setExpanded(true);
      inputRef.current?.select();
    } else {
      setQuery("");
      setMatchIndex(0);
    }
  }, [findOpen]);

  useLayoutEffect(() => {
    const root = scroller.current;
    const needle = query.trim().toLowerCase();
    if (!root || !findOpen || !needle) {
      setMatches([]);
      return;
    }
    const ranges: Range[] = [];
    for (const message of root.querySelectorAll("[data-message]")) {
      const walker = document.createTreeWalker(message, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = node.textContent?.toLowerCase() ?? "";
        for (let start = text.indexOf(needle); start !== -1; start = text.indexOf(needle, start + needle.length)) {
          const range = new Range();
          range.setStart(node, start);
          range.setEnd(node, start + needle.length);
          ranges.push(range);
        }
      }
    }
    setMatches(ranges);
    if (!CSS.highlights) return;
    CSS.highlights.set("conversation", new Highlight(...ranges));
    return () => { CSS.highlights.delete("conversation"); };
  }, [turns, query, findOpen]);

  useLayoutEffect(() => {
    const range = matches[active];
    const root = scroller.current;
    if (!range || !root || !findOpen) return;
    root.scrollTop += range.getBoundingClientRect().top - root.getBoundingClientRect().top - root.clientHeight / 2;
    if (CSS.highlights) {
      CSS.highlights.set("current-match", new Highlight(range));
      return () => { CSS.highlights.delete("current-match"); };
    }
    const message = range.startContainer.parentElement?.closest<HTMLElement>("[data-message]");
    if (message) message.dataset.match = "true";
    return () => { if (message) delete message.dataset.match; };
  }, [matches, active, findOpen]);

  const onScroll = () => {
    const el = scroller.current;
    if (!el) return;
    const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    setStick(near);
  };

  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !stick || findOpen) return;
    el.scrollTop = el.scrollHeight;
  }, [turns, stick, findOpen]);

  const visible = expanded || findOpen ? turns : turns.slice(-CHUNK);
  const hidden = turns.length - visible.length;

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {findOpen && (
        <div className="absolute right-2 top-2 z-10 flex max-w-[calc(100%-16px)] items-center gap-1 rounded-lg border border-line-strong bg-elev p-1 shadow-lg">
          <Search size={13} className="ml-1 text-tx3" />
          <input
            ref={inputRef}
            type="search"
            aria-label={tr("查找当前会话")}
            value={query}
            onChange={(event) => { setQuery(event.target.value); setMatchIndex(0); }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); step(event.shiftKey ? -1 : 1); }
            }}
            placeholder={tr("查找当前会话…")}
            className="h-6 w-[180px] min-w-0 bg-transparent px-1 text-[11px] outline-none placeholder:text-tx3"
          />
          <span aria-live="polite" className="min-w-[36px] text-center text-[9px] text-tx3">{matches.length ? `${active + 1}/${matches.length}` : query ? "0/0" : "—"}</span>
          <button type="button" aria-label={tr("上一个匹配")} onClick={() => step(-1)} className="grid h-6 w-6 place-items-center rounded hover:bg-accent/10"><ChevronUp size={13} /></button>
          <button type="button" aria-label={tr("下一个匹配")} onClick={() => step(1)} className="grid h-6 w-6 place-items-center rounded hover:bg-accent/10"><ChevronDown size={13} /></button>
          <button type="button" aria-label={tr("关闭查找")} onClick={() => setFindPane("")} className="grid h-6 w-6 place-items-center rounded hover:bg-accent/10"><X size={13} /></button>
        </div>
      )}
      {!runId ? children : <div ref={scroller} onScroll={onScroll} className="flex-1 overflow-auto px-0 pb-1.5 pt-5" role="log" aria-live="polite">
        <div className="mx-auto flex max-w-[740px] flex-col gap-6 px-5">
          {hidden > 0 && (
            <button
              type="button"
              onClick={() => setExpanded(true)}
              className="self-center rounded-md border border-line px-2.5 py-1 text-[10.5px] text-tx3 hover:text-tx2"
            >
              {tr("显示更早的 {0} 轮", hidden)}
            </button>
          )}
          {visible.map((turn) => (
            <div key={turn.id} className="min-w-0">
              <TurnCard
                turn={turn}
                runId={runId}
                activity={turn === turns.at(-1) && slice?.status === "running" ? slice.activity : undefined}
                waiting={turn === turns.at(-1) && slice?.status === "waiting_for_human"}
              />
            </div>
          ))}
          {!turns.length && (
            <div className="py-10 text-center text-[11.5px] text-tx3">{tr("还没有任何轮次，先发一条指令吧。")}</div>
          )}
        </div>
      </div>}
      {!stick && (
        <button
          type="button"
          onClick={() => {
            setStick(true);
            const el = scroller.current;
            if (el) el.scrollTop = el.scrollHeight;
          }}
          className="absolute bottom-2.5 right-3 z-[8] flex items-center gap-1 rounded-full border border-line-strong bg-elev px-2.5 py-1 text-[10.5px] text-tx2 shadow-[0_10px_24px_-12px_rgba(0,0,0,.6)] sm:bottom-2 sm:left-1/2 sm:right-auto sm:-translate-x-1/2"
        >
          <ArrowDown size={12} strokeWidth={1.8} />
          {tr("回到底部")}
        </button>
      )}
    </div>
  );
}
