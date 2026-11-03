import type {
  CanonicalRecord,
  Execution,
  Thread,
  ThreadModelSelection,
} from "./web-dto.js";
export interface ThreadSnapshot {
  thread: Thread;
  modelSelection: ThreadModelSelection;
  contextUsage: ContextUsageEstimate | null;
  projectionStatus?: "not_loaded";
  records: CanonicalRecord[];
  activePathRecordIds?: string[];
  activePathExecutionIds?: string[];
  hasInactiveHistory?: boolean;
  historyBranches?: HistoryBranchSummary[];
  executions: Execution[];
  children: Thread[];
  hasEarlierRecords: boolean;
  historyPageSize: number;
  eventCursor?: { journalId: string; sequence: string };
  domainRevisions?: Record<string, string>;
}
export interface ThreadInitialSnapshot extends ThreadSnapshot {
  contextUsage: null;
  projectionStatus: "not_loaded";
}
export type ThreadInitialSnapshotResponse =
  | { mode: "initial"; snapshot: ThreadInitialSnapshot }
  | { mode: "complete"; snapshot: ThreadSnapshot };
export interface HistoryBranchSummary {
  id: string;
  parentId: string | null;
  targetRecordId: string;
  targetSeq: number;
  createdAt: string;
  preview: string;
  onActivePath: boolean;
  active: boolean;
}
export interface ContextUsageEstimate {
  inputTokens: number;
  source: "provider" | "provider+estimate" | "estimate";
}
export interface ThreadToolView {
  name: string;
  description: string;
  source: "runtime" | "executor" | "mcp";
  mcpServerId?: string;
  mcpIsInvokeAction?: boolean;
  enabled: boolean;
}
export interface DraftHandoffExecutionState {
  executionId: string;
  status: Execution["status"] | null;
  assistantSeq: number | null;
}
export interface ModelInputAttempt {
  id: string;
  prompt?: unknown;
  promptSummary: {
    version: 1;
    model: string;
    temperature: number;
    systemCharacters: number;
    systemFingerprint: string;
    turns: Array<{
      kind: string;
      role?: "user" | "assistant";
      characters: number;
      toolCallCount?: number;
      imageCount?: number;
      imageBytes?: number;
    }>;
    toolCount: number;
    toolNames: string[];
    toolDefinitionCharacters: number;
    toolsFingerprint: string;
  };
  projectionProvenance?: unknown[];
  status: "running" | "completed" | "failed" | "interrupted";
  error?: string;
  result?: {
    textCharacters: number;
    toolCallCount: number;
    finishReason: string | null;
    usage: import("./web-dto.js").TokenUsage | null;
    empty: boolean;
  };
  partialOutputCharacters?: number;
  providerRequests?: Array<{
    id: string;
    provider: string;
    protocol: string;
    endpoint: string;
    attempt: number;
    outcome: string;
    usage?: import("./web-dto.js").TokenUsage;
    durationMs?: number;
    firstTextMs?: number;
    [key: string]: any;
  }>;
  createdAt: string;
}
export interface RuntimeEvent {
  type: string;
  [key: string]: any;
}
