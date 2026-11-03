import type {
  ContentRef,
  Counter,
  JsonObject,
  OwnerRef,
  Revision,
  SourceRef,
  ThreadId,
} from "../contracts/common.js";
import type { FixedToolCall, ToolOutcome } from "../contracts/tool.js";

export type ContextUnitKind =
  "message" | "model_round" | "summary" | "extension";
export interface ContextUnitView {
  unitId: string;
  kind: ContextUnitKind;
  body: JsonObject;
  digest: string;
  sourceRefs: SourceRef[];
}
export interface ContextReadView {
  viewId: string;
  threadId: ThreadId;
  branchId: string;
  contextRevision: Revision;
  inboxWatermark: Counter<"inbox">;
  units: ContextUnitView[];
  sources: SourceRef[];
}
export interface ContextBranchView {
  branchId: string;
  parentBranchId?: string;
  active: boolean;
  revision: Revision;
  unitCount: number;
  createdAt: string;
  throughUnitId?: string;
}
export interface ContextUnitPage {
  branchId: string;
  units: ContextUnitView[];
  nextBefore?: number;
}
export interface ContextSlot {
  call: FixedToolCall;
  outcome?: ToolOutcome;
}
export interface ContextRound {
  roundId: string;
  invocationId: string;
  assistant: JsonObject;
  slots: ContextSlot[];
  closed: boolean;
  sources?: SourceRef[];
  replay?: {
    format: string;
    modelIdentity: string;
    content: ContentRef;
    owner: OwnerRef;
  };
}
export interface ContextMessage {
  messageId: string;
  acceptedSeq: Counter<"conversation">;
  text: string;
  source: SourceRef;
  provenanceSource?: SourceRef;
}
export interface SummaryEvidence {
  directInputs: SourceRef[];
  transitiveSources: SourceRef[];
  sourceUpperBound: string;
  producerInvocationId: string;
  formatRef: string;
}
export interface ContextServicePort {
  readView(input: {
    threadId: ThreadId;
    branchId?: string;
    inputWatermark?: Counter<"inbox">;
  }): ContextReadView;
  appendMessage(input: {
    threadId: ThreadId;
    message: ContextMessage;
  }): Revision;
  openRound(input: { threadId: ThreadId; round: ContextRound }): Revision;
  setResult(input: {
    threadId: ThreadId;
    roundId: string;
    executionId: string;
    outcome: ToolOutcome;
  }): Revision;
  closeRound(input: { threadId: ThreadId; roundId: string }): Revision;
  replaceRange(input: {
    threadId: ThreadId;
    branchId: string;
    unitIds: string[];
    expectedDigests: string[];
    summary: { text: string; evidence: SummaryEvidence; source: SourceRef };
  }): Revision;
  restoreRange(input: {
    threadId: ThreadId;
    branchId: string;
    summaryUnitId: string;
    expectedRevision: Revision;
  }): Revision;
  forkBranch(input: {
    threadId: ThreadId;
    branchId: string;
    throughUnitId?: string;
    expectedRevision: Revision;
  }): Revision;
  restoreCheckpoint(input: {
    threadId: ThreadId;
    branchId: string;
    expectedRevision: Revision;
    confirmedInboxWatermark: Counter<"inbox">;
  }): Revision;
  branchViews(threadId: ThreadId): ContextBranchView[];
  unitPage(input: {
    threadId: ThreadId;
    branchId: string;
    beforeIndex?: number;
    limit?: number;
  }): ContextUnitPage;
  unitMembership(input: {
    threadId: ThreadId;
    branchId: string;
    unitIds: string[];
  }): Record<string, boolean>;
  resolveUnitBoundary(input: {
    threadId: ThreadId;
    branchId: string;
    unitId: string;
  }): { visible: boolean; rawIndex?: number; representedBy?: string };
}
export type ContextOwner = OwnerRef;
