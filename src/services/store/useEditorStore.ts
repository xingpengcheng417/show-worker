import { create } from 'zustand';
import { applyLineEnding, normalizeToLf } from '@/core/markdown/eol';
import { combineFrontmatter, extractFrontmatter } from '@/core/markdown/frontmatter';
import {
  computeDocumentStats,
  extractOutline,
  extractRichBlocks,
} from '@/core/markdown/outline';
import { detectPlatform } from '@/core/shortcuts/keymap';
import type {
  AppSettings,
  DocumentSession,
  FileNode,
  LocalMachineState,
  OutlineNode,
  PlatformKind,
  RecoverySnapshot,
  RichBlockItem,
  SearchHit,
  ThemeId,
  UpdateInfo,
  UpdateProgress,
  UpdateStatus,
  ViewMode,
  Workspace,
  WorkspaceFsChangeBatch,
} from '@/core/models';
import { isTauriRuntime, storageAdapter } from '@/services/platform';
import {
  clearRecoverySnapshot,
  getRecoverySnapshot,
  saveRecoverySnapshot,
} from '@/services/recovery/snapshotStore';
import {
  checkAppUpdate,
  downloadAndInstallRelease,
  getAppVersion,
  installAppUpdate,
  openExternalUpdateUrl,
  shouldPromptUpdate,
} from '@/services/updater/updateService';
import type { Update } from '@tauri-apps/plugin-updater';

const SETTINGS_KEY = 'showworker:app-settings:v1';
const MACHINE_KEY = 'showworker:machine-state:v1';

const DEFAULT_SETTINGS: AppSettings = {
  theme: 'paper-light',
  fontSizePx: 15,
  lineHeight: 1.75,
  contentMaxWidthPx: 800,
  defaultEol: 'LF',
  autoSaveEnabled: true,
  autoSaveDelayMs: 1500,
  focusModeDefault: false,
  typewriterModeDefault: false,
  spellcheckEnabled: false,
  autoCheckUpdates: true,
  assetPolicy: {
    strategy: 'relative_assets',
    namingRule: 'timestamp_uuid',
    forcePosixPath: true,
    encodeWhitespace: false,
    maxPasteWidthPx: 0,
  },
  keybindings: {
    toggleSource: 'Mod+/',
    save: 'Mod+S',
    toggleSidebar: 'Mod+\\',
    searchWorkspace: 'Mod+Shift+F',
  },
};

const DEFAULT_MACHINE_STATE: LocalMachineState = {
  windowBounds: { x: 100, y: 80, width: 1200, height: 780, maximized: false },
  sidebarVisible: true,
  sidebarWidthPx: 264,
  activeSidebarTab: 'files',
  openDocUris: [],
  recentItems: [],
};

function loadJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? { ...fallback, ...(JSON.parse(raw) as Partial<T>) } : fallback;
  } catch {
    return fallback;
  }
}

function makeDocId(uri: string): string {
  let hash = 0;
  for (let i = 0; i < uri.length; i += 1) {
    hash = (hash * 31 + uri.charCodeAt(i)) | 0;
  }
  return `doc_${Math.abs(hash).toString(36)}`;
}

function sameUri(a: string, b: string, platform: PlatformKind): boolean {
  const normA = a.replace(/\\/g, '/');
  const normB = b.replace(/\\/g, '/');
  if (platform === 'windows') {
    return normA.toLowerCase() === normB.toLowerCase();
  }
  return normA === normB;
}

let snapshotTimer: ReturnType<typeof setTimeout> | null = null;
let autoSaveTimer: ReturnType<typeof setTimeout> | null = null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let pendingUpdateHandle: Update | null = null;

export interface EditorState {
  platform: PlatformKind;
  workspace: Workspace | null;
  tree: FileNode[];
  openTabs: DocumentSession[];
  session: DocumentSession | null;
  splitSession: DocumentSession | null;
  outline: OutlineNode[];
  richBlocks: RichBlockItem[];
  searchQuery: string;
  searchResults: SearchHit[];
  settings: AppSettings;
  machineState: LocalMachineState;
  focusMode: boolean;
  typewriterMode: boolean;
  slashMenuOpen: boolean;
  pendingScrollLine: number | null;
  pendingRecovery: RecoverySnapshot | null;
  toastMessage: string | null;
  isBootstrapped: boolean;
  appVersion: string;
  updateStatus: UpdateStatus;
  availableUpdate: UpdateInfo | null;
  updateProgress: UpdateProgress;
  updateError: string | null;
  updateModalOpen: boolean;
  updateBannerDismissed: boolean;

