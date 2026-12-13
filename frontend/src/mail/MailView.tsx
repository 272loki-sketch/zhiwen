import { tr } from "@/i18n";
import { bilingual } from "@/i18n/locale";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Inbox,
  KeyRound,
  Link2,
  Plus,
  RefreshCw,
  Server,
  Trash2,
  Upload,
} from "lucide-react";
import {
  Button,
  EmptyState,
  IconButton,
  Input,
  Panel,
  Pill,
  Segment,
  Textarea,
} from "@/components/ui/primitives";
import { Dialog, useConfirm } from "@/components/ui/Dialog";
import { toast } from "@/stores/toast";
import { fmtDay, fmtRelative, fmtTime } from "@/lib/format";
import {
  createPrimeAlias,
  deleteAccount,
  deleteMaster,
  fetchMessages,
  importAccounts,
  loadAccounts,
  loadMasters,
  loadPrimeAccounts,
  saveMaster,
  syncPrime,
  type AccountsPayload,
  type ICloudMaster,
  type MailAccountRow,
  type MailMessage,
  type PrimeAccount,
} from "./mailApi";

type MailTab = "accounts" | "icloud";
type SourceFilter = "all" | "microsoft" | "icloud";

const PAGE = 60;

function statusTone(row: MailAccountRow): { tone: "ok" | "warn" | "err"; text: string } {
  const boss = String(row.status ?? "").toLowerCase();
  if (boss === "error" || boss === "failed") return { tone: "err", text: tr("失效") };
  if (boss === "pending" || boss === "review") return { tone: "warn", text: tr("待检查") };
  if (!row.has_token) return { tone: "warn", text: tr("缺少凭据") };
  return { tone: "ok", text: tr("就绪") };
}

