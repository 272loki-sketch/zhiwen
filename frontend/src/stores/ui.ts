import { create } from "zustand";
import { useAttachments } from "./attachments";

export type ViewName =
  | "home" | "chat" | "space" | "vault" | "docs" | "review" | "mail" | "settings";

const THEME_KEY = "awb.theme";
const MOTION_KEY = "jh.motion";

export type MotionMode = "auto" | "reduced";

interface UiState {
  view: ViewName;
  theme: "dark" | "light";
  motion: MotionMode;
  sidebarOpen: boolean;
  mobileSidebarOpen: boolean;
  mobileInspectorOpen: boolean;
  sidebarWidth: number;
  inspectorOpen: boolean;
  stageOpen: boolean;
  paletteOpen: boolean;
  banner: string | null;
  activeRunId: string;
  draftFolderId: string;
  draftRevision: number;
  panes: { id: string; runId: string; draftRevision?: number }[];
  findPane: string;
  setFindPane: (id: string) => void;
  focusedTool: { runId: string; callId: string; seq: number } | null;
  focusToolCall: (runId: string, callId: string) => void;
  focusedDocId: string;
  focusedVault: { id: string; site?: string; query?: string } | null;
  openDocument: (docId: string) => void;
  openVaultEntry: (entry: { id: string; site?: string; label?: string }) => void;
  clearFocusedDoc: () => void;
  clearFocusedVault: () => void;
  settingsTab: "providers" | "proxies" | "runtimes" | "account";
  setView: (v: ViewName) => void;
  toggleTheme: () => void;
  setMotion: (m: MotionMode) => void;
  toggleSidebar: () => void;
  setMobileSidebarOpen: (open: boolean) => void;
  setMobileInspectorOpen: (open: boolean) => void;
  setSidebarWidth: (px: number) => void;
  toggleInspector: () => void;
  setStageOpen: (open: boolean) => void;
  setPaletteOpen: (open: boolean) => void;
  setBanner: (text: string | null) => void;
  openRun: (runId: string, folderId?: string) => void;
  addPane: (runId?: string) => void;
  closePane: (id: string) => void;
  setPaneRun: (id: string, runId: string) => void;
  setSettingsTab: (tab: UiState["settingsTab"]) => void;
}

function readTheme(): "dark" | "light" {
  try {
    const t = localStorage.getItem(THEME_KEY);
    if (t === "light" || t === "dark") return t;
  } catch {
    /* ignore */
  }
  return "dark";
}

function readMotion(): MotionMode {
  try {
    return localStorage.getItem(MOTION_KEY) === "reduced" ? "reduced" : "auto";
  } catch {
    return "auto";
  }
}

function applyTheme(theme: "dark" | "light") {
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    /* ignore */
  }
}

function applyMotion(mode: MotionMode) {
  document.documentElement.dataset.motion = mode === "reduced" ? "reduced" : "";
  try {
    localStorage.setItem(MOTION_KEY, mode);
  } catch {
    /* ignore */
  }
}

applyTheme(readTheme());
applyMotion(readMotion());

export const MAX_PANES = 6;
let nextPaneId = 0;

