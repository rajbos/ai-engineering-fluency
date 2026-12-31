/** Shapes of the data the Diagnostics view receives from the host, shared by its tab modules. */
import type { CopilotCliUsageComparison, CopilotCliUsageComparisonSession } from "../../../../src/copilotCliUsageComparison";
import type { SyncedUsageTab } from "../../syncedUsageView";
import type { ContextReferenceUsage } from "../shared/contextRefUtils";
import type { AccountBudgetView } from "../usage/billingStatsSanitizer";
import type { AboutGroupData, ViewIndexPersistedState } from "./about/aboutGroup";

export type SessionFileDetails = {
  file: string;
  size: number;
  modified: string;
  interactions: number;
  tokens?: number;
  contextReferences: ContextReferenceUsage;
  firstInteraction: string | null;
  lastInteraction: string | null;
  editorSource: string;
  editorRoot?: string;
  editorName?: string;
  title?: string;
  repository?: string;
  parentInfo?: { uuid: string; name: string; sessionFile?: string } | null;
  childInfo?: Array<{ uuid: string; name: string; sessionFile?: string }>;
  totalChildCount?: number;
  /** Sub-agent/delegation tool calls detected in this session (from cache). Absent when zero/unknown. */
  subAgentCalls?: number;
  /** Per-model input/output token breakdown (when model attribution data is available). */
  modelUsage?: { [model: string]: { inputTokens: number; outputTokens: number } };
};

export type ModelUsageRow = {
  model: string;
  sessionCount: number;
  inputTokens: number;
  outputTokens: number;
  cachedReadTokens: number;
  cacheCreationTokens: number;
  cacheCreation1hTokens: number;
  estimatedCost: number;
  /** False when the model has no pricing entry, so `estimatedCost` is $0 for lack of a price. */
  hasKnownPrice?: boolean;
};

type CacheInfo = {
  size: number;
  sizeInMB: number;
  lastUpdated: string | null;
  location: string;
  storagePath?: string | null;
};

export type AzureStorageInfo = {
  enabled: boolean;
  isConfigured: boolean;
  storageAccount: string;
  subscriptionId: string;
  resourceGroup: string;
  aggTable: string;
  eventsTable: string;
  authMode: string;
  sharingProfile: string;
  lastSyncTime: string | null;
  deviceCount: number;
  sessionCount: number;
  recordCount: number | null;
};

export type TeamServerInfo = {
  enabled: boolean;
  isConfigured: boolean;
  endpointUrl: string;
  sharingProfile: string;
  /** Last successful usage-rollup upload. Tracked separately from the fluency score below. */
  lastSyncTime: string | null;
  /** Last successful fluency-score upload, which runs and fails independently of the rollup sync. */
  fluencyLastSyncTime: string | null;
  sessionCount: number;
};

export type BackendStorageInfo = {
  azure: AzureStorageInfo;
  teamServer: TeamServerInfo;
};

export type GlobalStateCounters = {
  openCount: number;
  unknownMcpOpenCount: number;
  fluencyBannerDismissed: boolean;
  unknownMcpDismissedVersion: string;
  efficiencyTabBannerDismissed: boolean;
};

export type GitHubAuthStatus = {
  authenticated: boolean;
  username?: string;
};

export type SessionFolder = {
  dir: string;
  count: number;
  editorName?: string;
};

type StatusBarShowOption = 'none' | 'today' | 'last30days' | 'currentMonth' | 'both' | 'todayAndCurrentMonth';

type DisplaySettings = {
  showTokens: StatusBarShowOption;
  showCost: StatusBarShowOption;
  monthlyBudget?: number;
};

export type QuotaEntitlements = {
  premium_interactions?: number;
  completions?: number;
};

export type CopilotCliOtelComparisonSession = CopilotCliUsageComparisonSession;
export type CopilotCliOtelComparison = CopilotCliUsageComparison;

export type SkippedSessionFileRow = { file: string; size: number; limit: number; reason: string };

export type DiagnosticsData = {
  report: string;
  /** Session files not read because they exceed the size cap. Local view only; paths are private. */
  skippedSessionFiles?: SkippedSessionFileRow[];
  sessionFiles: { file: string; size: number; modified: string }[];
  detailedSessionFiles?: SessionFileDetails[];
  cacheInfo?: CacheInfo;
  backendStorageInfo?: BackendStorageInfo;
  backendConfigured?: boolean;
  isDebugMode?: boolean;
  globalStateCounters?: GlobalStateCounters;
  githubAuth?: GitHubAuthStatus;
  /** What the Environments tab shows. Absent, and then there is no tab, in every host but VS Code. */
  syncedUsageTab?: SyncedUsageTab;
  sessionFolders?: SessionFolder[];
  displaySettings?: DisplaySettings;
  quotaEntitlements?: QuotaEntitlements;
  /** Copilot budget per GitHub account signed in to VS Code. */
  accountBudgets?: AccountBudgetView[];
  otelComparison?: CopilotCliOtelComparison | null;
} & AboutGroupData;

export type OtelDeltaPeriod = "all" | "today" | "yesterday" | "week" | "month";

export type DiagnosticsViewState = {
  activeTab?: string;
  activeSubtab?: string;
  otelDeltaPeriod?: OtelDeltaPeriod;
  /** The View index search and folds, kept across webview reloads. */
  viewIndex?: ViewIndexPersistedState;
};

export type FolderFileResult = {
  file: string;
  size: number;
  modified: string;
  interactions: number;
  tokens: number;
  actualTokens: number;
};
