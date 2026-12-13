import { tr } from "@/i18n";
import { create } from "zustand";
import { post } from "@/lib/api";

const CHECK_KEY = "jh.updateResult";
const CHECK_TTL = 10 * 60 * 1000;

interface CachedResult {
  at: number;
  available: boolean;
  latest: string;
}

function readCache(): CachedResult | null {
  try {
    const raw = localStorage.getItem(CHECK_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CachedResult;
    if (!parsed || typeof parsed.at !== "number") return null;
    return parsed;
  } catch {
    return null;
  }
}

function writeCache(value: CachedResult) {
  try {
    localStorage.setItem(CHECK_KEY, JSON.stringify(value));
  } catch {
    /* 隐私模式下写不进去就退化为每次请求 */
  }
}

interface UpdateState {
  ready: boolean;
  latest: string;
  available: boolean;
  error: string;
  /** 强制检查（用户点「检查更新」），会跳过本地节流。 */
  check: (force?: boolean) => Promise<void>;
  /** 从联合检查结果同步状态，避免重复打 GitHub API。 */
  sync: (latest: string, available: boolean, error?: string) => void;
  /** 进入应用时调用一次：10 分钟内不重复打 GitHub。 */
  checkIfStale: () => Promise<void>;
}

export const useUpdate = create<UpdateState>((set, get) => ({
  ready: false,
  latest: "",
  available: false,
  error: "",

  check: async (force = false) => {
    if (!force) {
      const cached = readCache();
      if (cached && Date.now() - cached.at < CHECK_TTL) {
        set({ ready: true, latest: cached.latest, available: cached.available });
        return;
      }
    }
    try {
      const data = await post<{ latest_version?: string; update_available?: boolean; error?: string }>(
        "/api/system/app/check-update"
      );
      const result = {
        at: Date.now(),
        latest: String(data.latest_version ?? ""),
        available: Boolean(data.update_available),
      };
      writeCache(result);
      set({ ready: true, latest: result.latest, available: result.available, error: String(data.error ?? "") });
    } catch (err) {
      // 离线或未配置仓库时静默失败：不显示红点，也不打扰用户。
      set({
        ready: true,
        available: false,
        error: err instanceof Error ? err.message : tr("检查更新失败"),
      });
    }
  },

  sync: (latest, available, error = "") => {
    const result = { at: Date.now(), latest, available };
    writeCache(result);
    set({ ready: true, latest, available, error });
  },

  checkIfStale: async () => {
    if (get().ready) return;
    await get().check(false);
  },
}));
