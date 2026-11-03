import type { CatalogSelection } from "./model-catalog.js";
export type ExecutorKind = "container" | "host" | "runtime";
export type ThreadState =
  | "idle"
  | "running"
  | "pausing"
  | "paused"
  | "model_error"
  | "waiting_permission";
export type ExecutionKind = "model" | "tool";
export type ExecutionStatus =
  "pending" | "running" | "completed" | "failed" | "interrupted" | "unknown";
export type CanonicalKind = "message" | "assistant" | "tool_result" | "plugin";
export type MessageRole = "user" | "assistant";
export type MessageSource = "user" | "agent" | "child";
export interface Project {
  id: string;
  name: string;
  workspacePath: string;
  createdAt: string;
  revision?: string;
}
export interface Thread {
  id: string;
  projectId: string | null;
  executorId: string;
  executorKind: ExecutorKind;
  executorRemote: boolean;
  executorLabel: string;
  workspacePath: string;
  title: string;
  parentThreadId: string | null;
  createdByAgent: boolean;
  pauseRequested: boolean;
  pauseReason: string | null;
  pauseCode?: "model_error" | null;
  createdAt: string;
  lastUserMessageAt?: string | null;
  archivedAt?: string | null;
  deletedAt?: string | null;
  state: ThreadState;
  revision?: string;
}
export interface RemoteExecutorConnectionView {
  id: string;
  name: string;
  endpointUrl: string;
  workspaceRoot: string;
  createdAt: string;
  hasAccessToken: boolean;
}
export interface CanonicalRecord<T = Record<string, unknown>> {
  id: string;
  threadId: string | null;
  scope?: string;
  seq: number;
  kind: CanonicalKind;
  payload: T;
  createdAt: string;
}
export interface MessagePayload {
  role: MessageRole;
  content: string;
  source: MessageSource;
  messageId?: string;
  senderThreadId?: string;
  senderLabel?: string;
}
export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  executionId?: string;
}
export interface AssistantPayload {
  modelId?: string;
  adapterId?: string;
  content: string;
  executionId?: string;
  provider?: string;
  reasoningSummary?: string;
  reasoningContent?: string;
  reasoningReplay?: unknown;
  toolCalls: ToolCall[];
  batchId: string | null;
  projectionThrough: number;
  usage: TokenUsage | null;
  model: string;
  finishReason?: string | null;
}
export interface ToolResultPayload {
  executionId: string;
  toolCallId: string;
  batchId: string;
  toolName: string;
  status: Exclude<ExecutionStatus, "pending" | "running">;
  result?: unknown;
  error?: string;
}
export interface Execution {
  id: string;
  threadId: string;
  batchId: string | null;
  kind: ExecutionKind;
  toolName: string | null;
  arguments: Record<string, unknown> | null;
  status: ExecutionStatus;
  result: unknown;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  projectionThrough?: number;
  assistantSeq?: number;
  draft?: {
    invocationId: string;
    attemptId: string;
    streamId: string;
    unit: "utf16";
    availableFrom: string;
    availableEnd: string;
  };
}
export interface TokenUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}
export interface ThreadModelSelection extends CatalogSelection {
  unavailableReason?: string;
}
export interface PublicSettings {
  model?: string;
  provider?: string;
  [key: string]: unknown;
}
export interface ModelSettings {
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  provider: string;
}
export interface ContextManagementSettings {
  contextWindowTokens: number;
  compactionThresholdTokens: number;
  keepRecentTokens: number;
}
export interface MiscellaneousSettings {
  toolCardsExpandedByDefault: boolean;
  convenientModelParameters: boolean;
}
export interface ModelProviderContribution {
  id: string;
  label: string;
  description?: string;
}
export interface UiContribution {
  slot:
    | "thread.card"
    | "thread.toolbar"
    | "composer.action"
    | "composer.model"
    | "composer.status"
    | "sidebar.panel"
    | "tool.result"
    | "mcp.server.card";
  id: string;
  label: string;
  description?: string;
  command?: string;
  pluginId?: string;
  entry?: string;
  component?: string;
  toolNames?: string[];
  providers?: string[];
  supportsPopover?: boolean;
  externalAuthOrigins?: string[];
}
