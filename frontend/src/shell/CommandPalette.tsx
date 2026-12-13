import { tr } from "@/i18n";
import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Command } from "cmdk";
import {
  type LucideIcon,
  MessagesSquare,
  Languages,
  SunMoon,
  Search,
  MonitorPlay,
  RefreshCw,
  Plus,
} from "lucide-react";
import { useUi } from "@/stores/ui";
import { bilingual, toggleLocale } from "@/i18n/locale";
import { viewNames, views } from "./navigation";
import { get } from "@/lib/api";
import { toast } from "@/stores/toast";
import type { RunMeta } from "@/lib/types";

export function CommandPalette() {
  const open = useUi((s) => s.paletteOpen);
  const setOpen = useUi((s) => s.setPaletteOpen);
  const setView = useUi((s) => s.setView);
  const openRun = useUi((s) => s.openRun);
  const toggleTheme = useUi((s) => s.toggleTheme);
  const setStageOpen = useUi((s) => s.setStageOpen);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<RunMeta[]>([]);

  useEffect(() => {
    if (!open) {
      setQuery("");
      setResults([]);
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const q = query.trim();
    if (!q) {
      setResults([]);
      return;
    }
    let alive = true;
    const id = window.setTimeout(() => {
      get<{ runs?: RunMeta[] }>(`/api/agent/runs?search=${encodeURIComponent(q)}&limit=20`)
        .then((d) => {
          if (alive) setResults(Array.isArray(d.runs) ? d.runs : []);
        })
        .catch(() => {
          if (alive) setResults([]);
        });
    }, 180);
    return () => {
      alive = false;
      window.clearTimeout(id);
    };
  }, [query, open]);

  if (!open) return null;

  const run = (fn: () => void) => {
    setOpen(false);
    fn();
  };

  const checkUpdate = async () => {
    try {
      const data = await (await import("@/lib/api")).post<{ latest_version?: string; update_available?: boolean }>(
        "/api/system/app/check-update"
      );
      toast(data.update_available ? tr("发现新版本 {0}", data.latest_version ?? "") : tr("已是最新版本"));
    } catch {
      toast(tr("检查更新失败"), true);
    }
  };

  return createPortal(
    <div
      className="fixed inset-0 z-[75] grid place-items-start justify-center bg-[rgba(5,6,10,.55)] pt-[12vh] backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      <Command
        label={tr("命令面板")}
        shouldFilter={!query}
        className="w-[min(520px,92vw)] overflow-hidden rounded-xl border border-line-strong bg-elev shadow-[0_30px_70px_-28px_rgba(0,0,0,.9)]"
      >
        <div className="flex items-center gap-2 border-b border-line px-3 py-2.5">
          <Search size={14} strokeWidth={1.7} className="text-tx3" />
          <Command.Input
            autoFocus
            value={query}
            onValueChange={setQuery}
            placeholder={tr("搜索命令或会话…")}
            className="h-6 w-full bg-transparent text-[12.5px] text-tx outline-none placeholder:text-tx3"
          />
          <button type="button" onClick={() => setOpen(false)} className="rounded border border-line-strong px-1.5 py-0.5 font-mono text-[10px] text-tx3 hover:text-tx">Esc</button>
        </div>
        <Command.List className="max-h-[64vh] overflow-auto p-1.5">
          <Command.Empty className="px-3 py-6 text-center text-[11px] text-tx3">{tr("没有匹配结果")}</Command.Empty>

          <Command.Group heading={tr("操作")} className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-[9.5px] [&_[cmdk-group-heading]]:uppercase [&_[cmdk-group-heading]]:tracking-[.05em] [&_[cmdk-group-heading]]:text-tx3">
            <Item icon={Plus} label={tr("新建任务")} hint="⌘N" onSelect={() => run(() => openRun(""))} />
            <Item icon={SunMoon} label={tr("切换主题")} hint="⌘J" onSelect={() => run(toggleTheme)} />
            <Item icon={Languages} label={bilingual("切换到 English", "Switch to 简体中文")} onSelect={() => run(toggleLocale)} />
            <Item
              icon={Search}
              label={tr("会话内查找")}
              hint="⌘F"
              onSelect={() =>
                run(() => {
                  setView("chat");
                  useUi.getState().setFindPane("main");
                })
              }
            />
            <Item icon={MonitorPlay} label={tr("打开实时画面")} onSelect={() => run(() => setStageOpen(true))} />
            <Item icon={RefreshCw} label={tr("检查版本更新")} onSelect={() => run(checkUpdate)} />
          </Command.Group>

          <Command.Group heading={tr("前往")} className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-[9.5px] [&_[cmdk-group-heading]]:uppercase [&_[cmdk-group-heading]]:tracking-[.05em] [&_[cmdk-group-heading]]:text-tx3">
            {viewNames.map((name) => (
              <Item key={name} icon={views[name].icon} label={views[name].label()} onSelect={() => run(() => setView(name))} />
            ))}
          </Command.Group>

          {results.length > 0 && (
            <Command.Group heading={tr("会话")} className="[&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1 [&_[cmdk-group-heading]]:text-[9.5px] [&_[cmdk-group-heading]]:uppercase [&_[cmdk-group-heading]]:tracking-[.05em] [&_[cmdk-group-heading]]:text-tx3">
              {results.map((r) => (
                <Item
                  key={r.id}
                  icon={MessagesSquare}
                  label={r.title || tr("未命名任务")}
                  hint={r.id.slice(0, 12)}
                  onSelect={() => run(() => openRun(r.id))}
                />
              ))}
            </Command.Group>
          )}
        </Command.List>
      </Command>
    </div>,
    document.body
  );
}

function Item({
  icon: Icon,
  label,
  hint,
  onSelect,
}: {
  icon: LucideIcon;
  label: string;
  hint?: string;
  onSelect: () => void;
}) {
  return (
    <Command.Item
      onSelect={onSelect}
      className="flex h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-[11.5px] text-tx2 data-[selected=true]:bg-accent/13 data-[selected=true]:text-tx"
    >
      <Icon size={13} strokeWidth={1.7} className="text-tx3" />
      <span className="flex-1 truncate">{label}</span>
      {hint && <span className="font-mono text-[10px] text-tx3">{hint}</span>}
    </Command.Item>
  );
}