function MessageCard({ msg }: { msg: MailMessage }) {
  return (
    <article className="rounded-md border border-line bg-panel2 px-2.5 py-2">
      <header className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-[11.5px] font-medium text-tx" title={msg.subject}>
            {msg.subject || tr("（无主题）")}
          </div>
          <div className="mt-0.5 truncate font-mono text-[9.5px] text-tx3">
            {msg.from || tr("未知发件人")} · {msg.folder} · {fmtDay(msg.received_epoch)} {fmtTime(msg.received_epoch)}
          </div>
        </div>
        {msg.primary_code ? (
          <Pill tone="ok">
            <KeyRound size={10} strokeWidth={1.7} />
            {msg.primary_code}
          </Pill>
        ) : (
          <Pill tone="idle">{tr("无验证码")}</Pill>
        )}
      </header>
      {(msg.sanitized_body || msg.sanitized_preview) && (
        <p className="mt-1.5 line-clamp-3 text-[10.5px] leading-relaxed text-tx2">
          {msg.sanitized_body || msg.sanitized_preview}
        </p>
      )}
      {!!msg.verification_links.length && (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {msg.verification_links.slice(0, 3).map((link) => (
            <a
              key={link}
              href={link}
              target="_blank"
              rel="noreferrer noopener"
              className="inline-flex max-w-full items-center gap-1 truncate rounded border border-line px-1.5 py-0.5 font-mono text-[9.5px] text-accent hover:bg-accent/10"
            >
              <Link2 size={10} strokeWidth={1.7} />
              <span className="truncate">{link.replace(/^https?:\/\//, "").slice(0, 60)}</span>
            </a>
          ))}
        </div>
      )}
    </article>
  );
}

export function MailView() {
  const [tab, setTab] = useState<MailTab>("accounts");
  const [source, setSource] = useState<SourceFilter>("all");
  const [search, setSearch] = useState("");
  const [payload, setPayload] = useState<AccountsPayload | null>(null);
  const [masters, setMasters] = useState<ICloudMaster[]>([]);
  const [prime, setPrime] = useState<PrimeAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [offset, setOffset] = useState(0);

  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [importKind, setImportKind] = useState("auto");
  const [importMaster, setImportMaster] = useState("");
  const [importing, setImporting] = useState(false);

  const [masterOpen, setMasterOpen] = useState(false);
  const [masterForm, setMasterForm] = useState({ email: "", app_password: "", imap_host: "imap.mail.me.com", imap_port: 993 });

  const [pickEmail, setPickEmail] = useState("");
  const [messages, setMessages] = useState<MailMessage[]>([]);
  const [pickBusy, setPickBusy] = useState(false);
  const [pickError, setPickError] = useState("");
  const pickupRequest = useRef(0);
  const closePickup = useCallback(() => {
    pickupRequest.current += 1;
    setPickEmail("");
    setMessages([]);
  }, []);
  const { confirm, confirmNode } = useConfirm();

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const [accounts, masterList] = await Promise.all([
        loadAccounts({
          search,
          source: source === "all" ? "" : source,
          limit: PAGE,
          offset,
        }),
        loadMasters().catch(() => [] as ICloudMaster[]),
      ]);
      if (offset > 0 && offset >= accounts.total) {
        setOffset(Math.max(0, Math.ceil(accounts.total / PAGE) - 1) * PAGE);
        return;
      }
      setPayload(accounts);
      setMasters(masterList);
    } catch (err) {
      setError(err instanceof Error ? err.message : tr("邮箱账号读取失败"));
    } finally {
      setLoading(false);
    }
  }, [search, source, offset]);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 200);
    return () => window.clearTimeout(timer);
  }, [load]);

  useEffect(() => {
    if (tab !== "icloud" || prime.length) return;
    void loadPrimeAccounts()
      .then(setPrime)
      .catch((err: unknown) => toast(err instanceof Error ? err.message : tr("iCloud Prime 读取失败"), true));
  }, [tab, prime.length]);

  const rows = payload?.accounts ?? [];
  const counts = payload?.counts ?? { total: 0, microsoft: 0, icloud: 0 };
  const total = payload?.total ?? 0;
  const pageEnd = offset + rows.length;

  async function doImport() {
    if (!importText.trim()) {
      toast(tr("先粘贴要导入的账号"), true);
      return;
    }
    setImporting(true);
    try {
      const res = await importAccounts(importText, importKind, importMaster);
      const invalid = res.invalid_lines?.length ?? 0;
      toast(tr("已导入 {0} 个账号{1}", res.imported ?? 0, invalid ? tr("，{0} 行无法识别", invalid) : ""));
      setImportOpen(false);
      setImportText("");
      setOffset(0);
      await load();
    } catch (err) {
      toast(err instanceof Error ? err.message : tr("导入失败"), true);
    } finally {
      setImporting(false);
    }
  }

  async function doSaveMaster() {
    if (!masterForm.email.trim()) {
      toast(tr("请填写主账号邮箱"), true);
      return;
    }
    try {
      await saveMaster(masterForm);
      toast(tr("主账号已保存"));
      setMasterOpen(false);
      setMasterForm({ email: "", app_password: "", imap_host: "imap.mail.me.com", imap_port: 993 });
      await load();
    } catch (err) {
      toast(err instanceof Error ? err.message : tr("保存失败"), true);
    }
  }

  async function doDelete(row: MailAccountRow) {
    const ok = await confirm({
      title: tr("删除 {0}？", row.email),
      text: tr("账号及其凭据会从本地缓存移除，无法撤销。"),
      okText: tr("删除"),
      tone: "danger",
    });
    if (!ok) return;
    try {
      await deleteAccount(row.email);
      toast(tr("已删除"));
      await load();
    } catch (err) {
      toast(err instanceof Error ? err.message : tr("删除失败"), true);
    }
  }

  async function doDeleteMaster(email: string) {
    const ok = await confirm({
      title: tr("删除主账号 {0}？", email),
      text: tr("绑定在该主账号下的别名将失去应用专用密码，取件会失败。"),
      okText: tr("删除"),
      tone: "danger",
    });
    if (!ok) return;
    try {
      await deleteMaster(email);
      toast(tr("已删除"));
      await load();
    } catch (err) {
      toast(err instanceof Error ? err.message : tr("删除失败"), true);
    }
  }

  async function doPickup(email: string) {
    const request = ++pickupRequest.current;
    setPickEmail(email);
    setPickBusy(true);
    setPickError("");
    setMessages([]);
    try {
      const next = await fetchMessages(email, 10);
      if (request === pickupRequest.current) setMessages(next);
    } catch (err) {
      if (request === pickupRequest.current) setPickError(err instanceof Error ? err.message : tr("取件失败"));
    } finally {
      if (request === pickupRequest.current) setPickBusy(false);
    }
  }

  async function doSyncPrime(id: string) {
    try {
      const res = await syncPrime(id);
      toast(tr("已同步 {0} 个别名", res.synced ?? res.count ?? 0));
      await load();
    } catch (err) {
      toast(err instanceof Error ? err.message : tr("同步失败"), true);
    }
  }

  async function doCreateAlias(id: string) {
    try {
      const res = await createPrimeAlias(id, "jinghong");
      toast(res.alias || res.email ? tr("已创建 {0}", res.alias ?? res.email) : tr("已创建别名"));
    } catch (err) {
      toast(err instanceof Error ? err.message : tr("创建失败"), true);
    }
  }

  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <div className="mx-auto flex w-full max-w-[1180px] flex-col gap-3 px-5 py-4">
        <header className="flex flex-wrap items-end gap-3">
          <div>
            <h2 className="text-[17px] font-semibold tracking-tight">{tr("邮箱管理")}</h2>
            <p className="mt-0.5 text-[11px] text-tx3">
              {tr("Microsoft Graph 与 iCloud / Prime 双引擎取件，验证码自动提取。")}
            </p>
          </div>
          <span className="flex-1" />
          <div className="flex flex-wrap items-center gap-1.5">
            <Button size="sm" onClick={() => setImportOpen(true)}>
              <Upload size={13} strokeWidth={1.7} />
              {tr("导入账号")}
            </Button>
            <Button size="sm" onClick={() => setMasterOpen(true)}>
              <Server size={13} strokeWidth={1.7} />
              {tr("添加 iCloud 主账号")}
            </Button>
            <Button size="sm" onClick={() => void load()} disabled={loading}>
              <RefreshCw size={13} strokeWidth={1.7} className={loading ? "animate-spin" : undefined} />
              {tr("刷新")}
            </Button>
          </div>
        </header>

        <div className="flex flex-wrap items-center gap-2">
          <Segment
            value={tab}
            onChange={(v) => setTab(v)}
            options={[
              { value: "accounts", label: tr("账号池") },
              { value: "icloud", label: tr("iCloud 主账号") },
            ]}
          />
          <span className="flex-1" />
          <span className="font-mono text-[10px] text-tx3">
            microsoft {counts.microsoft} · icloud {counts.icloud} {tr("· 共")} {counts.total}
          </span>
        </div>

        {error && (
          <p role="alert" className="rounded-md border border-danger/25 bg-danger/10 px-2.5 py-2 text-[11px] text-danger">
            {error}
          </p>
        )}

        {tab === "accounts" && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Segment
                value={source}
                onChange={(v) => {
                  setSource(v);
                  setOffset(0);
                }}
                options={[
                  { value: "all", label: tr("全部") },
                  { value: "microsoft", label: "Microsoft" },
                  { value: "icloud", label: "iCloud" },
                ]}
              />
              <Input
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  setOffset(0);
                }}
                placeholder={tr("搜索邮箱 / 标签 / 主账号…")}
                className="max-w-[260px]"
                aria-label={tr("搜索邮箱账号")}
              />
            </div>

            <p className="text-[10px] text-tx3 min-[720px]:hidden">{tr("左右滑动查看邮箱状态和操作")}</p>
            <div className="overflow-auto rounded-[9px] border border-line bg-panel">
              <table className="w-full min-w-[720px] table-fixed border-collapse text-left">
                <thead>
                  <tr>
                    {[
                      [tr("邮箱 / 标签"), "34%"],
                      [tr("类型"), "10%"],
                      [tr("状态"), "10%"],
                      [tr("主账号"), "20%"],
                      [tr("同步"), "11%"],
                      ["", "15%"],
                    ].map(([label, w]) => (
                      <th
                        key={label}
                        style={{ width: w }}
                        className="h-8 border-b border-line bg-accent/5 px-2.5 text-[9.5px] font-semibold tracking-wide text-tx3"
                      >
                        {label}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => {
                    const st = statusTone(row);
                    return (
                      <tr key={row.email} className="border-b border-line last:border-0 hover:bg-accent/6">
                        <td className="px-2.5 py-2">
                          <div className="truncate font-mono text-[10.5px] text-tx" title={row.email}>
                            {row.email}
                          </div>
                          {row.label && <div className="truncate text-[9.5px] text-tx3">{row.label}</div>}
                        </td>
                        <td className="px-2.5 py-2">
                          <Pill tone="idle">{row.kind || row.source || "—"}</Pill>
                        </td>
                        <td className="px-2.5 py-2">
                          <Pill tone={st.tone}>{st.text}</Pill>
                          {row.last_error && (
                            <div className="mt-1 truncate text-[9px] text-danger" title={row.last_error}>
                              {row.last_error}
                            </div>
                          )}
                        </td>
                        <td className="truncate px-2.5 py-2 font-mono text-[10px] text-tx3" title={row.master_email}>
                          {row.master_email || "—"}
                        </td>
                        <td className="px-2.5 py-2 font-mono text-[10px] text-tx3">
                          {row.synced_at ? fmtRelative(row.synced_at) : "—"}
                        </td>
                        <td className="px-2.5 py-2">
                          <div className="flex justify-end gap-0.5">
                            <IconButton label={tr("取件 {0}", row.email)} onClick={() => void doPickup(row.email)}>
                              <Inbox size={13} strokeWidth={1.7} />
                            </IconButton>
                            <IconButton
                              label={tr("删除 {0}", row.email)}
                              onClick={() => void doDelete(row)}
                              className="hover:bg-danger/12 hover:text-danger"
                            >
                              <Trash2 size={13} strokeWidth={1.7} />
                            </IconButton>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {!rows.length && (
                    <tr>
                      <td colSpan={6}>
                        {loading ? (
                          <div className="py-8 text-center text-[11px] text-tx3">{tr("正在读取账号池…")}</div>
                        ) : (
                          <EmptyState
                            title={search || source !== "all" ? tr("没有匹配的账号") : tr("账号池为空")}
                            desc={tr("导入 Microsoft OAuth2 记录或 iCloud 隐藏邮箱后即可取件。")}
                          >
                            <Button size="sm" onClick={() => setImportOpen(true)}>
                              {tr("导入账号")}
                            </Button>
                          </EmptyState>
                        )}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
              <div className="flex flex-wrap items-center gap-2 px-2.5 py-2 text-[9.5px] text-tx3">
                <span>
                  {total ? tr("第 {0} / {1} 页 · {2}–{3} / {4}", Math.floor(offset / PAGE) + 1, Math.ceil(total / PAGE), offset + 1, pageEnd, total) : tr("共 0 条")}
                </span>
                <span className="flex-1" />
                <Button size="sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
                  {tr("上一页")}
                </Button>
                <Button size="sm" disabled={pageEnd >= total} onClick={() => setOffset(offset + PAGE)}>
                  {tr("下一页")}
                </Button>
              </div>
            </div>
          </>
        )}

        {tab === "icloud" && (
          <div className="grid items-start gap-2.5 lg:grid-cols-2">
            <Panel title={tr("iCloud 主账号")} extra={tr("{0} 个", masters.length)}>
              {masters.length ? (
                masters.map((m) => (
                  <div key={m.email} className="flex items-center gap-2 border-b border-line py-1.5 last:border-0">
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-mono text-[10.5px] text-tx">{m.email}</div>
                      <div className="text-[9.5px] text-tx3">
                        {m.imap_host || "imap.mail.me.com"}:{m.imap_port ?? 993} ·{" "}
                        {m.has_app_password ? tr("已配置专用密码") : tr("缺少专用密码")}
                      </div>
                    </div>
                    <Pill tone={m.has_app_password ? "ok" : "warn"}>
                      {m.has_app_password ? tr("就绪") : tr("待补全")}
                    </Pill>
                    <IconButton
                      label={tr("删除主账号 {0}", m.email)}
                      onClick={() => void doDeleteMaster(m.email)}
                      className="hover:bg-danger/12 hover:text-danger"
                    >
                      <Trash2 size={13} strokeWidth={1.7} />
                    </IconButton>
                  </div>
                ))
              ) : (
                <EmptyState title={tr("尚未配置主账号")} desc={tr("添加 Apple 应用专用密码后可读取其名下所有隐藏邮箱别名。")}>
                  <Button size="sm" onClick={() => setMasterOpen(true)}>
                    <Plus size={13} strokeWidth={1.7} />
                    {tr("添加主账号")}
                  </Button>
                </EmptyState>
              )}
            </Panel>

            <Panel title={tr("iCloud Prime 账号")} extra={tr("{0} 个", prime.length)}>
              {prime.length ? (
                prime.map((p) => (
                  <div key={p.id} className="flex items-center gap-2 border-b border-line py-1.5 last:border-0">
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[11px] text-tx">{p.name || p.email || p.id}</div>
                      <div className="truncate font-mono text-[9.5px] text-tx3">{p.email}</div>
                    </div>
                    <Pill tone={p.has_cookies ? "ok" : "warn"}>{p.has_cookies ? tr("已登录") : tr("无 Cookie")}</Pill>
                    <Button size="sm" onClick={() => void doSyncPrime(p.id)}>
                      {tr("同步")}
                    </Button>
                    <Button size="sm" onClick={() => void doCreateAlias(p.id)}>
                      {tr("建别名")}
                    </Button>
                  </div>
                ))
              ) : (
                <div className="py-3 text-[10.5px] text-tx3">
                  {tr("未检测到 Prime 账号。该能力依赖外部 iCloud Prime 服务，未部署时此项为空属正常。")}
                </div>
              )}
              {!!prime.length && (
                <p className="mt-2 text-[9.5px] text-tx3">{tr("同步会把别名写入账号池，可在「账号池」中取件。")}</p>
              )}
            </Panel>
          </div>
        )}
      </div>

      <Dialog
        open={Boolean(pickEmail)}
        onClose={closePickup}
        title={tr("取件 {0}", pickEmail)}
        description={tr("收件箱 + 垃圾箱，最近 10 封")}
        width={520}
        footer={
          <>
            {pickError && !pickBusy && (
              <Button size="sm" onClick={() => void doPickup(pickEmail)}>
                <RefreshCw size={12} strokeWidth={1.7} />
                {tr("重试")}
              </Button>
            )}
            <Button size="sm" onClick={closePickup}>{bilingual("关闭", "Close")}</Button>
          </>
        }
      >
        <div className="mt-3 flex max-h-[55dvh] flex-col gap-2 overflow-y-auto" aria-busy={pickBusy}>
          {pickBusy ? (
            <p role="status" className="py-6 text-center text-[11px] text-tx3">{tr("正在连接邮箱服务…")}</p>
          ) : pickError ? (
            <p role="alert" className="break-words py-3 text-[11px] text-danger">{pickError}</p>
          ) : messages.length ? (
            messages.map((msg) => <MessageCard key={`${msg.folder}:${msg.id}`} msg={msg} />)
          ) : (
            <EmptyState title={tr("没有读到邮件")} desc={tr("收件箱与垃圾箱中暂无最近邮件。")} />
          )}
        </div>
      </Dialog>

      <Dialog
        open={importOpen}
        onClose={() => setImportOpen(false)}
        title={tr("导入邮箱账号")}
        description={tr("每行一条。支持 Microsoft 4 段 / 3 段、iCloud Pickup URL、iCloud IMAP，以及 Maildesk JSON 数组。")}
        width={520}
        footer={
          <>
            <Button size="sm" onClick={() => setImportOpen(false)}>
              {tr("取消")}
            </Button>
            <Button size="sm" variant="primary" onClick={() => void doImport()} disabled={importing}>
              {importing ? tr("导入中…") : tr("开始导入")}
            </Button>
          </>
        }
      >
        <div className="mt-3 flex flex-col gap-2">
          <Textarea
            rows={8}
            value={importText}
            onChange={(e) => setImportText(e.target.value)}
            placeholder={"email----password----client_id----refresh_token\nalias@icloud.com----https://.../api/pickup/<64hex>"}
            className="font-mono text-[10.5px]"
            aria-label={tr("导入内容")}
          />
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[10px] text-tx3">{tr("默认类型")}</span>
            <Segment
              value={importKind}
              onChange={setImportKind}
              options={[
                { value: "auto", label: tr("自动") },
                { value: "microsoft", label: "Microsoft" },
                { value: "icloud", label: "iCloud" },
              ]}
            />
            {!!masters.length && (
              <select
                value={importMaster}
                onChange={(e) => setImportMaster(e.target.value)}
                aria-label={tr("绑定 iCloud 主账号")}
                className="h-[26px] rounded-md border border-line-strong bg-bg px-2 text-[11px] text-tx2"
              >
                <option value="">{tr("不绑定主账号")}</option>
                {masters.map((m) => (
                  <option key={m.email} value={m.email}>
                    {m.email}
                  </option>
                ))}
              </select>
            )}
          </div>
        </div>
      </Dialog>

      <Dialog
        open={masterOpen}
        onClose={() => setMasterOpen(false)}
        title={tr("添加 iCloud 主账号")}
        description={tr("使用 Apple 应用专用密码，可在 appleid.apple.com 生成。密码只保存在本机密文中。")}
        footer={
          <>
            <Button size="sm" onClick={() => setMasterOpen(false)}>
              {tr("取消")}
            </Button>
            <Button size="sm" variant="primary" onClick={() => void doSaveMaster()}>
              {tr("保存")}
            </Button>
          </>
        }
      >
        <div className="mt-3 flex flex-col gap-2">
          <label className="flex flex-col gap-1 text-[10px] text-tx3">
            {tr("主账号邮箱")}
            <Input
              value={masterForm.email}
              onChange={(e) => setMasterForm({ ...masterForm, email: e.target.value })}
              placeholder="you@icloud.com"
            />
          </label>
          <label className="flex flex-col gap-1 text-[10px] text-tx3">
            {tr("应用专用密码")}
            <Input
              type="password"
              value={masterForm.app_password}
              onChange={(e) => setMasterForm({ ...masterForm, app_password: e.target.value })}
              placeholder="abcd-efgh-ijkl-mnop"
            />
          </label>
          <div className="flex gap-2">
            <label className="flex flex-1 flex-col gap-1 text-[10px] text-tx3">
              {tr("IMAP 主机")}
              <Input
                value={masterForm.imap_host}
                onChange={(e) => setMasterForm({ ...masterForm, imap_host: e.target.value })}
              />
            </label>
            <label className="flex w-[90px] flex-col gap-1 text-[10px] text-tx3">
              {tr("端口")}
              <Input
                type="number"
                value={masterForm.imap_port}
                onChange={(e) => setMasterForm({ ...masterForm, imap_port: Number(e.target.value) || 993 })}
              />
            </label>
          </div>
        </div>
      </Dialog>

      {confirmNode}
    </div>
  );
}
