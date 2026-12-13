import { del, get, listOf, post } from "@/lib/api";

export interface MailAccountRow {
  email: string;
  source: string;
  kind: string;
  label?: string;
  master_email?: string;
  status?: string;
  last_error?: string;
  has_token?: number | boolean;
  synced_at?: number;
  last_checked_at?: number;
}

export interface ICloudMaster {
  email: string;
  imap_host?: string;
  imap_port?: number;
  has_app_password?: boolean;
  updated_at?: number;
}

export interface PrimeAccount {
  id: string;
  name: string;
  email: string;
  has_cookies: boolean;
  has_app_password: boolean;
}

export interface MailMessage {
  id: string;
  folder: string;
  subject: string;
  from: string;
  received_at: string;
  received_epoch: number;
  otp_codes: string[];
  primary_code: string;
  verification_links: string[];
  primary_link: string;
  sanitized_preview: string;
  sanitized_body?: string;
}

export interface AccountsPayload {
  total: number;
  counts: { total: number; microsoft: number; icloud: number };
  icloud_masters: ICloudMaster[];
  accounts: MailAccountRow[];
}

export function loadAccounts(params: { search?: string; source?: string; limit?: number; offset?: number }) {
  const qs = new URLSearchParams();
  if (params.search) qs.set("search", params.search);
  if (params.source) qs.set("source", params.source);
  qs.set("limit", String(params.limit ?? 200));
  qs.set("offset", String(params.offset ?? 0));
  return get<AccountsPayload>(`/api/mail/accounts?${qs.toString()}`);
}

export function importAccounts(rawText: string, defaultKind: string, icloudMasterEmail: string) {
  return post<{ imported?: number; invalid_lines?: string[] }>("/api/mail/import", {
    raw_text: rawText,
    default_kind: defaultKind,
    icloud_master_email: icloudMasterEmail,
  });
}

export function deleteAccount(email: string) {
  return del<{ deleted: boolean }>(`/api/mail/accounts/${encodeURIComponent(email)}`);
}

export async function loadMasters(): Promise<ICloudMaster[]> {
  const data = await get<unknown>("/api/mail/icloud/masters");
  return listOf<ICloudMaster>(data, ["masters"]);
}

export function saveMaster(payload: { email: string; app_password: string; imap_host: string; imap_port: number }) {
  return post<{ master: ICloudMaster }>("/api/mail/icloud/masters", payload);
}

export function deleteMaster(email: string) {
  return del<{ deleted: boolean }>(`/api/mail/icloud/masters/${encodeURIComponent(email)}`);
}

export async function loadPrimeAccounts(): Promise<PrimeAccount[]> {
  const data = await get<unknown>("/api/mail/icloud/prime/accounts");
  return listOf<PrimeAccount>(data, ["accounts"]);
}

export function syncPrime(accountId: string) {
  return post<{ synced?: number; count?: number }>("/api/mail/icloud/prime/sync", { account_id: accountId });
}

export function createPrimeAlias(accountId: string, label: string) {
  return post<{ alias?: string; email?: string }>("/api/mail/icloud/prime/create", {
    account_id: accountId,
    label,
  });
}

export async function fetchMessages(email: string, top = 10): Promise<MailMessage[]> {
  const data = await post<unknown>("/api/mail/messages", {
    email,
    top,
    subject_keyword: "",
    sender_keyword: "",
    include_sanitized_body: true,
  });
  return listOf<MailMessage>(data, ["messages"]);
}