  bootstrap: () => Promise<void>;
  openWorkspace: () => Promise<void>;
  openExternalFile: (filePath: string) => Promise<void>;
  refreshTree: () => Promise<void>;
  openDocument: (
    uri: string,
    targetLine?: number,
    options?: { forceReload?: boolean },
  ) => Promise<void>;
  closeTab: (uri: string) => Promise<void>;
  closeOtherTabs: (keepUri: string) => Promise<void>;
  openInSplitView: (uri?: string) => Promise<void>;
  closeSplitView: () => void;
  swapSplitPanes: () => void;
  updateSplitBodyContent: (bodyMarkdown: string) => void;
  updateSplitFullContent: (fullMarkdown: string) => void;
  updateBodyContent: (bodyMarkdown: string) => void;
  updateFullContent: (fullMarkdown: string) => void;
  updateFrontmatter: (frontmatterRaw: string) => void;
  saveDocument: (force?: boolean) => Promise<void>;
  createDocument: (fileName: string) => Promise<void>;
  renameNode: (uri: string, newName: string) => Promise<void>;
  deleteNode: (uri: string) => Promise<void>;
  toggleViewMode: (target?: ViewMode) => void;
  toggleEol: () => void;
  toggleSidebar: (visible?: boolean) => void;
  setSidebarTab: (tab: LocalMachineState['activeSidebarTab']) => void;
  setTheme: (theme: ThemeId) => void;
  toggleFocusMode: () => void;
  toggleTypewriterMode: () => void;
  setSlashMenuOpen: (open: boolean) => void;
  requestScrollToLine: (line: number | null) => void;
  searchWorkspace: (query: string) => Promise<void>;
  saveImageAsset: (fileName: string, base64Data: string) => Promise<string | null>;
  exportHtml: (renderedHtml: string) => Promise<void>;
  applyRecoverySnapshot: () => void;
  dismissRecoverySnapshot: () => void;
  resolveExternalConflict: (action: 'reload' | 'keep') => Promise<void>;
  handleWorkspaceFsChange: (batch: WorkspaceFsChangeBatch) => Promise<void>;
  notify: (message: string) => void;
  checkForUpdates: (options?: { silent?: boolean }) => Promise<void>;
  installAvailableUpdate: () => Promise<void>;
  skipAvailableUpdate: () => void;
  setUpdateModalOpen: (open: boolean) => void;
  dismissUpdateBanner: () => void;
  toggleAutoCheckUpdates: () => void;
}

