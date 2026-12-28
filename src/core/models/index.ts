export type PlatformOrigin = 'desktop_path' | 'ios_bookmark' | 'icloud_container' | 'web_mock';
export type PlatformKind = 'macos' | 'windows' | 'ipados' | 'ios' | 'web';

export interface Workspace {
  id: string;
  name: string;
  rootUri: string;
  platformOrigin: PlatformOrigin;
  securityBookmark?: string;
  expandedDirs: string[];
  lastOpenedAt: number;
}

export interface FileNode {
  id: string;
  name: string;
  relativePath: string;
  uri: string;
  kind: 'file' | 'directory';
  ext?: string;
  sizeBytes?: number;
  modifiedAt: number;
  children?: FileNode[];
}

export interface FileWatchEvent {
  workspaceId: string;
  uri: string;
  eventType: 'created' | 'modified' | 'deleted' | 'renamed';
  newUri?: string;
  timestamp: number;
}

export interface WorkspaceFsChangeBatch {
  workspaceRoot: string;
  modifiedUris: string[];
  removedUris: string[];
  treeChanged: boolean;
  timestamp: number;
}

export type LineEnding = 'LF' | 'CRLF';
export type ViewMode = 'wysiwyg' | 'source';
export type SyncConflictState = 'none' | 'external_modified' | 'external_deleted';

export interface CursorAnchor {
  pmPos: number;
  line: number;
  column: number;
  blockIndex: number;
  scrollTopRatio: number;
}

export interface DocumentStats {
  chars: number;
  words: number;
  lines: number;
  readingMinutes: number;
}

export interface DocumentSession {
  docId: string;
  uri: string;
  fileName: string;
  diskHash: string;
  savedContent: string;
  currentContent: string;
  isDirty: boolean;
  syncConflict: SyncConflictState;
  eol: LineEnding;
  encoding: 'UTF-8' | 'UTF-8-BOM';
  frontmatterRaw?: string;
  viewMode: ViewMode;
  cursorAnchor: CursorAnchor;
  stats: DocumentStats;
  lastSavedAt?: number;
  isLargeFile?: boolean;
}

export interface OutlineNode {
  id: string;
  level: 1 | 2 | 3 | 4 | 5 | 6;
  text: string;
  slug: string;
  pos: number;
  line: number;
}

export interface SearchHit {
  uri: string;
  relativePath: string;
  fileName: string;
  line: number;
  column: number;
  matchLength: number;
  linePreview: string;
}

export interface RichBlockItem {
  id: string;
  kind: 'math' | 'mermaid';
  source: string;
  line: number;
  language?: string;
}

export type AssetStorageStrategy =
  | 'relative_assets'
  | 'same_name_folder'
  | 'workspace_assets'
  | 'custom_dir';

export interface AssetPolicy {
  strategy: AssetStorageStrategy;
  customSubDir?: string;
  namingRule: 'timestamp_uuid' | 'original_dedup' | 'hash_short';
  forcePosixPath: boolean;
  encodeWhitespace: boolean;
  maxPasteWidthPx: number;
}

export interface RecoverySnapshot {
  snapshotId: string;
  docId: string;
  uri: string;
  baseDiskHash: string;
  draftContent: string;
  capturedAt: number;
  appVersion: string;
}

export interface RecentItem {
  uri: string;
  name: string;
  kind: 'file' | 'workspace';
  platformOrigin: PlatformOrigin;
  lastAccessedAt: number;
}

export type ThemeId = 'system' | 'paper-light' | 'warm-sepia' | 'night-slate';

export interface AppSettings {
  theme: ThemeId;
  fontSizePx: number;
  lineHeight: number;
  contentMaxWidthPx: number;
  defaultEol: LineEnding;
  autoSaveEnabled: boolean;
  autoSaveDelayMs: number;
  focusModeDefault: boolean;
  typewriterModeDefault: boolean;
  spellcheckEnabled: boolean;
  autoCheckUpdates: boolean;
  skippedUpdateVersion?: string;
  assetPolicy: AssetPolicy;
  keybindings: Record<string, string>;
}

export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'installing'
  | 'up-to-date'
  | 'error';

export interface UpdateInfo {
  version: string;
  currentVersion: string;
  date?: string;
  body?: string;
  installMode?: 'native' | 'direct' | 'external';
  downloadUrl?: string;
  releaseUrl?: string;
}

export interface UpdateProgress {
  downloadedBytes: number;
  totalBytes?: number;
  percent: number;
}

export interface LocalMachineState {
  windowBounds: {
    x: number;
    y: number;
    width: number;
    height: number;
    maximized: boolean;
  };
  sidebarVisible: boolean;
  sidebarWidthPx: number;
  activeSidebarTab: 'files' | 'toc' | 'search';
  lastWorkspaceUri?: string;
  openDocUris: string[];
  activeDocUri?: string;
  recentItems: RecentItem[];
}

export type ConversationSource =
  | 'antigravity'
  | 'codex'
  | 'claude'
  | 'chatgpt'
  | 'git'
  | 'memo';
export type DailyTemplateId = 'project_compact' | 'project_detailed' | 'weekly_review';
export type ReportOutputKind = 'daily' | 'weekly' | 'monthly' | 'review';
export type DirectGeneratorProviderId =
  | 'codex_cli'
  | 'claude_cli'
  | 'gemini_cli'
  | 'openai_api'
  | 'gemini_api';

