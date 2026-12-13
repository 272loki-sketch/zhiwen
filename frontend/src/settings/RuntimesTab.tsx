import { tr } from "@/i18n";
import { useCallback, useEffect, useState } from "react";
import {
  ArrowDownToLine,
  ArrowUpCircle,
  FileClock,
  RefreshCw,
  RotateCcw,
  Stethoscope,
  Wrench,
} from "lucide-react";
import { Button, Pill } from "@/components/ui/primitives";
import { useConfirm } from "@/components/ui/Dialog";
import { useUpdate } from "@/stores/update";
import { toast } from "@/stores/toast";
import { fmtRelative } from "@/lib/format";
import {
  appVersion,
  applyUpdate,
  camoufoxAction,
  camoufoxStatus,
  changelog,
  checkAppUpdate,
  reaAction,
  reaLog,
  reaStatus,
  rollback,
  type AppVersionPayload,
  type RuntimeStatus,
} from "./settingsApi";

function RuntimeCard({
  title,
  status,
  loading,
  onInstall,
  onRepair,
  onLog,
  log,
}: {
  title: string;
  status: RuntimeStatus | null;
  loading: boolean;
  onInstall: () => void;
  onRepair: () => void;
  onLog?: () => void;
  log?: string[];
}) {
  const installed = Boolean(status?.installed);
  const running = Boolean(status?.running);
  return (
    <section className="rounded-[9px] border border-line bg-panel px-3 py-2.5">
      <header className="flex items-center gap-2">
        <h3 className="flex-1 text-[12px] font-semibold">{title}</h3>
        {running ? (
          <Pill tone="warn">{status?.phase || tr("处理中")}</Pill>
        ) : (
          <Pill tone={installed ? "ok" : "err"}>{installed ? tr("已安装") : tr("未安装")}</Pill>
        )}
      </header>
      <p className="mt-1 text-[10.5px] leading-relaxed text-tx3">
        {loading
          ? tr("正在读取状态…")
          : status
            ? tr("版本 {0}{1}{2}", status.version || "—",
                status.latest_version && (!installed || status.update_available) ? tr(" · 最新 {0}", status.latest_version) : "",
                status.update_available ? tr(" · 有可用更新") : ""
              )
            : tr("状态不可用")}
      </p>
      {running && (
        <div className="mt-2 h-[3px] overflow-hidden rounded-full bg-accent/15">
          <div
            className="h-full rounded-full bg-[linear-gradient(90deg,#7e8bf0,#9aa6fb)] transition-[width] duration-300"
            style={{ width: `${Math.max(0, Math.min(100, status?.progress ?? 0))}%` }}
          />
        </div>
      )}
      {status?.message && <div className="mt-1.5 text-[9.5px] text-tx3">{status.message}</div>}
      <div className="mt-2 flex flex-wrap gap-1.5">
        <Button size="sm" onClick={onInstall} disabled={running}>
          <ArrowDownToLine size={12} strokeWidth={1.7} />
          {installed ? tr("更新") : tr("安装")}
        </Button>
        <Button size="sm" onClick={onRepair} disabled={running}>
          <Wrench size={12} strokeWidth={1.7} />
          {tr("修复")}
        </Button>
        {onLog && (
          <Button size="sm" onClick={onLog}>
            <FileClock size={12} strokeWidth={1.7} />
            {tr("日志")}
          </Button>
        )}
      </div>
      {!!log?.length && (
        <pre className="mt-2 max-h-[160px] overflow-auto rounded-md border border-line bg-bg p-2 font-mono text-[9.5px] leading-relaxed whitespace-pre-wrap text-tx3">
          {log.slice(-40).join("\n")}
        </pre>
      )}
    </section>
  );
}