export const useEditorStore = create<EditorState>((set, get) => ({
  platform: detectPlatform(),
  workspace: null,
  tree: [],
  openTabs: [],
  session: null,
  splitSession: null,
  outline: [],
  richBlocks: [],
  searchQuery: '',
  searchResults: [],
  settings: loadJson(SETTINGS_KEY, DEFAULT_SETTINGS),
  machineState: loadJson(MACHINE_KEY, DEFAULT_MACHINE_STATE),
  focusMode: false,
  typewriterMode: false,
  slashMenuOpen: false,
  pendingScrollLine: null,
  pendingRecovery: null,
  toastMessage: null,
  isBootstrapped: false,
  appVersion: '0.1.0',
  updateStatus: 'idle',
  availableUpdate: null,
  updateProgress: { downloadedBytes: 0, percent: 0 },
  updateError: null,
  updateModalOpen: false,
  updateBannerDismissed: false,

  notify(message: string) {
    set({ toastMessage: message });
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      set({ toastMessage: null });
    }, 2400);
  },

  async bootstrap() {
    if (get().isBootstrapped) return;
    const platform = detectPlatform();
    const isPhone = platform === 'ios';
    const settings = get().settings;
    const machine = {
      ...get().machineState,
      sidebarVisible: isPhone ? false : get().machineState.sidebarVisible,
    };

    try {
      const [appVersion, pendingFile] = await Promise.all([
        getAppVersion(),
        storageAdapter.takePendingOpenFile(),
      ]);

      if (pendingFile) {
        const ctx = await storageAdapter.openFileContext(pendingFile);
        const tree = await storageAdapter.listTree(ctx.workspace.rootUri);
        set({
          platform,
          workspace: ctx.workspace,
          tree,
          machineState: machine,
          focusMode: settings.focusModeDefault,
          typewriterMode: settings.typewriterModeDefault,
          appVersion,
          isBootstrapped: true,
        });
        await get().openDocument(ctx.fileUri);
        return;
      }

      const ws = await storageAdapter.getDefaultWorkspace();
      const tree = await storageAdapter.listTree(ws.rootUri);
      set({
        platform,
        workspace: ws,
        tree,
        machineState: machine,
        focusMode: settings.focusModeDefault,
        typewriterMode: settings.typewriterModeDefault,
        appVersion,
        isBootstrapped: true,
      });

      const firstFile = findFirstMarkdown(tree);
      const savedTabUris = (machine.openDocUris || []).filter((u) => hasUri(tree, u));
      for (const tabUri of savedTabUris.slice(0, 8)) {
        if (tabUri !== machine.activeDocUri) {
          await get().openDocument(tabUri);
        }
      }
      const targetUri = machine.activeDocUri && hasUri(tree, machine.activeDocUri)
        ? machine.activeDocUri
        : savedTabUris[0] ?? firstFile?.uri;
      if (targetUri) {
        await get().openDocument(targetUri);
      }
    } catch (err) {
      set({ isBootstrapped: true });
      get().notify(`初始化工作区失败：${err instanceof Error ? err.message : String(err)}`);
    }
  },

  async openExternalFile(filePath: string) {
    try {
      const ctx = await storageAdapter.openFileContext(filePath);
      const tree = await storageAdapter.listTree(ctx.workspace.rootUri);
      set({
        workspace: ctx.workspace,
        tree,
        searchResults: [],
      });
      await get().openDocument(ctx.fileUri);
    } catch (err) {
      get().notify(`打开文件失败：${err instanceof Error ? err.message : String(err)}`);
    }
  },

  async openWorkspace() {
    try {
      const ws = await storageAdapter.openWorkspaceDialog();
      if (!ws) return;
      const tree = await storageAdapter.listTree(ws.rootUri);
      set({ workspace: ws, tree, openTabs: [], splitSession: null, searchResults: [] });
      const firstFile = findFirstMarkdown(tree);
      if (firstFile) {
        await get().openDocument(firstFile.uri);
      } else {
        set({ session: null, openTabs: [], splitSession: null, outline: [], richBlocks: [] });
      }
      get().notify(`已打开工作区：${ws.name}`);
    } catch (err) {
      get().notify(`打开工作区失败：${err instanceof Error ? err.message : String(err)}`);
    }
  },

  async refreshTree() {
    const ws = get().workspace;
    if (!ws) return;
    const tree = await storageAdapter.listTree(ws.rootUri);
    set({ tree });
  },

  async openDocument(
    uri: string,
    targetLine?: number,
    options?: { forceReload?: boolean },
  ) {
    const forceReload = options?.forceReload ?? false;
    const prev = get().session;
    if (prev && prev.isDirty && prev.uri !== uri && get().settings.autoSaveEnabled) {
      await get().saveDocument(false);
    }

    // 若已在内存标签页池中打开且未强制重载，直接零延迟秒切会话
    const existingTab = !forceReload
      ? get().openTabs.find((t) => t.uri === uri)
      : undefined;
    if (existingTab) {
      const { body } = extractFrontmatter(existingTab.currentContent);
      const nextMachine: LocalMachineState = {
        ...get().machineState,
        activeDocUri: existingTab.uri,
        openDocUris: Array.from(new Set([...get().openTabs.map((t) => t.uri), existingTab.uri])),
      };
      localStorage.setItem(MACHINE_KEY, JSON.stringify(nextMachine));
      set({
        session: existingTab,
        outline: extractOutline(body),
        richBlocks: extractRichBlocks(body),
        machineState: nextMachine,
        pendingRecovery: null,
        pendingScrollLine: targetLine ?? null,
      });
      return;
    }

    try {
      const payload = await storageAdapter.readDoc(uri);
      const { frontmatterRaw, body } = extractFrontmatter(payload.content);
      const existingPrev = get().openTabs.find((t) => t.uri === uri || t.uri === payload.uri);
      const viewMode: ViewMode = payload.isLargeFile
        ? 'source'
        : existingPrev?.viewMode ?? 'wysiwyg';

      const session: DocumentSession = {
        docId: makeDocId(payload.uri),
        uri: payload.uri,
        fileName: payload.fileName,
        diskHash: payload.diskHash,
        savedContent: payload.content,
        currentContent: payload.content,
        isDirty: false,
        syncConflict: 'none',
        eol: payload.eol,
        encoding: payload.encoding,
        frontmatterRaw,
        viewMode,
        cursorAnchor: {
          pmPos: 0,
          line: targetLine ?? 1,
          column: 1,
          blockIndex: 0,
          scrollTopRatio: 0,
        },
        stats: computeDocumentStats(body),
        lastSavedAt: Date.now(),
        isLargeFile: payload.isLargeFile,
      };

      const snapshot = getRecoverySnapshot(payload.uri);
      const pendingRecovery =
        !forceReload &&
        snapshot &&
        snapshot.baseDiskHash === payload.diskHash &&
        snapshot.draftContent !== payload.content
          ? snapshot
          : null;

      const replacedTabs = get().openTabs.some(
        (t) => sameUri(t.uri, session.uri, get().platform),
      )
        ? get().openTabs.map((t) =>
            sameUri(t.uri, session.uri, get().platform) ? session : t,
          )
        : [...get().openTabs, session];
      const nextSplit =
        get().splitSession && sameUri(get().splitSession!.uri, session.uri, get().platform)
          ? session
          : get().splitSession;
      const nextMachine: LocalMachineState = {
        ...get().machineState,
        activeDocUri: payload.uri,
        openDocUris: replacedTabs.map((t) => t.uri),
        recentItems: [
          {
            uri: payload.uri,
            name: payload.fileName,
            kind: 'file' as const,
            platformOrigin: get().workspace?.platformOrigin ?? 'desktop_path',
            lastAccessedAt: Date.now(),
          },
          ...(get().machineState.recentItems || []).filter((r) => r.uri !== payload.uri),
        ].slice(0, 20),
      };
      localStorage.setItem(MACHINE_KEY, JSON.stringify(nextMachine));

      set({
        openTabs: replacedTabs,
        session,
        splitSession: nextSplit,
        outline: extractOutline(body),
        richBlocks: extractRichBlocks(body),
        machineState: nextMachine,
        pendingRecovery,
        pendingScrollLine: targetLine ?? null,
      });

      if (payload.isLargeFile) {
        get().notify('文件超过 5 MB，已自动切换至高性能源码模式');
      }
    } catch (err) {
      get().notify(`读取文件失败：${err instanceof Error ? err.message : String(err)}`);
    }
  },

  async closeTab(uri: string) {
    const target = get().openTabs.find((t) => t.uri === uri);
    if (!target) return;
    if (target.isDirty && get().settings.autoSaveEnabled) {
      try {
        await storageAdapter.writeDocAtomic({
          uri: target.uri,
          content: target.currentContent,
          expectedHash: target.diskHash,
        });
        clearRecoverySnapshot(target.uri);
      } catch {
        // ignore save error on tab close
      }
    }

    const oldTabs = get().openTabs;
    const closedIdx = oldTabs.findIndex((t) => t.uri === uri);
    const remaining = oldTabs.filter((t) => t.uri !== uri);
    const nextSplit = get().splitSession?.uri === uri ? null : get().splitSession;

    if (remaining.length === 0) {
      const nextMachine: LocalMachineState = {
        ...get().machineState,
        activeDocUri: undefined,
        openDocUris: [],
      };
      localStorage.setItem(MACHINE_KEY, JSON.stringify(nextMachine));
      set({
        openTabs: [],
        session: null,
        splitSession: null,
        outline: [],
        richBlocks: [],
        machineState: nextMachine,
      });
      return;
    }

    const wasActive = get().session?.uri === uri;
    const nextActive = wasActive
      ? remaining[Math.min(closedIdx, remaining.length - 1)]
      : get().session!;
    const { body } = extractFrontmatter(nextActive.currentContent);
    const nextMachine: LocalMachineState = {
      ...get().machineState,
      activeDocUri: nextActive.uri,
      openDocUris: remaining.map((t) => t.uri),
    };
    localStorage.setItem(MACHINE_KEY, JSON.stringify(nextMachine));
    set({
      openTabs: remaining,
      session: nextActive,
      splitSession: nextSplit,
      outline: extractOutline(body),
      richBlocks: extractRichBlocks(body),
      machineState: nextMachine,
    });
  },

  async closeOtherTabs(keepUri: string) {
    const toClose = get().openTabs.filter((t) => t.uri !== keepUri);
    for (const tab of toClose) {
      if (tab.isDirty && get().settings.autoSaveEnabled) {
        try {
          await storageAdapter.writeDocAtomic({
            uri: tab.uri,
            content: tab.currentContent,
            expectedHash: tab.diskHash,
          });
          clearRecoverySnapshot(tab.uri);
        } catch {
          // ignore
        }
      }
    }
    const kept = get().openTabs.find((t) => t.uri === keepUri);
    if (!kept) return;
    const { body } = extractFrontmatter(kept.currentContent);
    const nextSplit = get().splitSession?.uri === keepUri ? get().splitSession : null;
    const nextMachine: LocalMachineState = {
      ...get().machineState,
      activeDocUri: kept.uri,
      openDocUris: [kept.uri],
    };
    localStorage.setItem(MACHINE_KEY, JSON.stringify(nextMachine));
    set({
      openTabs: [kept],
      session: kept,
      splitSession: nextSplit,
      outline: extractOutline(body),
      richBlocks: extractRichBlocks(body),
      machineState: nextMachine,
    });
  },

  async openInSplitView(uri?: string) {
    const targetUri =
      uri ||
      get().openTabs.find((t) => t.uri !== get().session?.uri)?.uri ||
      get().session?.uri;
    if (!targetUri) return;

    const existing = get().openTabs.find((t) => t.uri === targetUri);
    if (existing) {
      set({ splitSession: existing });
      return;
    }

    try {
      const payload = await storageAdapter.readDoc(targetUri);
      const { frontmatterRaw, body } = extractFrontmatter(payload.content);
      const viewMode: ViewMode = payload.isLargeFile ? 'source' : 'wysiwyg';
      const splitDoc: DocumentSession = {
        docId: makeDocId(payload.uri),
        uri: payload.uri,
        fileName: payload.fileName,
        diskHash: payload.diskHash,
        savedContent: payload.content,
        currentContent: payload.content,
        isDirty: false,
        syncConflict: 'none',
        eol: payload.eol,
        encoding: payload.encoding,
        frontmatterRaw,
        viewMode,
        cursorAnchor: { pmPos: 0, line: 1, column: 1, blockIndex: 0, scrollTopRatio: 0 },
        stats: computeDocumentStats(body),
        lastSavedAt: Date.now(),
        isLargeFile: payload.isLargeFile,
      };
      const nextTabs = [...get().openTabs.filter((t) => t.uri !== splitDoc.uri), splitDoc];
      set({ openTabs: nextTabs, splitSession: splitDoc });
    } catch (err) {
      get().notify(`打开分屏文档失败：${err instanceof Error ? err.message : String(err)}`);
    }
  },

  closeSplitView() {
    set({ splitSession: null });
  },

  swapSplitPanes() {
    const { session, splitSession } = get();
    if (!session || !splitSession) return;
    const { body } = extractFrontmatter(splitSession.currentContent);
    set({
      session: splitSession,
      splitSession: session,
      outline: extractOutline(body),
      richBlocks: extractRichBlocks(body),
    });
  },

  updateSplitBodyContent(bodyMarkdown: string) {
    const { splitSession, session, openTabs, settings } = get();
    if (!splitSession) return;
    const normalizedBody = normalizeToLf(bodyMarkdown);
    const full = combineFrontmatter(splitSession.frontmatterRaw, normalizedBody, splitSession.eol);
    if (full === splitSession.currentContent) return;

    const updated: DocumentSession = {
      ...splitSession,
      currentContent: full,
      isDirty: full !== splitSession.savedContent,
      stats: computeDocumentStats(normalizedBody),
    };
    const sameAsMain = session?.uri === updated.uri;
    set({
      splitSession: updated,
      session: sameAsMain ? updated : session,
      openTabs: openTabs.map((t) => (t.uri === updated.uri ? updated : t)),
      ...(sameAsMain
        ? {
            outline: extractOutline(normalizedBody),
            richBlocks: extractRichBlocks(normalizedBody),
          }
        : {}),
    });

    if (settings.autoSaveEnabled && updated.isDirty) {
      setTimeout(() => {
        const cur = get().openTabs.find((t) => t.uri === updated.uri);
        if (cur && cur.isDirty) {
          void storageAdapter
            .writeDocAtomic({
              uri: cur.uri,
              content: cur.currentContent,
              expectedHash: cur.diskHash,
            })
            .then((res) => {
              const saved: DocumentSession = {
                ...cur,
                diskHash: res.diskHash,
                savedContent: cur.currentContent,
                isDirty: false,
                lastSavedAt: res.savedAt,
              };
              set((st) => ({
                openTabs: st.openTabs.map((t) => (t.uri === saved.uri ? saved : t)),
                splitSession: st.splitSession?.uri === saved.uri ? saved : st.splitSession,
                session: st.session?.uri === saved.uri ? saved : st.session,
              }));
            })
            .catch(() => undefined);
        }
      }, settings.autoSaveDelayMs);
    }
  },

  updateSplitFullContent(fullMarkdown: string) {
    const { splitSession, session, openTabs } = get();
    if (!splitSession) return;
    const full = applyLineEnding(fullMarkdown, splitSession.eol);
    const { frontmatterRaw, body } = extractFrontmatter(full);
    const updated: DocumentSession = {
      ...splitSession,
      frontmatterRaw,
      currentContent: full,
      isDirty: full !== splitSession.savedContent,
      stats: computeDocumentStats(body),
    };
    const sameAsMain = session?.uri === updated.uri;
    set({
      splitSession: updated,
      session: sameAsMain ? updated : session,
      openTabs: openTabs.map((t) => (t.uri === updated.uri ? updated : t)),
      ...(sameAsMain
        ? {
            outline: extractOutline(body),
            richBlocks: extractRichBlocks(body),
          }
        : {}),
    });
  },

  updateBodyContent(bodyMarkdown: string) {
    const { session, settings } = get();
    if (!session) return;
    const normalizedBody = normalizeToLf(bodyMarkdown);
    const full = combineFrontmatter(session.frontmatterRaw, normalizedBody, session.eol);
    if (full === session.currentContent) return;

    const isDirty = full !== session.savedContent;
    const updated: DocumentSession = {
      ...session,
      currentContent: full,
      isDirty,
      stats: computeDocumentStats(normalizedBody),
    };

    set((state) => ({
      session: updated,
      openTabs: state.openTabs.map((t) => (t.uri === updated.uri ? updated : t)),
      splitSession:
        state.splitSession?.uri === updated.uri ? updated : state.splitSession,
      outline: extractOutline(normalizedBody),
      richBlocks: extractRichBlocks(normalizedBody),
    }));

    scheduleDraftAndAutoSave(updated, settings, () => {
      void get().saveDocument(false);
    });
  },

  updateFullContent(fullMarkdown: string) {
    const { session, settings } = get();
    if (!session) return;
    const full = applyLineEnding(fullMarkdown, session.eol);
    const { frontmatterRaw, body } = extractFrontmatter(full);
    const isDirty = full !== session.savedContent;

    const updated: DocumentSession = {
      ...session,
      frontmatterRaw,
      currentContent: full,
      isDirty,
      stats: computeDocumentStats(body),
    };

    set((state) => ({
      session: updated,
      openTabs: state.openTabs.map((t) => (t.uri === updated.uri ? updated : t)),
      splitSession:
        state.splitSession?.uri === updated.uri ? updated : state.splitSession,
      outline: extractOutline(body),
      richBlocks: extractRichBlocks(body),
    }));

    scheduleDraftAndAutoSave(updated, settings, () => {
      void get().saveDocument(false);
    });
  },

  updateFrontmatter(frontmatterRaw: string) {
    const { session, settings } = get();
    if (!session) return;
    const { body } = extractFrontmatter(session.currentContent);
    const full = combineFrontmatter(frontmatterRaw, body, session.eol);
    const isDirty = full !== session.savedContent;

    const updated: DocumentSession = {
      ...session,
      frontmatterRaw,
      currentContent: full,
      isDirty,
    };

    set((state) => ({
      session: updated,
      openTabs: state.openTabs.map((t) => (t.uri === updated.uri ? updated : t)),
      splitSession:
        state.splitSession?.uri === updated.uri ? updated : state.splitSession,
    }));
    scheduleDraftAndAutoSave(updated, settings, () => {
      void get().saveDocument(false);
    });
  },

  async saveDocument(force = true) {
    const session = get().session;
    if (!session) return;
    if (!force && !session.isDirty) return;

    try {
      const result = await storageAdapter.writeDocAtomic({
        uri: session.uri,
        content: session.currentContent,
        expectedHash: session.diskHash,
      });
      clearRecoverySnapshot(session.uri);
      set((state) => {
        const nextSaved =
          state.session && state.session.uri === session.uri
            ? {
                ...state.session,
                diskHash: result.diskHash,
                savedContent: state.session.currentContent,
                isDirty: false,
                syncConflict: 'none' as const,
                lastSavedAt: result.savedAt,
              }
            : state.session;
        return {
          session: nextSaved,
          openTabs: state.openTabs.map((t) =>
            t.uri === session.uri && nextSaved ? nextSaved : t,
          ),
          splitSession:
            state.splitSession?.uri === session.uri && nextSaved
              ? nextSaved
              : state.splitSession,
        };
      });
      if (force) {
        get().notify(`已保存：${session.fileName}`);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes('CONFLICT')) {
        set((state) => ({
          session: state.session
            ? { ...state.session, syncConflict: 'external_modified' }
            : null,
        }));
        get().notify('检测到文件在外部被修改，请先处理冲突');
      } else {
        get().notify(`保存失败：${message}`);
      }
    }
  },

  async createDocument(fileName: string) {
    const ws = get().workspace;
    if (!ws || !fileName.trim()) return;
    try {
      const created = await storageAdapter.createDoc(ws.rootUri, fileName.trim());
      await get().refreshTree();
      await get().openDocument(created.uri);
      get().notify(`已创建：${created.name}`);
    } catch (err) {
      get().notify(`新建失败：${err instanceof Error ? err.message : String(err)}`);
    }
  },

  async renameNode(uri: string, newName: string) {
    if (!newName.trim()) return;
    try {
      const renamed = await storageAdapter.renameNode(uri, newName.trim());
      set((st) => ({
        openTabs: st.openTabs.filter((t) => t.uri !== uri),
        splitSession: st.splitSession?.uri === uri ? null : st.splitSession,
      }));
      await get().refreshTree();
      if (get().session?.uri === uri) {
        await get().openDocument(renamed.uri);
      }
      get().notify(`已重命名为：${renamed.name}`);
    } catch (err) {
      get().notify(`重命名失败：${err instanceof Error ? err.message : String(err)}`);
    }
  },

  async deleteNode(uri: string) {
    try {
      await storageAdapter.deleteNode(uri);
      clearRecoverySnapshot(uri);
      await get().refreshTree();
      if (get().openTabs.some((t) => t.uri === uri)) {
        set((st) => ({
          openTabs: st.openTabs.filter((t) => t.uri !== uri),
          splitSession: st.splitSession?.uri === uri ? null : st.splitSession,
        }));
      }
      if (get().session?.uri === uri) {
        const fallbackTab = get().openTabs[0];
        if (fallbackTab) {
          await get().openDocument(fallbackTab.uri);
        } else {
          const nextFile = findFirstMarkdown(get().tree);
          if (nextFile) {
            await get().openDocument(nextFile.uri);
          } else {
            set({ session: null, outline: [], richBlocks: [] });
          }
        }
      }
      get().notify('已删除文件');
    } catch (err) {
      get().notify(`删除失败：${err instanceof Error ? err.message : String(err)}`);
    }
  },

  toggleViewMode(target?: ViewMode) {
    const session = get().session;
    if (!session) return;
    const nextMode: ViewMode =
      target ?? (session.viewMode === 'wysiwyg' ? 'source' : 'wysiwyg');
    if (nextMode === session.viewMode) return;
    const updated = { ...session, viewMode: nextMode };
    set((state) => ({
      session: updated,
      openTabs: state.openTabs.map((t) => (t.uri === updated.uri ? updated : t)),
      slashMenuOpen: false,
    }));
    get().notify(nextMode === 'source' ? '已切换至源码视图' : '已切换至所见即所得');
  },

  toggleEol() {
    const session = get().session;
    if (!session) return;
    const nextEol = session.eol === 'LF' ? 'CRLF' : 'LF';
    const nextContent = applyLineEnding(session.currentContent, nextEol);
    set({
      session: {
        ...session,
        eol: nextEol,
        currentContent: nextContent,
        isDirty: nextContent !== session.savedContent,
      },
    });
    get().notify(`换行符已切换为 ${nextEol}`);
  },

  toggleSidebar(visible?: boolean) {
    const nextVisible = visible ?? !get().machineState.sidebarVisible;
    const nextMachine = { ...get().machineState, sidebarVisible: nextVisible };
    localStorage.setItem(MACHINE_KEY, JSON.stringify(nextMachine));
    set({ machineState: nextMachine });
  },

  setSidebarTab(tab) {
    const nextMachine = {
      ...get().machineState,
      sidebarVisible: true,
      activeSidebarTab: tab,
    };
    localStorage.setItem(MACHINE_KEY, JSON.stringify(nextMachine));
    set({ machineState: nextMachine });
  },

  setTheme(theme) {
    const nextSettings = { ...get().settings, theme };
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(nextSettings));
    set({ settings: nextSettings });
  },

  toggleFocusMode() {
    const next = !get().focusMode;
    set({ focusMode: next });
    get().notify(next ? '已开启专注模式' : '已关闭专注模式');
  },

  toggleTypewriterMode() {
    const next = !get().typewriterMode;
    set({ typewriterMode: next });
    get().notify(next ? '已开启打字机模式' : '已关闭打字机模式');
  },

  setSlashMenuOpen(open) {
    set({ slashMenuOpen: open });
  },

  requestScrollToLine(line) {
    set({ pendingScrollLine: line });
  },

  async searchWorkspace(query: string) {
    set({ searchQuery: query });
    const ws = get().workspace;
    if (!ws || !query.trim()) {
      set({ searchResults: [] });
      return;
    }
    const results = await storageAdapter.searchWorkspace(ws.rootUri, query);
    set({ searchResults: results });
  },

  async saveImageAsset(fileName: string, base64Data: string) {
    const { session, settings } = get();
    if (!session) return null;
    try {
      const saved = await storageAdapter.saveImage(
        session.uri,
        session.docId,
        fileName,
        base64Data,
        settings.assetPolicy,
      );
      get().notify(`图片已保存至 ${saved.relativePath}`);
      return saved.relativePath;
    } catch (err) {
      get().notify(`图片保存失败：${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  },

  async exportHtml(renderedHtml: string) {
    const session = get().session;
    if (!session) return;
    try {
      const outPath = await storageAdapter.exportHtml(
        session.fileName,
        renderedHtml,
        'pre { background: #f3f4f6; padding: 14px; border-radius: 8px; overflow-x: auto; } table { border-collapse: collapse; width: 100%; } th, td { border: 1px solid #e5e7eb; padding: 8px 12px; } blockquote { border-left: 3px solid #2563eb; margin: 1em 0; padding: 0.4em 1em; color: #646a73; } .sw-mermaid-svg { text-align: center; margin: 16px 0; overflow-x: auto; } .sw-mermaid-svg svg { max-width: 100%; height: auto; }',
      );
      get().notify(`已导出 HTML：${outPath}`);
    } catch (err) {
      get().notify(`导出失败：${err instanceof Error ? err.message : String(err)}`);
    }
  },

  applyRecoverySnapshot() {
    const { pendingRecovery, session } = get();
    if (!pendingRecovery || !session || pendingRecovery.uri !== session.uri) return;
    get().updateFullContent(pendingRecovery.draftContent);
    set({ pendingRecovery: null });
    get().notify('已恢复上次未保存的草稿');
  },

  dismissRecoverySnapshot() {
    const { pendingRecovery } = get();
    if (pendingRecovery) {
      clearRecoverySnapshot(pendingRecovery.uri);
    }
    set({ pendingRecovery: null });
  },

  async resolveExternalConflict(action: 'reload' | 'keep') {
    const session = get().session;
    if (!session) return;
    if (action === 'reload') {
      clearRecoverySnapshot(session.uri);
      await get().openDocument(session.uri, undefined, { forceReload: true });
      get().notify('已重新加载磁盘最新版本');
    } else {
      let nextDiskHash: string | undefined;
      try {
        const payload = await storageAdapter.readDoc(session.uri);
        nextDiskHash = payload.diskHash;
      } catch {
        // 文件已在磁盘中被删除时，清空 expectedHash 允许重新创建写回磁盘
        nextDiskHash = undefined;
      }
      set((state) => {
        const updated: DocumentSession = {
          ...session,
          diskHash: nextDiskHash ?? '',
          syncConflict: 'none',
        };
        return {
          session: updated,
          openTabs: state.openTabs.map((t) => (t.uri === updated.uri ? updated : t)),
          splitSession:
            state.splitSession?.uri === updated.uri ? updated : state.splitSession,
        };
      });
      await get().saveDocument(true);
    }
  },

  async handleWorkspaceFsChange(batch: WorkspaceFsChangeBatch) {
    const { workspace, platform } = get();
    if (!workspace || !sameUri(batch.workspaceRoot, workspace.rootUri, platform)) {
      return;
    }

    if (batch.treeChanged) {
      await get().refreshTree();
    }

    const tabsSnapshot = get().openTabs;
    for (const tab of tabsSnapshot) {
      const removed = batch.removedUris.some((u) => sameUri(u, tab.uri, platform));
      if (removed) {
        set((state) => {
          const patchTab = (item: DocumentSession) =>
            sameUri(item.uri, tab.uri, platform)
              ? { ...item, syncConflict: 'external_deleted' as const }
              : item;
          return {
            openTabs: state.openTabs.map(patchTab),
            session: state.session ? patchTab(state.session) : null,
            splitSession: state.splitSession ? patchTab(state.splitSession) : null,
          };
        });
        if (get().session && sameUri(get().session!.uri, tab.uri, platform)) {
          get().notify(`检测到「${tab.fileName}」已在磁盘中被删除或移动`);
        }
        continue;
      }

      const modified = batch.modifiedUris.some((u) => sameUri(u, tab.uri, platform));
      if (!modified) continue;

      try {
        const payload = await storageAdapter.readDoc(tab.uri);
        const latestTab = get().openTabs.find((t) => sameUri(t.uri, tab.uri, platform));
        if (!latestTab) continue;
        if (payload.diskHash === latestTab.diskHash) continue;

        if (!latestTab.isDirty) {
          const { frontmatterRaw, body } = extractFrontmatter(payload.content);
          const refreshed: DocumentSession = {
            ...latestTab,
            diskHash: payload.diskHash,
            savedContent: payload.content,
            currentContent: payload.content,
            isDirty: false,
            syncConflict: 'none',
            eol: payload.eol,
            encoding: payload.encoding,
            frontmatterRaw,
            stats: computeDocumentStats(body),
            lastSavedAt: Date.now(),
            isLargeFile: payload.isLargeFile,
          };
          const isActive =
            get().session !== null && sameUri(get().session!.uri, latestTab.uri, platform);
          set((state) => ({
            openTabs: state.openTabs.map((t) =>
              sameUri(t.uri, refreshed.uri, platform) ? refreshed : t,
            ),
            session:
              state.session && sameUri(state.session.uri, refreshed.uri, platform)
                ? refreshed
                : state.session,
            splitSession:
              state.splitSession && sameUri(state.splitSession.uri, refreshed.uri, platform)
                ? refreshed
                : state.splitSession,
            ...(isActive
              ? {
                  outline: extractOutline(body),
                  richBlocks: extractRichBlocks(body),
                }
              : {}),
          }));
          if (isActive) {
            get().notify(`已自动同步磁盘更新：${refreshed.fileName}`);
          }
        } else {
          set((state) => {
            const markConflict = (item: DocumentSession) =>
              sameUri(item.uri, latestTab.uri, platform)
                ? { ...item, syncConflict: 'external_modified' as const }
                : item;
            return {
              openTabs: state.openTabs.map(markConflict),
              session: state.session ? markConflict(state.session) : null,
              splitSession: state.splitSession ? markConflict(state.splitSession) : null,
            };
          });
          if (get().session && sameUri(get().session!.uri, latestTab.uri, platform)) {
            get().notify(`「${latestTab.fileName}」已被外部修改，请在顶部提示条选择处理方式`);
          }
        }
      } catch {
        // 文件可能在读取瞬间被再次重命名或移除，忽略本轮
      }
    }
  },

  async checkForUpdates(options) {
    const silent = options?.silent ?? false;
    if (!isTauriRuntime) {
      if (!silent) {
        set({
          updateModalOpen: true,
          updateStatus: 'error',
          updateError: '当前处于浏览器预览模式，自动更新仅在桌面端安装包内生效。',
        });
      }
      return;
    }

    set({
      updateStatus: 'checking',
      updateError: null,
      ...(silent ? {} : { updateModalOpen: true }),
    });

    try {
      const res = await checkAppUpdate();
      if (res.status === 'available') {
        pendingUpdateHandle = res.handle;
        const shouldShow = shouldPromptUpdate(
          res.info.version,
          get().settings.skippedUpdateVersion,
        );
        set({
          updateStatus: 'available',
          availableUpdate: res.info,
          updateBannerDismissed: !shouldShow,
          ...(silent ? {} : { updateModalOpen: true }),
        });
      } else {
        pendingUpdateHandle = null;
        set({
          updateStatus: 'up-to-date',
          availableUpdate: null,
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (silent) {
        set({ updateStatus: 'idle' });
      } else {
        set({
          updateStatus: 'error',
          updateError: message,
        });
      }
    }
  },

  async installAvailableUpdate() {
    const info = get().availableUpdate;
    if (!pendingUpdateHandle) {
      if (info?.installMode === 'direct' && info.downloadUrl) {
        set({
          updateStatus: 'downloading',
          updateProgress: { downloadedBytes: 0, percent: 0 },
          updateError: null,
        });
        try {
          const result = await downloadAndInstallRelease(
            info.downloadUrl,
            info.version,
            (progress, phase) => {
              set({
                updateStatus:
                  phase === 'installing' || progress.percent >= 100
                    ? 'installing'
                    : 'downloading',
                updateProgress: progress,
              });
            },
          );
          if (result.action === 'relaunching') {
            set({
              updateStatus: 'installing',
              updateProgress: {
                downloadedBytes: get().updateProgress.downloadedBytes,
                totalBytes: get().updateProgress.totalBytes,
                percent: 100,
              },
            });
            get().notify(`v${info.version} 下载完成，正在自动安装并重启...`);
          } else {
            set({ updateModalOpen: false, updateStatus: 'available' });
            get().notify(`v${info.version} 安装包已在应用内下载完成并打开，请按提示完成更新`);
          }
        } catch (err) {
          set({
            updateStatus: 'error',
            updateError: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      if (info?.installMode === 'external') {
        const targetUrl = info.downloadUrl || info.releaseUrl;
        if (targetUrl) {
          try {
            await openExternalUpdateUrl(targetUrl);
            set({ updateModalOpen: false });
            get().notify('已在浏览器打开新版安装包下载链接，下载后双击覆盖安装即可');
          } catch (err) {
            set({
              updateStatus: 'error',
              updateError: err instanceof Error ? err.message : String(err),
            });
          }
          return;
        }
      }
      await get().checkForUpdates({ silent: false });
      return;
    }
    set({
      updateStatus: 'downloading',
      updateProgress: { downloadedBytes: 0, percent: 0 },
      updateError: null,
    });

    try {
      await installAppUpdate(pendingUpdateHandle, (progress) => {
        set({
          updateStatus: progress.percent >= 100 ? 'installing' : 'downloading',
          updateProgress: progress,
        });
      });
    } catch (err) {
      set({
        updateStatus: 'error',
        updateError: err instanceof Error ? err.message : String(err),
      });
    }
  },

  skipAvailableUpdate() {
    const ver = get().availableUpdate?.version;
    const nextSettings = { ...get().settings, skippedUpdateVersion: ver };
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(nextSettings));
    set({
      settings: nextSettings,
      updateModalOpen: false,
      updateBannerDismissed: true,
    });
    if (ver) {
      get().notify(`已跳过 v${ver} 更新提醒`);
    }
  },

  setUpdateModalOpen(open) {
    set({ updateModalOpen: open });
  },

  dismissUpdateBanner() {
    set({ updateBannerDismissed: true });
  },

  toggleAutoCheckUpdates() {
    const nextSettings = {
      ...get().settings,
      autoCheckUpdates: !get().settings.autoCheckUpdates,
    };
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(nextSettings));
    set({ settings: nextSettings });
  },
}));

function scheduleDraftAndAutoSave(
  session: DocumentSession,
  settings: AppSettings,
  triggerSave: () => void,
): void {
  if (snapshotTimer) clearTimeout(snapshotTimer);
  snapshotTimer = setTimeout(() => {
    if (session.isDirty) {
      saveRecoverySnapshot({
        snapshotId: `snap-${session.docId}`,
        docId: session.docId,
        uri: session.uri,
        baseDiskHash: session.diskHash,
        draftContent: session.currentContent,
        capturedAt: Date.now(),
        appVersion: '0.1.0',
      });
    }
  }, 800);

  if (autoSaveTimer) clearTimeout(autoSaveTimer);
  if (settings.autoSaveEnabled && session.isDirty) {
    autoSaveTimer = setTimeout(() => {
      triggerSave();
    }, settings.autoSaveDelayMs);
  }
}

function findFirstMarkdown(nodes: FileNode[]): FileNode | null {
  for (const node of nodes) {
    if (node.kind === 'file' && /\.(md|markdown|mdx)$/i.test(node.name)) {
      return node;
    }
    if (node.children) {
      const found = findFirstMarkdown(node.children);
      if (found) return found;
    }
  }
  return null;
}

function hasUri(nodes: FileNode[], uri: string): boolean {
  for (const node of nodes) {
    if (node.uri === uri) return true;
    if (node.children && hasUri(node.children, uri)) return true;
  }
  return false;
}