export interface QuotaWindow {
  label: string;
  usedPercent: number;
  remainingPercent: number;
  resetsAt?: string | null;
}

export interface ModelUsageStat {
  model: string;
  totalTokens: number;
  calls: number;
}

export interface ProviderQuotaInfo {
  source: ConversationSource;
  displayName: string;
  available: boolean;
  cliReady: boolean;
  planLabel?: string | null;
  windows: QuotaWindow[];
  todayTokens: number;
  weekTokens: number;
  todayCalls: number;
  topModels: ModelUsageStat[];
  updatedAt?: string | null;
  note?: string | null;
}

export interface AllQuotasSummary {
  collectedAt: string;
  providers: ProviderQuotaInfo[];
}

export interface DetectedGeneratorProvider {
  id: DirectGeneratorProviderId | string;
  label: string;
  available: boolean;
  detail: string;
}

export interface DirectGenerateResult {
  provider: string;
  markdown: string;
  elapsedMs: number;
}

export interface DailyTurn {
  role: 'user' | 'assistant' | string;
  text: string;
  timestamp: string;
}

export interface DailyConversation {
  id: string;
  source: ConversationSource;
  title: string;
  projectName: string;
  startedAt: string;
  updatedAt: string;
  turnCount: number;
  charCount: number;
  preview: string;
  turns: DailyTurn[];
}

export interface SourceScanStat {
  source: ConversationSource;
  count: number;
  note?: string | null;
}

export interface DailyScanResult {
  startDate: string;
  endDate: string;
  conversations: DailyConversation[];
  stats: SourceScanStat[];
}

export interface DailyRedactionConfig {
  enabled: boolean;
  maskSecrets: boolean;
  maskInternalIps: boolean;
  maskContacts: boolean;
  customKeywords: string[];
}

export interface RedactionBreakdown {
  category: string;
  count: number;
}

export interface DailyPromptResult {
  prompt: string;
  charCount: number;
  projectCount: number;
  conversationCount: number;
  totalRedactions: number;
  redactionBreakdown: RedactionBreakdown[];
  truncated: boolean;
}

export interface IncomingDailyReport {
  id: string;
  dateLabel: string;
  markdown: string;
  sourceUrl?: string | null;
  autoSave?: boolean;
  receivedAt: string;
}

export interface SavedDailyReportItem {
  fileName: string;
  filePath: string;
  dateLabel: string;
  charCount: number;
  markdown: string;
}

export type ImChannelType = 'wecom' | 'wecom_text' | 'feishu' | 'dingtalk' | 'custom';

export interface ImPublishPayload {
  channel: ImChannelType;
  webhookUrl: string;
  secret?: string;
  title: string;
  dateLabel: string;
  markdown: string;
  plainText: string;
  customHeadersJson?: string;
  customBodyTemplate?: string;
}

export interface ImPublishResult {
  channel: string;
  statusCode: number;
  detail: string;
}

export interface BridgeTaskProgress {
  target: string;
  promptId?: string | null;
  stage: string;
  message: string;
  outputChars?: number | null;
  matchedTier?: string | null;
  extensionVersion?: string | null;
  diagnosticSummary?: string | null;
  updatedAt: string;
}

export interface DailyBridgeInfo {
  running: boolean;
  port: number;
  token: string;
  extensionDir?: string | null;
  hasPendingPrompt: boolean;
  lastGptSyncAt?: string | null;
  latestReport?: IncomingDailyReport | null;
  extensionOnline: boolean;
  connectedExtensionVersion?: string | null;
  bundledExtensionVersion?: string | null;
  extensionOutdated: boolean;
  geminiTabCount: number;
  chatgptTabCount: number;
  lastProgress?: BridgeTaskProgress | null;
  lastDiagnosticSummary?: string | null;
  lastDiagnosticAt?: string | null;
}

export interface QuickMemoEntry {
  id: string;
  date: string;
  time: string;
  projectName: string;
  content: string;
}

export interface ArchiveReportItem {
  fileName: string;
  filePath: string;
  kind: 'daily' | 'weekly' | 'monthly';
  dateLabel: string;
  startDate: string;
  endDate: string;
  charCount: number;
  coveredByWeekly: boolean;
  markdown: string;
}

export interface CalendarDayActivity {
  date: string;
  isWeekday: boolean;
  hasDailyReport: boolean;
  dailyReportPath?: string | null;
  dailyCharCount: number;
  deliveredItems: number;
  memoCount: number;
  gitCommitCount: number;
}

export interface ProjectEffortStat {
  projectName: string;
  reportDays: number;
  deliveredItems: number;
  gitCommits: number;
  memoItems: number;
  score: number;
  sharePercent: number;
}

export interface ActivityInsightsSummary {
  startDate: string;
  endDate: string;
  totalReportDays: number;
  weeklyReportCount: number;
  missingWorkdays: string[];
  calendarDays: CalendarDayActivity[];
  projectEfforts: ProjectEffortStat[];
}

export interface TrayReminderConfig {
  reminderEnabled: boolean;
  reminderTime: string;
  closeToTray: boolean;
  workspaceRoot?: string | null;
}

export interface DailyReminderPayload {
  date: string;
  projectCount: number;
  recordCount: number;
}

export interface InlineAiBridgeResult {
  id: string;
  requestId?: string | null;
  markdown: string;
  sourceUrl?: string | null;
  receivedAt: string;
}