export const useUi = create<UiState>((set, get) => ({
  view: "chat",
  theme: readTheme(),
  motion: readMotion(),
  sidebarOpen: true,
  mobileSidebarOpen: false,
  mobileInspectorOpen: false,
  sidebarWidth: 264,
  inspectorOpen: true,
  stageOpen: false,
  paletteOpen: false,
  banner: null,
  activeRunId: "",
  draftFolderId: "",
  draftRevision: 0,
  panes: [],
  findPane: "",
  setFindPane: (findPane) => set({ findPane }),
  focusedTool: null,
  focusToolCall: (runId, callId) => {
    if (!callId) return;
    const isCompact = typeof window !== "undefined" && window.matchMedia("(max-width: 1180px)").matches;
    set((state) => ({
      activeRunId: runId || state.activeRunId,
      view: "chat",
      stageOpen: false,
      inspectorOpen: isCompact ? state.inspectorOpen : true,
      mobileInspectorOpen: isCompact ? true : state.mobileInspectorOpen,
      focusedTool: { runId: runId || state.activeRunId, callId, seq: (state.focusedTool?.seq ?? 0) + 1 },
    }));
    window.dispatchEvent(new CustomEvent("jh:focus-tool", { detail: { runId, callId } }));
  },
  focusedDocId: "",
  focusedVault: null,
  openDocument: (docId) => {
    const id = (docId || "").trim();
    set({
      view: "docs",
      focusedDocId: id,
      mobileSidebarOpen: false,
      mobileInspectorOpen: false,
      stageOpen: false,
      findPane: "",
    });
  },
  openVaultEntry: (entry) => {
    const id = (entry?.id || "").trim();
    set({
      view: "vault",
      focusedVault: id
        ? { id, site: (entry.site || "").trim() || undefined, query: (entry.label || "").trim() || undefined }
        : null,
      mobileSidebarOpen: false,
      mobileInspectorOpen: false,
      stageOpen: false,
      findPane: "",
    });
  },
  clearFocusedDoc: () => set({ focusedDocId: "" }),
  clearFocusedVault: () => set({ focusedVault: null }),
  settingsTab: "providers",
  setView: (view) => set({ view, mobileSidebarOpen: false, mobileInspectorOpen: false, stageOpen: false, findPane: "" }),
  toggleTheme: () => {
    const theme = get().theme === "dark" ? "light" : "dark";
    applyTheme(theme);
    set({ theme });
  },
  setMotion: (motion) => {
    applyMotion(motion);
    set({ motion });
  },
  toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
  setMobileSidebarOpen: (mobileSidebarOpen) => set({ mobileSidebarOpen }),
  setMobileInspectorOpen: (mobileInspectorOpen) => set({ mobileInspectorOpen }),
  setSidebarWidth: (px) => set({ sidebarWidth: Math.min(420, Math.max(208, px)) }),
  toggleInspector: () => set((s) => ({ inspectorOpen: !s.inspectorOpen })),
  setStageOpen: (stageOpen) => set({ stageOpen, view: "chat", mobileInspectorOpen: false, mobileSidebarOpen: false, findPane: "" }),
  setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
  setBanner: (banner) => set({ banner }),
  openRun: (activeRunId, folderId = "") => {
    if (!activeRunId) useAttachments.getState().clearPrefix("draft:main:");
    set((state) => ({
      activeRunId,
      draftFolderId: activeRunId ? "" : folderId,
      draftRevision: state.draftRevision + 1,
      view: "chat",
      findPane: "",
      mobileSidebarOpen: false,
      mobileInspectorOpen: false,
    }));
  },
  addPane: (runId = "") =>
    set((state) => state.panes.length + 1 >= MAX_PANES ? state : {
      panes: [...state.panes, { id: `pane-${++nextPaneId}`, runId, draftRevision: 1 }],
    }),
  closePane: (id) => {
    useAttachments.getState().clearPrefix(`draft:${id}:`);
    set((state) => ({
      panes: state.panes.filter((pane) => pane.id !== id),
      findPane: state.findPane === id ? "" : state.findPane,
    }));
  },
  setPaneRun: (id, runId) => {
    useAttachments.getState().clearPrefix(`draft:${id}:`);
    set((state) => ({
      panes: state.panes.map((pane) =>
        pane.id === id ? { id, runId, draftRevision: (pane.draftRevision ?? 1) + 1 } : pane
      ),
    }));
  },
  setSettingsTab: (settingsTab) => set({ settingsTab }),
}));

document.documentElement.dataset.view = useUi.getState().view;
useUi.subscribe((state, previous) => {
  if (state.view !== previous.view) document.documentElement.dataset.view = state.view;
});