export function RuntimesTab() {
  const [app, setApp] = useState<AppVersionPayload | null>(null);
  const [cf, setCf] = useState<RuntimeStatus | null>(null);
  const [rea, setRea] = useState<RuntimeStatus | null>(null);
  const [logText, setLogText] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState("");
  const [change, setChange] = useState<{ text: string; current: string; at: number } | null>(null);
  const { confirm, confirmNode } = useConfirm();
  const sharedUpdate = useUpdate((s) => s.available);
  const sharedLatest = useUpdate((s) => s.latest);
  const checkShared = useUpdate((s) => s.check);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [a, c, r] = await Promise.all([
        appVersion().catch(() => null),
        camoufoxStatus().catch(() => null),
        reaStatus().catch(() => null),
      ]);
      setApp(a);
      setCf(c);
      setRea(r);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 15_000);
    return () => window.clearInterval(timer);
  }, [load]);

  async function doCheckUpdate() {
    setBusy("check");
    try {
      const st = await checkAppUpdate();
      setApp(st);
      // 同步全局状态，让导航红点与这里保持一致
      await checkShared(true);
      toast(st.update_available ? tr("发现新版本 {0}", st.latest_version) : tr("已是最新版本"));
    } catch (err) {
      toast(err instanceof Error ? err.message : tr("检查更新失败"), true);
    } finally {
      setBusy("");
    }
  }

  async function doUpdate() {
    const ok = await confirm({
      title: tr("应用更新？"),
      text: tr("更新会下载发布包并重启服务，正在运行的会话会被中断。"),
      okText: tr("开始更新"),
      tone: "primary",
    });
    if (!ok) return;
    setBusy("update");
    try {
      const res = await applyUpdate(false);
      toast(res.message || tr("已开始更新"));
      await load();
    } catch (err) {
      toast(err instanceof Error ? err.message : tr("更新失败"), true);
    } finally {
      setBusy("");
    }
  }

  async function doRollback() {
    const ok = await confirm({
      title: tr("回滚到上一个版本？"),
      text: tr("会切回上一个已安装的发布版本并重启服务。"),
      okText: tr("回滚"),
      tone: "danger",
    });
    if (!ok) return;
    setBusy("rollback");
    try {
      const res = await rollback(false);
      toast(res.message || tr("已开始回滚"));
      await load();
    } catch (err) {
      toast(err instanceof Error ? err.message : tr("回滚失败"), true);
    } finally {
      setBusy("");
    }
  }

  async function doChangelog() {
    try {
      const res = await changelog();
      const text = String(res.content ?? res.text ?? "");
      setChange({ text: text || tr("更新记录为空。"), current: res.current ?? "", at: Date.now() });
    } catch (err) {
      toast(err instanceof Error ? err.message : tr("读取更新记录失败"), true);
    }
  }

  async function runRuntime(kind: "camoufox" | "rea", action: "install" | "repair") {
    setBusy(`${kind}:${action}`);
    try {
      const res = kind === "camoufox" ? await camoufoxAction(action) : await reaAction(action);
      toast(res.message || (action === "install" ? tr("已开始安装/更新") : tr("已开始修复")));
      await load();
    } catch (err) {
      toast(err instanceof Error ? err.message : tr("操作失败"), true);
    } finally {
      setBusy("");
    }
  }

  async function showReaLog() {
    try {
      const res = await reaLog();
      setLogText((res.log ?? []).join("\n") || res.message || tr("暂无日志"));
    } catch (err) {
      toast(err instanceof Error ? err.message : tr("读取日志失败"), true);
    }
  }

  const version = app?.current_version ?? "";
  const hasUpdate = sharedUpdate || Boolean(app?.update_available);
  const latest = sharedLatest || app?.latest_version || "";

  return (
    <div className="flex flex-col gap-2.5">
      <section className="rounded-[9px] border border-line bg-panel px-3 py-2.5">
        <header className="flex flex-wrap items-center gap-2">
          <h3 className="flex-1 text-[12px] font-semibold">{tr("版本与环境")}</h3>
          <Pill tone={version ? "ok" : "idle"}>{version ? `v${version.replace(/^v/, "")}` : "—"}</Pill>
          {hasUpdate && (
            <span
              className="inline-flex h-[21px] items-center gap-1 rounded-md border border-danger/30 bg-danger/12 px-2 text-[10px] font-semibold text-danger"
              title={latest ? tr("最新版本 {0}", latest) : tr("有新版本可更新")}
            >
              <span className="h-[5px] w-[5px] rounded-full bg-danger" />
              {tr("新版本")}
            </span>
          )}
        </header>
        <p className="mt-1 text-[10.5px] leading-relaxed text-tx3">
          {tr("运行模式")} {app?.runtime_mode || "overlay"} {tr("· 最新")} {latest || tr("未知")}
          {hasUpdate ? tr(" · 有可用更新") : ""}
          {app?.active_code_root ? ` · ${app.active_code_root.split("/").slice(-1)[0]}` : ""}
        </p>
        <div className="mt-2 flex flex-wrap gap-1.5">
          <Button size="sm" variant={hasUpdate ? "primary" : "outline"} onClick={() => void doCheckUpdate()} disabled={busy === "check"}>
            <RefreshCw size={12} strokeWidth={1.7} className={busy === "check" ? "animate-spin" : undefined} />
            {tr("检查更新")}
          </Button>
          <Button size="sm" onClick={() => void doUpdate()} disabled={busy === "update"}>
            <ArrowUpCircle size={12} strokeWidth={1.7} />
            {tr("应用更新")}
          </Button>
          <Button size="sm" onClick={() => void doRollback()} disabled={busy === "rollback"}>
            <RotateCcw size={12} strokeWidth={1.7} />
            {tr("回滚")}
          </Button>
          <Button size="sm" onClick={() => void doChangelog()}>
            <FileClock size={12} strokeWidth={1.7} />
            {tr("更新记录")}
          </Button>
        </div>
        {change && (
          <div className="mt-2">
            <div className="mb-1 flex items-center gap-2 text-[9.5px] text-tx3">
              <span>{tr("当前")} {change.current || "—"}</span>
              <span className="flex-1" />
              <span>{tr("{0}读取", fmtRelative(change.at / 1000))}</span>
            </div>
            <pre className="max-h-[220px] overflow-auto rounded-md border border-line bg-bg p-2 font-mono text-[9.5px] leading-relaxed whitespace-pre-wrap text-tx2">
              {change.text}
            </pre>
          </div>
        )}
      </section>

      <div className="grid items-start gap-2.5 lg:grid-cols-2">
        <RuntimeCard
          title="Camoufox"
          status={cf}
          loading={loading}
          onInstall={() => void runRuntime("camoufox", "install")}
          onRepair={() => void runRuntime("camoufox", "repair")}
        />
        <RuntimeCard
          title={tr("REA 还原环境")}
          status={rea}
          loading={loading}
          onInstall={() => void runRuntime("rea", "install")}
          onRepair={() => void runRuntime("rea", "repair")}
          onLog={() => void showReaLog()}
          log={logText ? logText.split("\n") : undefined}
        />
      </div>

      {busy === "camoufox:repair" || busy === "rea:repair" ? (
        <p className="flex items-center gap-1.5 text-[10px] text-tx3">
          <Stethoscope size={12} strokeWidth={1.7} />
          {tr("正在修复运行环境，页面会每 15 秒刷新状态。")}
        </p>
      ) : null}
      {confirmNode}
    </div>
  );
}
