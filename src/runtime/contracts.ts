import type {
  ActorRef,
  CommandContext,
  CommandReply,
  Counter,
  JsonObject,
  QueryReply,
  Revision,
  SourceRef,
  ThreadId,
} from "../contracts/common.js";
import type {
  ModelPort,
  ModelSelection,
  ModelTool,
  PromptImage,
} from "../contracts/model.js";
import type { ContextServicePort } from "../context/contracts.js";
import type {
  ContextAccountingPort,
  ContextUsageView,
} from "../context/accounting.js";
import type {
  FixedToolCall,
  ToolDescriptor,
  ToolOutcome,
} from "../contracts/tool.js";

export type ThreadBlocker = {
  owner: string;
  reasonCode: string;
  since: string;
};
export interface ThreadView {
  threadId: ThreadId;
  title: string;
  revision: Revision;
  branchId: string;
  loopEpoch: Counter<"loop_epoch">;
  displayState:
    "idle" | "running" | "paused" | "waiting" | "model_error" | "archived";
  blockers: ThreadBlocker[];
  activeStepId?: string;
  inboxWatermark: Counter<"inbox">;
  modelSelection: ModelSelection;
  createdAt: string;
  archived: boolean;
  archivedAt?: string | null;
  projectId?: string;
  bindingRef?: string;
}
export interface CreateThreadInput {
  threadId?: ThreadId;
  title: string;
  modelSelection: ModelSelection;
  projectId?: string;
  bindingRef?: string;
}
export interface SubmitMessageInput {
  threadId: ThreadId;
  messageId: string;
  text: string;
  origin: JsonObject;
}
export interface ThreadListQuery {
  limit?: number;
  after?: string;
  archived?: boolean;
}
export interface HistoryItemView {
  recordId: string;
  threadId: ThreadId;
  seq: Counter<"conversation">;
  kind: "message" | "assistant" | "tool_result" | "control";
  body: JsonObject;
  createdAt: string;
  contextBranchId?: string;
  contextUnitId?: string;
}
export interface ExecutionView {
  executionId: string;
  threadId: ThreadId;
  kind: "model" | "tool";
  invocationId: string;
  state:
    "running" | "pending" | "completed" | "failed" | "interrupted" | "unknown";
  outcome?: ToolOutcome;
  batchId?: string;
  callId?: string;
  toolName?: string;
  arguments?: JsonObject;
  createdAt?: string;
  updatedAt?: string;
  error?: import("../contracts/common.js").ContractError;
  result?:
    | import("../contracts/tool.js").SemanticResult["value"]
    | import("../contracts/common.js").JsonValue;
  primaryModelSelection?: ModelSelection;
  purpose?: string;
  inputDigest?: import("../contracts/common.js").Digest;
  sources?: SourceRef[];
  /** Conversation sequence visible when this model execution began. */
  projectionThrough?: Counter<"conversation">;
  /** Durable assistant history sequence produced by this model execution. */
  assistantSeq?: Counter<"conversation">;
}
export interface ExecutionQuery {
  limit?: number;
  before?: string;
}
export interface ToolDispatchPort {
  freezeTools(
    threadId: ThreadId,
    actor: ActorRef,
    sources?: SourceRef[],
  ): Array<{ modelTool: ModelTool; descriptor: ToolDescriptor }>;
  dispatch(
    calls: FixedToolCall[],
    options: {
      signal: AbortSignal;
      batchId: string;
      threadId: ThreadId;
      sources?: SourceRef[];
    },
  ): Promise<
    Array<{
      executionId: string;
      outcome: ToolOutcome;
      certainty?: "known" | "unknown";
    }>
  >;
  recover?(
    calls: FixedToolCall[],
    options: {
      signal: AbortSignal;
      batchId: string;
      threadId: ThreadId;
      sources?: SourceRef[];
    },
  ): Promise<
    Array<{
      executionId: string;
      outcome?: ToolOutcome;
      certainty: "known" | "unknown" | "not_submitted";
    }>
  >;
}
export interface PromptContribution {
  owner: string;
  placement: "before_history" | "after_history";
  text: string;
  media?: PromptImage[];
  sources: SourceRef[];
}
export interface PromptProjectionPort {
  project(input: {
    threadId: ThreadId;
    actor: ActorRef;
    context: import("../context/contracts.js").ContextReadView;
  }):
    | Promise<{
        systemAdditions: string[];
        contributions: PromptContribution[];
        toolResultMedia?: Array<{
          invocationId: string;
          callId: string;
          media: PromptImage[];
          notice?: string;
          sources?: SourceRef[];
        }>;
      }>
    | {
        systemAdditions: string[];
        contributions: PromptContribution[];
        toolResultMedia?: Array<{
          invocationId: string;
          callId: string;
          media: PromptImage[];
          notice?: string;
          sources?: SourceRef[];
        }>;
      };
}
export interface ContinuationPort {
  boundary(input: {
    threadId: ThreadId;
    closedInvocationId: string;
  }):
    | Promise<{ required: boolean; sources: SourceRef[] }>
    | { required: boolean; sources: SourceRef[] };
}
export interface RuntimePorts {
  context: ContextServicePort;
  models: ModelPort;
  dispatcher: ToolDispatchPort;
  projection?: PromptProjectionPort;
  continuation?: ContinuationPort;
  accounting?: ContextAccountingPort;
  contextBudget?: () => {
    windowTokens: number;
    autoCompactThreshold: number;
    keepRecentTokens: number;
    minimumCompleteCalls?: number;
  };
  beforePrimaryModel?: (input: {
    threadId: ThreadId;
    actor: ActorRef;
    selection: ModelSelection;
  }) => void | Promise<void>;
  onAssistantCommitted?: (input: {
    threadId: ThreadId;
    invocationId: string;
    firstUserMessage?: string;
    text: string;
  }) => void | Promise<void>;
}
export interface ThreadCoordinatorPort {
  create(
    context: CommandContext,
    input: CreateThreadInput,
  ): CommandReply<ThreadView>;
  get(threadId: ThreadId): QueryReply<ThreadView>;
  list(query?: ThreadListQuery): ThreadView[];
  history(
    threadId: ThreadId,
    query?: { beforeSeq?: Counter<"conversation">; limit?: number },
  ): HistoryItemView[];
  historyForUnit(
    threadId: ThreadId,
    unitId: string,
  ): HistoryItemView | undefined;
  executionById(threadId: ThreadId, executionId: string): ExecutionView | undefined;
  executionViews(threadId: ThreadId, query?: ExecutionQuery): ExecutionView[];
  contextUsage(threadId: ThreadId): ContextUsageView;
  inboxPendingIds(threadId: ThreadId): string[];
  branchViews(
    threadId: ThreadId,
  ): import("../context/contracts.js").ContextBranchView[];
  updateModelSelection(
    context: CommandContext,
    input: {
      threadId: ThreadId;
      selection: ModelSelection;
      expectedRevision?: Revision;
    },
  ): CommandReply<ThreadView>;
  submit(
    context: CommandContext,
    input: SubmitMessageInput,
  ): CommandReply<{
    messageId: string;
    acceptedSeq: Counter<"conversation">;
    inboxRevision: Revision;
  }>;
  pause(context: CommandContext, threadId: ThreadId): CommandReply<ThreadView>;
  continue(
    context: CommandContext,
    threadId: ThreadId,
  ): CommandReply<ThreadView>;
  interrupt(
    context: CommandContext,
    threadId: ThreadId,
  ): CommandReply<ThreadView>;
  retry(
    context: CommandContext,
    input: { threadId: ThreadId; failedInvocationId: string },
  ): CommandReply<ThreadView>;
  rename(
    context: CommandContext,
    input: { threadId: ThreadId; title: string; expectedRevision?: Revision },
  ): CommandReply<ThreadView>;
  archive(
    context: CommandContext,
    threadId: ThreadId,
  ): CommandReply<ThreadView>;
  restore(
    context: CommandContext,
    threadId: ThreadId,
  ): CommandReply<ThreadView>;
  rewind(
    context: CommandContext,
    input: {
      threadId: ThreadId;
      throughUnitId: string;
      expectedRevision: Revision;
      confirmedInboxWatermark: Counter<"inbox">;
    },
  ): CommandReply<ThreadView>;
  compact(
    context: CommandContext,
    input: { threadId: ThreadId; modelSelection?: ModelSelection },
  ): Promise<CommandReply<{ revision: Revision; summary: string }>>;
  wake(threadId: ThreadId): void;
  start(): void;
  recover(): void;
  reconcileUncertain(input?: { limit?: number }): Promise<void>;
  subscribeChanges(
    listener: (threadId: ThreadId, view: ThreadView) => void,
  ): () => void;
  subscribeDrafts(
    listener: (
      threadId: ThreadId,
      primaryExecutionId: string,
      event: import("../contracts/model.js").DraftEvent,
    ) => void,
  ): () => void;
  close(): Promise<void>;
}
