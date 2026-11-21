import { randomUUID } from "node:crypto";
import type {
  ActorRef,
  CommandContext,
  CommandReply,
  Counter,
  Digest,
  JsonObject,
  QueryReply,
  Revision,
  SourceRef,
  ThreadId,
} from "../contracts/common.js";
import type { Persistence } from "../contracts/persistence.js";
import type {
  DraftEvent,
  ModelCompletion,
  ModelInvocation,
  ModelPrompt,
  ModelSelection,
  ModelTool,
  PromptTurn,
} from "../contracts/model.js";
import {
  ContextAccounting,
  contextSelectionDigest,
  type ContextAccountingPort,
  type ContextUsageView,
} from "../context/accounting.js";
import {
  RUNTIME_DETACH,
  type FixedToolCall,
  type ToolOutcome,
} from "../contracts/tool.js";
import type {
  ExecutionView,
  HistoryItemView,
  RuntimePorts,
  ThreadCoordinatorPort,
  ThreadListQuery,
  ThreadView,
  CreateThreadInput,
  SubmitMessageInput,
} from "./contracts.js";
import { DomainError, asContractError } from "../codec/errors.js";
import { counter, newId, nextCounter } from "../codec/id.js";
import { digestJson } from "../codec/digest.js";
import { commandIntentDigest } from "../codec/intent.js";

interface InboxItem {
  messageId: string;
  text: string;
  origin: JsonObject;
  originActor: ActorRef;
  seq: Counter<"conversation">;
}
interface MessageIdRecord {
  messageId: string;
  seq: Counter<"conversation">;
  payloadDigest: string;
  acceptedRevision: Revision;
  consumed: boolean;
}
interface BatchRecord {
  id: string;
  invocationId: string;
  calls: FixedToolCall[];
  outcomes: Record<string, ToolOutcome>;
  status: "pending" | "running" | "settled" | "interrupted" | "unknown";
  interrupted?: boolean;
  sources: SourceRef[];
}
interface ActiveStep {
  id: string;
  invocationId: string;
  primaryExecutionId: string;
  projectionThrough: Counter<"conversation">;
  invocation: ModelInvocation;
  toolSnapshot: Array<{
    modelTool: import("../contracts/model.js").ModelTool;
    descriptor: import("../contracts/tool.js").ToolDescriptor;
  }>;
}
interface ExecutionRecord extends ExecutionView {
  threadId: ThreadId;
  sequence: string;
  createdAt: string;
  updatedAt: string;
}
interface InternalThread extends ThreadView {
  actor: ActorRef;
  conversationSequence: Counter<"conversation">;
  requested: boolean;
  pendingContinuation?: {
    closedInvocationId: string;
    sources: import("../contracts/common.js").SourceRef[];
  };
  paused: boolean;
  interruptEpoch?: Counter<"interrupt_epoch">;
  active?: ActiveStep;
  batch?: BatchRecord;
  lastFailedInvocationId?: string;
  errorMessage?: string;
  nextOperation: number;
}
const encode = (x: unknown): string => JSON.stringify(x);
const inc = <D extends string>(x: Counter<D>) => nextCounter(x);
const hashJson = (x: unknown) => digestJson(x);
const MAX_MODEL_WAITERS = 128;
const owner = (id: ThreadId) => ({
  moduleId: "runtime",
  entityType: "thread",
  entityId: id,
});

export interface CoordinatorOptions {
  persistence: Persistence;
  ports: RuntimePorts;
  maxModelConcurrency?: number;
  maxPendingMessages?: number;
  maxPendingBytes?: number;
  maxMessageBytes?: number;
  autoStart?: boolean;
  onDraft?: (
    threadId: ThreadId,
    primaryExecutionId: string,
    event: DraftEvent,
  ) => void;
  accounting?: ContextAccountingPort;
}
export interface RuntimeDeploymentDrainStatus {
  scope: "thread-coordinator";
  draining: boolean;
  ready: boolean;
  blockers: string[];
  activeWorkers: number;
  reconciling: boolean;
  activeModelCalls: number;
  queuedModelWaiters: number;
  activeCompactions: number;
  persistedActiveSteps: number;
  persistedUnsettledBatches: number;
  pendingInboxMessages: number;
  runnableThreads: number;
}
export class ThreadCoordinator implements ThreadCoordinatorPort {
  private readonly repo;
  private readonly workers = new Map<ThreadId, Promise<void>>();
  private readonly controllers = new Map<ThreadId, AbortController>();
  private reconcileWorker: Promise<void> | undefined;
  private activeModelSlots = 0;
  private readonly modelWaiters: Array<{
    signal: AbortSignal;
    resolve: (release: () => void) => void;
    reject: (error: unknown) => void;
    abort: () => void;
  }> = [];
  private readonly changeListeners = new Set<
    (threadId: ThreadId, view: ThreadView) => void
  >();
  private readonly draftListeners = new Set<
    (threadId: ThreadId, executionId: string, event: DraftEvent) => void
  >();
  private closed = false;
  private started = false;
  private draining = false;
  private activeCompactions = 0;
  private readonly accounting: ContextAccountingPort;
  constructor(private readonly options: CoordinatorOptions) {
    this.repo = options.persistence.owner("runtime");
    this.accounting =
      options.accounting ??
      options.ports.accounting ??
      new ContextAccounting(options.persistence);
    if (options.autoStart !== false) this.start();
  }
  contextUsage(threadId: ThreadId): ContextUsageView {
    const latest = this.accounting.latest(threadId);
    const thread = this.get(threadId);
    if (thread.kind !== "found") return latest;
    const context = this.options.ports.context.readView({
      threadId,
      branchId: thread.value.branchId,
      inputWatermark: thread.value.inboxWatermark,
    });
    if (
      latest.contextRevision !== context.contextRevision ||
      latest.selectionDigest !==
        contextSelectionDigest(thread.value.modelSelection)
    )
      return {
        threadId,
        basis: "unknown",
        applicability: "stale",
        measurement: {
          source: "unknown",
          modelIdentity: thread.value.modelSelection.modelId,
          reason:
            "latest_observation_does_not_match_current_context_or_selection",
        },
        contextRevision: context.contextRevision,
        ...(latest.measurement.source === "provider"
          ? { lastRequest: latest.measurement }
          : latest.lastRequest
            ? { lastRequest: latest.lastRequest }
            : {}),
      };
    return latest;
  }
  private key(id: ThreadId) {
    return `thread/${id}`;
  }
  private agentActor(threadId: ThreadId): ActorRef {
    return {
      principalId: `agent:${threadId}`,
      kind: "agent",
      originOwner: owner(threadId),
    };
  }
  private inboxPrefix(id: ThreadId) {
    return `inbox/${id}/`;
  }
  private inboxIdKey(id: ThreadId, messageId: string) {
    return `inbox-id/${id}/${messageId}`;
  }
  private executionKey(threadId: ThreadId, sequence: string) {
    return `execution/${threadId}/${sequence.padStart(20, "0")}`;
  }
  private executionIdKey(threadId: ThreadId, executionId: string) {
    return `execution-id/${threadId}/${executionId}`;
  }
  private setExecution(
    threadId: ThreadId,
    execution: Omit<ExecutionRecord, "createdAt" | "updatedAt" | "sequence"> &
      Partial<Pick<ExecutionRecord, "createdAt">>,
  ): void {
    const idKey = this.executionIdKey(threadId, execution.executionId);
    const sequence =
      this.repo.get<string>(idKey)?.value ??
      (
        BigInt(
          this.repo.get<string>(`execution-sequence/${threadId}`)?.value ?? "0",
        ) + 1n
      ).toString();
    const key = this.executionKey(threadId, sequence);
    const old = this.repo.get<ExecutionRecord>(key)?.value;
    const now = new Date().toISOString();
    const record: ExecutionRecord = {
      ...execution,
      sequence,
      createdAt: execution.createdAt ?? old?.createdAt ?? now,
      updatedAt: now,
    };
    this.options.persistence.transaction(() => {
      if (!old) {
        const sequenceKey = `execution-sequence/${threadId}`;
        const counterRow = this.repo.get<string>(sequenceKey);
        this.repo.put(sequenceKey, sequence, counterRow?.revision ?? null);
        this.repo.put(idKey, sequence, null);
      }
      this.repo.put(
        key,
        record,
        this.repo.get<ExecutionRecord>(key)?.revision ?? null,
      );
    });
  }
  private async completeModel(
    invocation: ModelInvocation,
    control: { signal: AbortSignal; onDraft?: (event: DraftEvent) => void },
  ): Promise<ModelCompletion> {
    const maximum = Math.max(
      1,
      Math.trunc(this.options.maxModelConcurrency ?? 4),
    );
    const release = await new Promise<() => void>((resolve, reject) => {
      if (control.signal.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      const grant = () => {
        this.activeModelSlots++;
        resolve(this.modelReleaseFactory());
      };
      if (this.activeModelSlots < maximum && this.modelWaiters.length === 0) {
        grant();
        return;
      }
      if (this.modelWaiters.length >= MAX_MODEL_WAITERS) {
        reject(new DomainError(
          "busy",
          "runtime.model_admission_full",
          "Runtime model admission queue is full.",
        ));
        return;
      }
      const waiter = {
        signal: control.signal,
        resolve: (releaseSlot: () => void) => resolve(releaseSlot),
        reject,
        abort: () => {},
      };
      waiter.abort = () => {
        const index = this.modelWaiters.indexOf(waiter);
        if (index >= 0) this.modelWaiters.splice(index, 1);
        reject(new DOMException("Aborted", "AbortError"));
      };
      control.signal.addEventListener("abort", waiter.abort, { once: true });
      this.modelWaiters.push(waiter);
    });
    try {
      return await this.options.ports.models.complete(invocation, control);
    } finally {
      release();
    }
  }
  private modelReleaseFactory(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      while (this.modelWaiters.length) {
        const waiter = this.modelWaiters.shift()!;
        waiter.signal.removeEventListener("abort", waiter.abort);
        if (waiter.signal.aborted) continue;
        waiter.resolve(this.modelReleaseFactory());
        return;
      }
      this.activeModelSlots = Math.max(0, this.activeModelSlots - 1);
    };
  }
  private pendingInbox(id: ThreadId): InboxItem[] {
    return this.repo
      .list<InboxItem>(this.inboxPrefix(id))
      .map((row) => row.value)
      .sort((a, b) =>
        BigInt(a.seq) < BigInt(b.seq)
          ? -1
          : BigInt(a.seq) > BigInt(b.seq)
            ? 1
            : 0,
      );
  }
  inboxPendingIds(threadId: ThreadId): string[] {
    return this.pendingInbox(threadId).map((message) => message.messageId);
  }
  branchViews(threadId: ThreadId) {
    return this.options.ports.context.branchViews(threadId);
  }
  private historyKey(id: ThreadId, seq: Counter<"conversation">) {
    return `history/${id}/${seq}`;
  }
  private writeHistory(
    threadId: ThreadId,
    seq: Counter<"conversation">,
    kind: HistoryItemView["kind"],
    body: JsonObject,
    contextBranchId?: string,
    contextUnitId?: string,
  ): void {
    const item: HistoryItemView = {
      recordId: newId("record"),
      threadId,
      seq,
      kind,
      body,
      createdAt: new Date().toISOString(),
      ...(contextBranchId ? { contextBranchId } : {}),
      ...(contextUnitId ? { contextUnitId } : {}),
    };
    this.repo.put(this.historyKey(threadId, seq), item, null);
    if (contextUnitId) {
      const indexKey = `history-unit/${threadId}/${contextUnitId}`;
      if (!this.repo.get<string>(indexKey)) this.repo.put(indexKey, seq, null);
    }
  }
  private load(id: ThreadId): InternalThread {
    const v = this.repo.get<InternalThread>(this.key(id))?.value;
    if (!v)
      throw new DomainError(
        "not_found",
        "thread.not_found",
        "Thread not found",
      );
    return v;
  }
  private save(
    old: InternalThread,
    next: InternalThread,
    ctx?: CommandContext,
    eventType = "runtime.thread.changed",
    usageClass: "new_work" | "control" = "control",
  ): InternalThread {
    next.revision = inc(old.revision);
    this.options.persistence.transaction(() => {
      const row = this.repo.get<InternalThread>(this.key(next.threadId));
      if (!row || row.value.revision !== old.revision)
        throw new DomainError(
          "conflict",
          "thread.revision_conflict",
          "Thread changed",
        );
      this.repo.put(this.key(next.threadId), next, row.revision);
      this.options.persistence.audit.record({
        owner: owner(next.threadId),
        eventType,
        ...(ctx ? { operationId: ctx.operationId, actor: ctx.actor } : {}),
        summary: { revision: next.revision, displayState: next.displayState },
        notification: { type: "thread.invalidated", threadId: next.threadId },
        revision: next.revision,
        usageClass,
      });
    });
    queueMicrotask(() => {
      const view = this.view(next);
      for (const listener of this.changeListeners)
        listener(next.threadId, structuredClone(view));
    });
    return next;
  }
  private command<T>(
    ctx: CommandContext,
    intent: unknown,
    fn: () => T,
  ): CommandReply<T> {
    try {
      const authority = this.options.persistence.authority;
      if (
        ctx.receiverAuthority.installationId !== authority.installationId ||
        ctx.receiverAuthority.recoveryEpoch !== authority.recoveryEpoch
      )
        throw new DomainError(
          "conflict",
          "authority.changed",
          "The Runtime authority has changed.",
        );
      return this.options.persistence.transaction(() => {
        const key = `operation/${ctx.operationId}`;
        const digest = commandIntentDigest(
          ctx,
          intent,
          this.options.persistence.authority,
        ).value;
        const old = this.repo.get<{ digest: string; reply: CommandReply<T> }>(
          key,
        )?.value;
        if (old) {
          if (old.digest !== digest)
            throw new DomainError(
              "conflict",
              "operation.intent_conflict",
              "Operation ID has a different intent",
            );
          return { ...old.reply, duplicate: true } as CommandReply<T>;
        }
        try {
          const value = this.options.persistence.transaction(fn);
          const reply: CommandReply<T> = {
            kind: "committed",
            operation: {
              owner: {
                moduleId: "runtime",
                entityType: "command",
                entityId: ctx.operationId,
              },
              operationId: ctx.operationId,
            },
            value,
            duplicate: false,
          };
          this.repo.put(key, { digest, reply }, null);
          return reply;
        } catch (error) {
          const reply: CommandReply<T> = {
            kind: "rejected",
            error: asContractError(error),
          };
          this.repo.put(key, { digest, reply }, null);
          this.options.persistence.audit.record({
            owner: {
              moduleId: "runtime",
              entityType: "operation",
              entityId: ctx.operationId,
            },
            eventType: "runtime.command.rejected",
            operationId: ctx.operationId,
            actor: ctx.actor,
            summary: { code: reply.error.code },
            usageClass: "control",
          });
          return reply;
        }
      });
    } catch (e) {
      return { kind: "rejected", error: asContractError(e) };
    }
  }
  create(
    ctx: CommandContext,
    input: CreateThreadInput,
  ): CommandReply<ThreadView> {
    return this.command(ctx, { kind: "create", input }, () => {
      this.assertAcceptingNewWork();
      const threadId = input.threadId ?? (newId("thread") as ThreadId);
      if (this.repo.get(this.key(threadId)))
        throw new DomainError(
          "conflict",
          "thread.exists",
          "Thread already exists",
        );
      this.options.ports.models.resolve(input.modelSelection);
      const now = new Date().toISOString();
      const thread: InternalThread = {
        threadId,
        title: input.title || "New Thread",
        revision: "0" as Revision,
        branchId: newId("branch"),
        loopEpoch: counter<"loop_epoch">(0),
        displayState: "idle",
        blockers: [],
        inboxWatermark: counter<"inbox">(0),
        modelSelection: structuredClone(input.modelSelection),
        createdAt: now,
        archived: false,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.bindingRef ? { bindingRef: input.bindingRef } : {}),
        actor: ctx.actor,
        conversationSequence: counter<"conversation">(0),
        requested: false,
        paused: false,
        nextOperation: 0,
      };
      this.options.persistence.transaction(() => {
        const contextView = this.options.ports.context.readView({ threadId });
        thread.branchId = contextView.branchId;
        this.repo.put(this.key(threadId), thread, null);
        this.options.persistence.audit.record({
          owner: owner(threadId),
          eventType: "runtime.thread.created",
          notification: { type: "thread.invalidated", threadId },
          revision: thread.revision,
          operationId: ctx.operationId,
          actor: ctx.actor,
          summary: { title: thread.title },
          usageClass: "new_work",
        });
      });
      return this.view(thread);
    });
  }
  get(threadId: ThreadId): QueryReply<ThreadView> {
    try {
      return { kind: "found", value: this.view(this.load(threadId)) };
    } catch (e) {
      return { kind: "rejected", error: asContractError(e) };
    }
  }
  list(query: ThreadListQuery = {}): ThreadView[] {
    const limit = Math.min(200, Math.max(1, query.limit ?? 50));
    const all = this.repo
      .list<InternalThread>("thread/")
      .map((x) => x.value)
      .filter(
        (x) => query.archived === undefined || x.archived === query.archived,
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const start = query.after
      ? Math.max(0, all.findIndex((x) => x.threadId === query.after) + 1)
      : 0;
    return all.slice(start, start + limit).map((x) => this.view(x));
  }
  history(
    threadId: ThreadId,
    query: { beforeSeq?: Counter<"conversation">; limit?: number } = {},
  ): HistoryItemView[] {
    const thread = this.load(threadId);
    const limit = Math.min(500, Math.max(1, query.limit ?? 100));
    let seq = BigInt(query.beforeSeq ?? thread.conversationSequence);
    if (query.beforeSeq) seq--;
    const page: HistoryItemView[] = [];
    while (seq > 0n && page.length < limit) {
      const row = this.repo.get<HistoryItemView>(
        this.historyKey(threadId, seq.toString() as Counter<"conversation">),
      );
      if (row) page.push(row.value);
      seq--;
    }
    return page.reverse();
  }
  historyForUnit(
    threadId: ThreadId,
    unitId: string,
  ): HistoryItemView | undefined {
    this.load(threadId);
    const seq = this.repo.get<Counter<"conversation">>(
      `history-unit/${threadId}/${unitId}`,
    )?.value;
    return seq
      ? this.repo.get<HistoryItemView>(this.historyKey(threadId, seq))?.value
      : undefined;
  }
  executionById(
    threadId: ThreadId,
    executionId: string,
  ): ExecutionView | undefined {
    this.load(threadId);
    const sequence = this.repo.get<string>(
      this.executionIdKey(threadId, executionId),
    )?.value;
    if (!sequence) return undefined;
    return this.repo.get<ExecutionRecord>(
      this.executionKey(threadId, sequence),
    )?.value;
  }
  executionViews(
    threadId: ThreadId,
    query: { limit?: number; before?: string } = {},
  ): ExecutionView[] {
    this.load(threadId);
    let sequence = BigInt(
      this.repo.get<string>(`execution-sequence/${threadId}`)?.value ?? "0",
    );
    if (query.before) {
      const cursor = this.repo.get<string>(
        this.executionIdKey(threadId, query.before),
      )?.value;
      if (!cursor) return [];
      sequence = BigInt(cursor) - 1n;
    }
    const limit = Math.max(1, Math.min(200, query.limit ?? 50));
    const page: ExecutionView[] = [];
    while (sequence > 0n && page.length < limit) {
      const record = this.repo.get<ExecutionRecord>(
        this.executionKey(threadId, sequence.toString()),
      )?.value;
      if (record) page.push(record);
      sequence--;
    }
    return page;
  }
  updateModelSelection(
    ctx: CommandContext,
    input: {
      threadId: ThreadId;
      selection: ModelSelection;
      expectedRevision?: Revision;
    },
  ): CommandReply<ThreadView> {
    return this.control(
      ctx,
      input.threadId,
      (t) => {
        this.options.ports.models.resolve(input.selection);
        if (input.expectedRevision && t.revision !== input.expectedRevision)
          throw new DomainError(
            "conflict",
            "thread.revision_conflict",
            "Thread changed",
          );
        t.modelSelection = structuredClone(input.selection);
      },
      { kind: "update_model_selection", input },
    );
  }
  submit(
    ctx: CommandContext,
    input: SubmitMessageInput,
  ): CommandReply<{
    messageId: string;
    acceptedSeq: Counter<"conversation">;
    inboxRevision: Revision;
  }> {
    const reply = this.command(ctx, { kind: "submit", input }, () => {
      if (typeof input.messageId !== "string" || !input.messageId || input.messageId.length > 256 || typeof input.text !== "string" || !input.text.trim())
        throw new DomainError("validation", "runtime.message_invalid", "A message identity and nonempty text are required.");
      let t = this.load(input.threadId);
      if (t.archived)
        throw new DomainError(
          "conflict",
          "thread.archived",
          "Archived Thread cannot accept messages",
        );
      const previous = this.repo.get<MessageIdRecord>(
        this.inboxIdKey(input.threadId, input.messageId),
      )?.value;
      if (previous) {
        if (
          previous.payloadDigest !==
          hashJson({ text: input.text, origin: input.origin, actor: ctx.actor })
            .value
        )
          throw new DomainError(
            "conflict",
            "message.id_conflict",
            "Message ID already has different content",
          );
        return {
          messageId: previous.messageId,
          acceptedSeq: previous.seq,
          inboxRevision: previous.acceptedRevision,
        };
      }
      this.assertAcceptingNewWork();
      const messageBytes = Buffer.byteLength(input.text, "utf8");
      if (messageBytes > (this.options.maxMessageBytes ?? 1024 * 1024))
        throw new DomainError("quota", "runtime.message_bytes", "Message exceeds the Runtime input limit.");
      const pending = this.pendingInbox(input.threadId);
      if (pending.length >= (this.options.maxPendingMessages ?? 256) ||
          pending.reduce((bytes, message) => bytes + Buffer.byteLength(message.text, "utf8"), 0) + messageBytes > (this.options.maxPendingBytes ?? 8 * 1024 * 1024))
        throw new DomainError("quota", "runtime.inbox_full", "The Thread inbox is full; wait for accepted messages to be consumed.");
      const next = structuredClone(t);
      next.revision = inc(next.revision);
      next.conversationSequence = inc(next.conversationSequence);
      const seq = next.conversationSequence;
      const message = {
        messageId: input.messageId,
        text: input.text,
        origin: input.origin,
        originActor: structuredClone(ctx.actor),
        seq,
      };
      next.inboxWatermark = inc(next.inboxWatermark);
      next.requested = true;
      this.options.persistence.transaction(() => {
        const row = this.repo.get<InternalThread>(this.key(input.threadId));
        if (!row || row.value.revision !== t.revision)
          throw new DomainError(
            "conflict",
            "thread.revision_conflict",
            "Thread changed",
          );
        this.repo.put(this.key(input.threadId), next, row.revision);
        this.repo.put(
          `${this.inboxPrefix(input.threadId)}${seq}`,
          message,
          null,
        );
        this.repo.put(
          this.inboxIdKey(input.threadId, input.messageId),
          {
            messageId: input.messageId,
            seq,
            payloadDigest: hashJson({
              text: input.text,
              origin: input.origin,
              actor: ctx.actor,
            }).value,
            acceptedRevision: next.revision,
            consumed: false,
          } satisfies MessageIdRecord,
          null,
        );
        this.writeHistory(
          input.threadId,
          seq,
          "message",
          JSON.parse(
            JSON.stringify({
              messageId: input.messageId,
              text: input.text,
              origin: input.origin,
              originActor: ctx.actor,
            }),
          ),
          t.branchId,
          input.messageId,
        );
        this.options.persistence.audit.record({
          owner: owner(input.threadId),
          eventType: "runtime.message.accepted",
          notification: {
            type: "thread.invalidated",
            threadId: input.threadId,
          },
          revision: next.revision,
          operationId: ctx.operationId,
          actor: ctx.actor,
          inputDigest: hashJson(input),
          summary: { messageId: input.messageId, seq },
          usageClass: "new_work",
        });
      });
      return {
        messageId: input.messageId,
        acceptedSeq: seq,
        inboxRevision: next.revision,
      };
    });
    if (reply.kind === "committed") this.wake(input.threadId);
    return reply;
  }
  pause(ctx: CommandContext, id: ThreadId): CommandReply<ThreadView> {
    return this.control(
      ctx,
      id,
      (t) => {
        t.paused = true;
        t.blockers = t.blockers.filter((x) => x.owner !== "user");
        t.blockers.push({
          owner: "user",
          reasonCode: "thread.paused",
          since: new Date().toISOString(),
        });
        if (!t.active && !t.batch) t.displayState = "paused";
      },
      { kind: "pause", threadId: id },
    );
  }
  continue(ctx: CommandContext, id: ThreadId): CommandReply<ThreadView> {
    const r = this.control(
      ctx,
      id,
      (t) => {
        this.assertAcceptingNewWork();
        t.paused = false;
        t.blockers = t.blockers.filter((x) => x.owner !== "user");
        delete t.errorMessage;
        t.requested =
          t.requested ||
          this.pendingInbox(id).length > 0 ||
          Boolean(t.batch && t.batch.status !== "unknown");
      },
      { kind: "continue", threadId: id },
    );
    if (r.kind === "committed") {
      const attempt = this.repo.get<{
        status: "accepted" | "blocked";
        invocationId: string;
        inputDigest: string;
        branchId: string;
      }>(`auto-compact/${id}`);
      if (attempt?.value.status === "blocked")
        this.repo.delete(attempt.key, attempt.revision);
      this.wake(id);
    }
    return r;
  }
  interrupt(ctx: CommandContext, id: ThreadId): CommandReply<ThreadView> {
    const r = this.control(
      ctx,
      id,
      (t) => {
        t.interruptEpoch = inc(
          t.interruptEpoch ?? counter<"interrupt_epoch">(0),
        );
        t.paused = true;
        if (t.batch && t.batch.status !== "settled") t.batch.interrupted = true;
        t.blockers = t.blockers.filter((x) => x.owner !== "user");
        t.blockers.push({
          owner: "user",
          reasonCode: "thread.interrupting",
          since: new Date().toISOString(),
        });
      },
      { kind: "interrupt", threadId: id },
    );
    this.controllers.get(id)?.abort();
    if (r.kind === "committed") this.wake(id);
    return r;
  }
  private control(
    ctx: CommandContext,
    id: ThreadId,
    fn: (t: InternalThread) => void,
    intent: unknown = { kind: "control", id },
  ): CommandReply<ThreadView> {
    return this.command(ctx, intent, () => {
      const old = this.load(id),
        next = structuredClone(old);
      fn(next);
      next.conversationSequence = inc(next.conversationSequence);
      this.writeHistory(
        id,
        next.conversationSequence,
        "control",
        JSON.parse(
          JSON.stringify({ kind: (intent as any)?.kind ?? "control" }),
        ),
      );
      this.save(old, next, ctx, "runtime.thread.control");
      return this.view(next);
    });
  }
  retry(
    ctx: CommandContext,
    input: { threadId: ThreadId; failedInvocationId: string },
  ): CommandReply<ThreadView> {
    const r = this.control(
      ctx,
      input.threadId,
      (t) => {
        this.assertAcceptingNewWork();
        if (t.lastFailedInvocationId !== input.failedInvocationId)
          throw new DomainError(
            "conflict",
            "model.retry_stale",
            "Failed invocation is no longer retryable",
          );
        delete t.lastFailedInvocationId;
        t.blockers = t.blockers.filter((b) => b.owner !== "model");
        t.requested = true;
        t.paused = false;
      },
      { kind: "retry", input },
    );
    if (r.kind === "committed") this.wake(input.threadId);
    return r;
  }
  rename(
    ctx: CommandContext,
    input: { threadId: ThreadId; title: string; expectedRevision?: Revision },
  ): CommandReply<ThreadView> {
    return this.control(
      ctx,
      input.threadId,
      (t) => {
        if (input.expectedRevision && t.revision !== input.expectedRevision)
          throw new DomainError(
            "conflict",
            "thread.revision_conflict",
            "Thread changed",
          );
        t.title = input.title;
      },
      { kind: "rename", input },
    );
  }
  archive(ctx: CommandContext, id: ThreadId): CommandReply<ThreadView> {
    return this.control(
      ctx,
      id,
      (t) => {
        if (
          t.active ||
          (t.batch && !["settled", "interrupted"].includes(t.batch.status))
        )
          throw new DomainError(
            "busy",
            "thread.active",
            "Active Thread cannot be archived",
          );
        t.archived = true;
        t.archivedAt = new Date().toISOString();
        t.displayState = "archived";
      },
      { kind: "archive", threadId: id },
    );
  }
  restore(ctx: CommandContext, id: ThreadId): CommandReply<ThreadView> {
    const reply = this.control(
      ctx,
      id,
      (t) => {
        this.assertAcceptingNewWork();
        t.archived = false;
        t.archivedAt = null;
        t.displayState = t.paused ? "paused" : "idle";
      },
      { kind: "restore", threadId: id },
    );
    if (reply.kind === "committed") this.wake(id);
    return reply;
  }
  rewind(
    ctx: CommandContext,
    input: {
      threadId: ThreadId;
      throughUnitId: string;
      expectedRevision: Revision;
      confirmedInboxWatermark: Counter<"inbox">;
    },
  ): CommandReply<ThreadView> {
    const reply = this.command(ctx, { kind: "rewind", input }, () => {
      this.assertAcceptingNewWork();
      const old = this.load(input.threadId);
      if (old.active || (old.batch && old.batch.status !== "settled"))
        throw new DomainError("busy", "thread.active", "Cannot rewind");
      if (old.revision !== input.expectedRevision)
        throw new DomainError(
          "conflict",
          "thread.revision_conflict",
          "Thread changed",
        );
      if (old.inboxWatermark !== input.confirmedInboxWatermark)
        throw new DomainError(
          "conflict",
          "thread.inbox_changed",
          "New messages arrived after rewind preview",
        );
      const branchId = newId("branch");
      return this.options.persistence.transaction(() => {
        const contextView = this.options.ports.context.readView({
          threadId: input.threadId,
          branchId: old.branchId,
        });
        this.options.ports.context.forkBranch({
          threadId: input.threadId,
          branchId,
          throughUnitId: input.throughUnitId,
          expectedRevision: contextView.contextRevision,
        });
        const next = structuredClone(old);
        next.branchId = branchId;
        next.requested = true;
        const saved = this.save(old, next, ctx, "runtime.thread.rewound");
        return this.view(saved);
      });
    });
    if (reply.kind === "committed") this.wake(input.threadId);
    return reply;
  }
  async compact(
    ctx: CommandContext,
    input: { threadId: ThreadId; modelSelection?: ModelSelection },
  ): Promise<CommandReply<{ revision: Revision; summary: string }>> {
    if (this.draining)
      return {
        kind: "rejected",
        error: asContractError(
          new DomainError(
            "unavailable",
            "runtime.draining",
            "Runtime is draining for deployment; new work is temporarily unavailable.",
          ),
        ),
      };
    this.activeCompactions++;
    try {
      const thread = this.load(input.threadId);
      const view = this.options.ports.context.readView({
        threadId: thread.threadId,
        branchId: thread.branchId,
      });
      const producerId = `compact-${ctx.operationId}`;
      const existing = view.units.find(
        (unit) =>
          unit.kind === "summary" &&
          (unit.body as any).evidence?.producerInvocationId === producerId,
      );
      if (existing)
        return {
          kind: "committed",
          operation: {
            owner: {
              moduleId: "runtime",
              entityType: "compact",
              entityId: thread.threadId,
            },
            operationId: ctx.operationId,
          },
          value: {
            revision: view.contextRevision,
            summary: String((existing.body as any).text ?? ""),
          },
          duplicate: true,
        };
      const units = view.units.filter(
        (unit) =>
          unit.kind === "message" ||
          unit.kind === "summary" ||
          (unit.kind === "model_round" && Boolean((unit.body as any).closed)),
      );
      if (units.length < 3)
        throw new DomainError(
          "validation",
          "context.compact_too_small",
          "Not enough context to compact",
        );
      const selection = input.modelSelection ?? thread.modelSelection;
      this.options.ports.models.resolve(selection);
      const toolSnapshot = this.options.ports.dispatcher.freezeTools(
        thread.threadId,
        this.agentActor(thread.threadId),
        view.sources,
      );
      const prepared = await this.preparePrompt(
        thread.threadId,
        this.agentActor(thread.threadId),
        view,
        selection,
        toolSnapshot,
      );
      prepared.prompt.cacheScopeRef = `thread:${thread.threadId}`;
      this.assertPromptMediaSupported(selection, prepared.prompt);
      const invocationId = producerId;
      const invocation: ModelInvocation = {
        invocationId,
        operationId: ctx.operationId,
        purpose: "runtime_compact",
        selection,
        targetRef: this.options.ports.models.freeze(invocationId, selection),
        prompt: {
          ...prepared.prompt,
          systemText: [
            prepared.prompt.systemText,
            "Summarize the supplied conversation faithfully. Preserve decisions, constraints, names, and unresolved questions. Return only the summary.",
          ]
            .filter(Boolean)
            .join("\n\n"),
        },
        inputDigest: hashJson({
          base: prepared.inputDigest,
          tools: toolSnapshot.map((x) => x.descriptor),
          purpose: "compact",
        }),
        sources: prepared.sources,
        applicationOwner: owner(thread.threadId),
        contextLayout: view.units.map(({ unitId, digest }) => ({
          unitId,
          digest,
        })),
        projectionDigest: prepared.projectionDigest,
      };
      const result = await this.options.ports.models.complete(invocation, {
        signal: new AbortController().signal,
      });
      this.accounting.observe({
        threadId: thread.threadId,
        invocationId,
        purpose: "runtime_compact",
        selection,
        adapterId: selection.adapterId,
        prompt: invocation.prompt,
        inputDigest: invocation.inputDigest,
        contextRevision: view.contextRevision,
        projectionDigest: prepared.projectionDigest,
        unitLayout: invocation.contextLayout ?? [],
        sources: prepared.sources,
        usage: result.usage,
      });
      if (result.finish === "output_limit" || result.toolCalls.length)
        throw new DomainError(
          "validation",
          "context.compact_incomplete",
          "Compact result was incomplete",
        );
      const summary = result.text;
      const selected = units.slice(0, Math.max(1, units.length - 2));
      let revision: Revision;
      this.options.persistence.transaction(() => {
        revision = this.options.ports.context.replaceRange({
          threadId: thread.threadId,
          branchId: thread.branchId,
          unitIds: selected.map((unit) => unit.unitId),
          expectedDigests: selected.map((unit) => unit.digest),
          summary: {
            text: summary,
            evidence: {
              directInputs: selected.flatMap((unit) => unit.sourceRefs),
              transitiveSources: view.sources,
              sourceUpperBound: view.inboxWatermark,
              producerInvocationId: invocation.invocationId,
              formatRef: "summary/v1",
            },
            source: {
              owner: {
                moduleId: "model",
                entityType: "invocation",
                entityId: invocation.invocationId,
              },
              itemId: invocation.invocationId,
              digest: hashJson(result),
            },
          },
        });
        this.options.persistence.audit.record({
          owner: owner(thread.threadId),
          eventType: "runtime.context.compacted",
          operationId: ctx.operationId,
          actor: ctx.actor,
          inputDigest: hashJson({
            prompt: invocation.prompt,
            tools: toolSnapshot.map((x) => x.descriptor),
          }),
          resultDigest: hashJson(result),
          summary: { revision },
        });
      });
      return {
        kind: "committed",
        operation: {
          owner: {
            moduleId: "runtime",
            entityType: "compact",
            entityId: thread.threadId,
          },
          operationId: ctx.operationId,
        },
        value: { revision: revision!, summary },
        duplicate: false,
      };
    } catch (error) {
      try {
        this.options.ports.models.releaseFrozenTarget?.(
          `compact-${ctx.operationId}`,
        );
      } catch {
        /* preserve the compact failure */
      }
      return { kind: "rejected", error: asContractError(error) };
    } finally {
      this.activeCompactions = Math.max(0, this.activeCompactions - 1);
    }
  }
  private assertAcceptingNewWork(): void {
    if (this.draining)
      throw new DomainError(
        "unavailable",
        "runtime.draining",
        "Runtime is draining for deployment; new work is temporarily unavailable.",
      );
  }
  beginDeploymentDrain(): RuntimeDeploymentDrainStatus {
    for (const { value: thread } of this.repo.list<InternalThread>("thread/"))
      if (
        thread.active ||
        (!thread.archived && !thread.paused && !thread.blockers.length &&
          (thread.requested || this.pendingInbox(thread.threadId).length > 0))
      )
        this.wake(thread.threadId);
    this.draining = true;
    return this.deploymentDrainStatus();
  }
  cancelDeploymentDrain(): RuntimeDeploymentDrainStatus {
    this.draining = false;
    if (this.started && !this.closed) {
      for (const row of this.repo.list<InternalThread>("thread/"))
        if (row.value.active || (row.value.requested && !row.value.paused))
          this.wake(row.value.threadId);
      void this.reconcileUncertain();
    }
    return this.deploymentDrainStatus();
  }
  deploymentDrainStatus(): RuntimeDeploymentDrainStatus {
    const threads = this.repo.list<InternalThread>("thread/").map((row) => row.value);
    let pendingInboxMessages = 0;
    let runnableThreads = 0;
    for (const thread of threads) {
      const pendingCount = this.pendingInbox(thread.threadId).length;
      pendingInboxMessages += pendingCount;
      if (
        !thread.archived &&
        !thread.paused &&
        !thread.blockers.length &&
        (thread.requested || pendingCount > 0)
      )
        runnableThreads++;
    }
    const activeWorkers = this.workers.size;
    const reconciling = this.reconcileWorker !== undefined;
    const activeModelCalls = this.activeModelSlots;
    const queuedModelWaiters = this.modelWaiters.length;
    const activeCompactions = this.activeCompactions;
    const persistedActiveSteps = threads.filter((thread) => thread.active).length;
    const persistedUnsettledBatches = threads.filter(
      (thread) => thread.batch && thread.batch.status !== "settled",
    ).length;
    const blockers: string[] = [];
    if (activeWorkers) blockers.push(`runtime.workers_active:${activeWorkers}`);
    if (reconciling) blockers.push("runtime.reconciliation_active");
    if (activeModelCalls)
      blockers.push(`runtime.model_calls_active:${activeModelCalls}`);
    if (queuedModelWaiters)
      blockers.push(`runtime.model_waiters:${queuedModelWaiters}`);
    if (activeCompactions)
      blockers.push(`runtime.compactions_active:${activeCompactions}`);
    if (persistedActiveSteps)
      blockers.push(`runtime.persisted_active_steps:${persistedActiveSteps}`);
    if (persistedUnsettledBatches)
      blockers.push(
        `runtime.persisted_unsettled_batches:${persistedUnsettledBatches}`,
      );
    if (pendingInboxMessages)
      blockers.push(`runtime.pending_inbox_messages:${pendingInboxMessages}`);
    if (runnableThreads)
      blockers.push(`runtime.runnable_threads:${runnableThreads}`);
    return {
      scope: "thread-coordinator",
      draining: this.draining,
      ready: blockers.length === 0,
      blockers,
      activeWorkers,
      reconciling,
      activeModelCalls,
      queuedModelWaiters,
      activeCompactions,
      persistedActiveSteps,
      persistedUnsettledBatches,
      pendingInboxMessages,
      runnableThreads,
    };
  }
  wake(threadId: ThreadId): void {
    if (
      this.closed ||
      !this.started ||
      this.draining ||
      this.workers.has(threadId)
    )
      return;
    const task = this.run(threadId)
      .catch(() => {
        try {
          const current = this.load(threadId);
          if (current.active) {
            const next = structuredClone(current);
            delete next.active;
            next.requested = false;
            next.lastFailedInvocationId = current.active.invocationId;
            next.displayState = "model_error";
            next.blockers.push({
              owner: "runtime",
              reasonCode: "runtime.step_failed",
              since: new Date().toISOString(),
            });
            this.save(
              current,
              next,
              undefined,
              "runtime.step.failed",
              "control",
            );
          }
        } catch {
          /* repository failure cannot be safely repaired in-process */
        }
      })
      .finally(() => {
        this.workers.delete(threadId);
        const t = this.repo.get<InternalThread>(this.key(threadId))?.value;
        if (
          (t?.active ||
            (t?.requested &&
              (!t.paused ||
                Boolean(
                  t.batch &&
                  t.batch.status !== "unknown" &&
                  t.batch.status !== "settled",
                )))) &&
          !this.closed &&
          !this.draining
        )
          this.wake(threadId);
      });
    this.workers.set(threadId, task);
  }
  /** A restored snapshot is historical evidence, never permission to replay unobserved effects. */
  quarantineRestoredThreads(recoveryEpoch: string): void {
    if (this.started || recoveryEpoch !== this.options.persistence.authority.recoveryEpoch)
      throw new DomainError("conflict", "runtime.recovery_boundary", "Recovery must be isolated before Runtime starts.");
    const key = `restore-isolation/${recoveryEpoch}`;
    if (this.repo.get(key)) return;
    this.options.persistence.transaction(() => {
      for (const row of this.repo.list<InternalThread>("thread/")) {
        const old = row.value, next = structuredClone(old);
        next.paused = true;
        next.requested = false;
        next.blockers = next.blockers.filter(item => item.owner !== "user");
        next.blockers.push({owner: "user", reasonCode: "thread.restored_paused", since: new Date().toISOString()});
        if (next.active) {
          const active = next.active;
          this.setExecution(next.threadId, {
            executionId: active.primaryExecutionId, threadId: next.threadId,
            kind: "model", invocationId: active.invocationId, state: "unknown",
            primaryModelSelection: active.invocation.selection,
            error: {category: "unavailable", code: "model.snapshot_result_unknown", message: "The snapshot cannot confirm the last model result; it will not be replayed."},
          });
          delete next.active;
          delete next.activeStepId;
        }
        if (next.batch && (next.batch.status !== "settled" || next.batch.calls.some(call => !next.batch!.outcomes[call.executionId] || next.batch!.outcomes[call.executionId]?.effectCertainty === "unknown"))) {
          next.batch.status = "unknown";
          next.blockers.push({owner: "recovery", reasonCode: "tool.snapshot_effect_unknown", since: new Date().toISOString()});
          for (const call of next.batch.calls) if (!next.batch.outcomes[call.executionId]) {
            this.setExecution(next.threadId, {executionId: call.executionId, threadId: next.threadId,
              kind: "tool", invocationId: next.batch.invocationId, state: "unknown", batchId: next.batch.id,
              callId: call.callId, toolName: call.tool.name, arguments: call.actualArguments});
          }
        }
        next.displayState = next.archived ? "archived" : "paused";
        this.save(old, next, undefined, "runtime.snapshot.quarantined", "control");
      }
      this.repo.put(key, {recoveryEpoch, createdAt: new Date().toISOString()}, null);
    });
  }
  start(): void {
    if (this.closed)
      throw new DomainError(
        "unavailable",
        "runtime.closed",
        "Runtime is closed",
      );
    if (this.started) return;
    this.started = true;
    for (const row of this.repo.list<InternalThread>("thread/"))
      if (row.value.active || (row.value.requested && !row.value.paused))
        this.wake(row.value.threadId);
    void this.reconcileUncertain();
  }
  recover(): void {
    this.start();
  }
  async reconcileUncertain(input: { limit?: number } = {}): Promise<void> {
    if (this.closed || !this.started) return;
    if (this.reconcileWorker) return this.reconcileWorker;
    if (this.draining) return;
    const limit = Math.max(1, Math.min(16, input.limit ?? 16));
    const candidates = this.repo
      .list<InternalThread>("thread/")
      .map((row) => row.value)
      .filter(
        (thread) =>
          !thread.archived &&
          !thread.blockers.some(item => item.reasonCode === "tool.snapshot_effect_unknown") &&
          thread.batch &&
          ["unknown", "interrupted"].includes(thread.batch.status),
      )
      .filter((thread) => !this.workers.has(thread.threadId))
      .slice(0, limit)
      .map((thread) => thread.threadId);
    let cursor = 0;
    const worker = async () => {
      while (!this.closed) {
        const index = cursor++;
        if (index >= candidates.length) return;
        const threadId = candidates[index]!;
        const current = this.repo.get<InternalThread>(
          this.key(threadId),
        )?.value;
        if (
          !current?.batch ||
          !["unknown", "interrupted"].includes(current.batch.status)
        )
          continue;
        try {
          await this.runBatch(current, true);
        } catch {
          await this.markBatchUnknown(threadId, "tool.recovery_unobserved");
        }
        const updated = this.repo.get<InternalThread>(
          this.key(threadId),
        )?.value;
        if (updated?.batch?.status === "settled" && !updated.paused)
          this.wake(threadId);
      }
    };
    this.reconcileWorker = Promise.all([worker(), worker()])
      .then(() => undefined)
      .finally(() => {
        this.reconcileWorker = undefined;
      });
    return this.reconcileWorker;
  }
  private async run(id: ThreadId): Promise<void> {
    for (;;) {
      if (this.closed) return;
      let t: InternalThread;
      try {
        t = this.load(id);
      } catch {
        return;
      }
      if (t.archived) return;
      if (t.active) {
        await this.resumeActive(t);
        continue;
      }
      if (t.pendingContinuation && !t.paused && !t.blockers.length) {
        const old = t,
          next = structuredClone(t);
        delete next.pendingContinuation;
        next.requested = true;
        t = this.save(
          old,
          next,
          undefined,
          "runtime.continuation.consumed",
          "control",
        );
        continue;
      }
      if (
        !t.requested ||
        (t.paused && (!t.batch || t.batch.status === "settled")) ||
        (t.blockers.length && !t.batch)
      )
        return;
      if (t.batch?.status === "unknown") return;
      if (t.batch && t.batch.status !== "settled") {
        await this.runBatch(t);
        continue;
      }
      if (t.active) return;
      const pending = this.pendingInbox(id);
      const stepId = newId("step"),
        invocationId = newId("invocation"),
        primaryExecutionId = newId("execution"),
        controller = new AbortController();
      this.controllers.set(id, controller);
      const old = t,
        next = structuredClone(t);
      next.loopEpoch = inc(next.loopEpoch);
      next.displayState = "running";
      next.requested = true;
      this.options.persistence.transaction(() => {
        this.save(old, next, undefined, "runtime.step.prepared", "new_work");
        for (const message of pending) {
          this.options.ports.context.appendMessage({
            threadId: id,
            message: {
              messageId: message.messageId,
              acceptedSeq: message.seq,
              text: message.text,
              source: {
                owner: {
                  moduleId: "runtime",
                  entityType: "message",
                  entityId: message.messageId,
                },
                itemId: message.messageId,
                digest: hashJson({
                  text: message.text,
                  origin: message.origin,
                  actor: message.originActor,
                }),
              },
              ...(message.originActor.kind !== "user" &&
              message.originActor.originOwner
                ? {
                    provenanceSource: {
                      owner: message.originActor.originOwner,
                      itemId: message.messageId,
                      digest: hashJson({
                        text: message.text,
                        origin: message.origin,
                        actor: message.originActor,
                      }),
                    },
                  }
                : {}),
            },
          });
          const inboxKey = `${this.inboxPrefix(id)}${message.seq}`;
          const row = this.repo.get<InboxItem>(inboxKey);
          if (row) this.repo.delete(inboxKey, row.revision);
          const idKey = this.inboxIdKey(id, message.messageId);
          const idRow = this.repo.get<MessageIdRecord>(idKey);
          if (idRow)
            this.repo.put(
              idKey,
              { ...idRow.value, consumed: true },
              idRow.revision,
            );
        }
      });
      try {
        try {
          await this.options.ports.beforePrimaryModel?.({
            threadId: id,
            actor: structuredClone(t.actor),
            selection: structuredClone(t.modelSelection),
          });
        } catch {
          /* A preparation plugin failure must not turn a model step into a failed call. */
        }
        await this.maybeAutoCompact(id);
        const context = this.options.ports.context.readView({
          threadId: id,
          branchId: t.branchId,
          inputWatermark: t.inboxWatermark,
        });
        const toolSnapshot = this.options.ports.dispatcher.freezeTools(
          id,
          this.agentActor(id),
          context.sources,
        );
        const prepared = await this.preparePrompt(
          id,
          this.agentActor(id),
          context,
          t.modelSelection,
          toolSnapshot,
        );
        prepared.prompt.cacheScopeRef = `thread:${id}`;
        const invocation: ModelInvocation = {
          invocationId,
          operationId: newId("op"),
          purpose: "primary",
          selection: t.modelSelection,
          targetRef: this.options.ports.models.freeze(
            invocationId,
            t.modelSelection,
          ),
          prompt: prepared.prompt,
          inputDigest: prepared.inputDigest,
          sources: prepared.sources,
          applicationOwner: owner(id),
          primaryExecutionId,
          contextLayout: context.units.map(({ unitId, digest }) => ({
            unitId,
            digest,
          })),
          projectionDigest: prepared.projectionDigest,
        };
        const activeOld = this.load(id),
          activeNext = structuredClone(activeOld);
        activeNext.active = {
          id: stepId,
          invocationId,
          primaryExecutionId,
          projectionThrough: t.conversationSequence,
          invocation,
          toolSnapshot: structuredClone(toolSnapshot),
        };
        activeNext.requested = false;
        this.options.persistence.transaction(() => {
          this.save(
            activeOld,
            activeNext,
            undefined,
            "runtime.model.started",
            "new_work",
          );
          this.setExecution(id, {
            executionId: primaryExecutionId,
            threadId: id,
            kind: "model",
            invocationId,
            state: "running",
            primaryModelSelection: structuredClone(t.modelSelection),
            purpose: invocation.purpose,
            inputDigest: invocation.inputDigest,
            sources: structuredClone(invocation.sources),
            projectionThrough: t.conversationSequence,
          });
        });
        const result = await this.completeModel(invocation, {
          signal: controller.signal,
          onDraft: (event) => this.emitDraft(id, primaryExecutionId, event),
        });
        this.accounting.observe({
          threadId: id,
          invocationId,
          purpose: "primary",
          selection: invocation.selection,
          adapterId: invocation.selection.adapterId,
          prompt: invocation.prompt,
          inputDigest: invocation.inputDigest,
          contextRevision: context.contextRevision,
          ...(invocation.projectionDigest
            ? { projectionDigest: invocation.projectionDigest }
            : {}),
          unitLayout: invocation.contextLayout ?? [],
          sources: invocation.sources,
          usage: result.usage,
        });
        this.commitModelResult(id, stepId, result);
        if (result.finish === "output_limit") return;
        if (!result.toolCalls.length)
          await this.applyContinuation(id, invocationId);
      } catch (error) {
        try {
          this.options.ports.models.releaseFrozenTarget?.(invocationId);
        } catch {
          /* preserve the model failure */
        }
        const prev = this.load(id),
          saved = structuredClone(prev);
        const detached = controller.signal.reason === RUNTIME_DETACH;
        delete saved.active;
        if (!detached) saved.lastFailedInvocationId = invocationId;
        saved.errorMessage =
          error instanceof Error ? error.message : "Model call failed";
        saved.blockers = saved.blockers.filter((x) => x.owner !== "model");
        saved.blockers.push({
          owner: "model",
          reasonCode: detached
            ? "model.recovery_unconfirmed"
            : controller.signal.aborted
              ? "model.interrupted"
              : "model.call_failed",
          since: new Date().toISOString(),
        });
        saved.displayState = detached
          ? "waiting"
          : controller.signal.aborted
            ? "paused"
            : "model_error";
        saved.requested = false;
        this.options.persistence.transaction(() => {
          this.setExecution(id, {
            executionId: primaryExecutionId,
            threadId: id,
            kind: "model",
            invocationId,
            state: detached
              ? "unknown"
              : controller.signal.aborted
                ? "interrupted"
                : "failed",
            primaryModelSelection: structuredClone(t.modelSelection),
            projectionThrough: t.conversationSequence,
            error: {
              category: "internal",
              code: detached
                ? "model.recovery_unconfirmed"
                : controller.signal.aborted
                  ? "model.interrupted"
                  : "model.call_failed",
              message: saved.errorMessage ?? "Model call failed",
            },
          });
          this.save(
            prev,
            saved,
            undefined,
            controller.signal.aborted
              ? "runtime.model.interrupted"
              : "runtime.model.failed",
            "control",
          );
        });
        return;
      } finally {
        this.controllers.delete(id);
      }
    }
  }
  private commitModelResult(
    threadId: ThreadId,
    stepId: string,
    result: ModelCompletion,
  ): void {
    const current = this.load(threadId),
      active = current.active;
    if (
      !active ||
      active.id !== stepId ||
      result.invocationId !== active.invocationId
    )
      return;
    const { invocationId, primaryExecutionId } = active;
    if (result.finish === "output_limit" && result.toolCalls.length)
      throw new DomainError(
        "validation",
        "model.partial_calls",
        "Output-limited response contained tool calls.",
      );
    const calls: FixedToolCall[] =
      result.finish === "output_limit"
        ? []
        : result.toolCalls.map((call) => {
            const tool = active.toolSnapshot.find(
              (x) => x.modelTool.name === call.name,
            )?.descriptor;
            if (!tool)
              throw new DomainError(
                "validation",
                "tool.not_in_frozen_surface",
                `Model returned unavailable tool ${call.name}`,
              );
            return {
              executionId: newId("execution"),
              invocationId,
              batchId: `batch-${invocationId}`,
              callId: call.callId,
              actor: this.agentActor(threadId),
              threadId,
              tool: structuredClone(tool),
              actualArguments: call.arguments,
              inputDigest: hashJson({
                tool: tool.toolId,
                args: call.arguments,
              }),
            };
          });
    const assistant = JSON.parse(
      JSON.stringify({
        invocationId,
        text: result.text,
        toolCalls: result.toolCalls,
        finish: result.finish,
        usage: result.usage,
      }),
    ) as JsonObject;
    this.options.persistence.transaction(() => {
      if (result.finish !== "output_limit")
        this.options.ports.context.openRound({
          threadId,
          round: {
            roundId: invocationId,
            invocationId,
            assistant,
            sources: structuredClone(active.invocation.sources),
            slots: calls.map((call) => ({ call })),
            closed: calls.length === 0,
            ...(result.replay
              ? {
                  replay: {
                    format: result.replay.format,
                    modelIdentity: result.replay.modelIdentity,
                    content: result.replay.content,
                    owner: result.replay.owner,
                  },
                }
              : {}),
          },
        });
      const prev = this.load(threadId),
        saved = structuredClone(prev);
      if (saved.active?.id !== stepId)
        throw new DomainError(
          "conflict",
          "runtime.step_superseded",
          "Model result belongs to an older step.",
        );
      saved.conversationSequence = inc(saved.conversationSequence);
      this.writeHistory(
        threadId,
        saved.conversationSequence,
        result.finish === "output_limit" ? "control" : "assistant",
        JSON.parse(
          JSON.stringify(
            result.finish === "output_limit"
              ? {
                  kind: "model_output_limit",
                  invocationId,
                  primaryExecutionId,
                  text: result.text,
                  finish: result.finish,
                }
              : {
                  invocationId,
                  primaryExecutionId,
                  text: result.text,
                  toolCalls: result.toolCalls.map((call) => ({
                    ...call,
                    executionId: calls.find(
                      (toolCall) => toolCall.callId === call.callId,
                    )?.executionId,
                  })),
                  finish: result.finish,
                  usage: result.usage,
                  ...(result.reasoningSummary
                    ? { reasoningSummary: result.reasoningSummary }
                    : {}),
                },
          ),
        ),
        saved.branchId,
        result.finish === "output_limit" ? undefined : invocationId,
      );
      this.setExecution(threadId, {
        executionId: primaryExecutionId,
        threadId,
        kind: "model",
        invocationId,
        state: result.finish === "output_limit" ? "failed" : "completed",
        primaryModelSelection: structuredClone(active.invocation.selection),
        purpose: active.invocation.purpose,
        inputDigest: active.invocation.inputDigest,
        sources: structuredClone(active.invocation.sources),
        projectionThrough: active.projectionThrough,
        ...(result.finish === "output_limit"
          ? {}
          : { assistantSeq: saved.conversationSequence }),
        ...(result.finish === "output_limit"
          ? {
              error: {
                category: "validation",
                code: "model.output_limit",
                message: "Model output reached its limit.",
              },
            }
          : { result: result.text }),
      });
      delete saved.active;
      if (result.finish === "output_limit") {
        saved.lastFailedInvocationId = invocationId;
        saved.errorMessage = "Model output reached its limit.";
        saved.blockers.push({
          owner: "model",
          reasonCode: "model.output_limit",
          since: new Date().toISOString(),
        });
        saved.displayState = "model_error";
        saved.requested = false;
      } else if (calls.length) {
        saved.batch = {
          id: `batch-${invocationId}`,
          invocationId,
          calls,
          outcomes: {},
          status: "pending",
          sources: structuredClone(active.invocation.sources),
        };
        for (const call of calls)
          this.setExecution(threadId, {
            executionId: call.executionId,
            threadId,
            kind: "tool",
            invocationId,
            batchId: call.batchId,
            callId: call.callId,
            toolName: call.tool.name,
            arguments: structuredClone(call.actualArguments),
            state: "pending",
            primaryModelSelection: structuredClone(active.invocation.selection),
          });
        saved.displayState = "running";
        saved.requested = true;
      } else {
        saved.displayState = saved.paused ? "paused" : "idle";
        saved.requested = this.pendingInbox(threadId).length > 0;
      }
      this.save(prev, saved, undefined, "runtime.model.committed", "control");
      if (result.finish !== "output_limit")
        this.options.persistence.audit.record({
          owner: owner(threadId),
          eventType: "runtime.assistant.committed",
          operationId: active.invocation.operationId,
          actor: current.actor,
          revision: saved.revision,
          notification: {
            type: "thread.assistant_committed",
            threadId,
            invocationId,
            primaryExecutionId,
          },
          summary: {
            invocationId,
            primaryExecutionId,
            branchId: saved.branchId,
          },
          usageClass: "control",
        });
    });
    if (result.finish !== "output_limit") {
      const input = this.options.ports.context.readView({
        threadId,
        branchId: current.branchId,
      });
      const firstUserMessage = input.units.find(
        (unit) => unit.kind === "message",
      )?.body.text;
      queueMicrotask(() => {
        void Promise.resolve(
          this.options.ports.onAssistantCommitted?.({
            threadId,
            invocationId,
            ...(typeof firstUserMessage === "string"
              ? { firstUserMessage }
              : {}),
            text: result.text,
          }),
        ).catch(() => undefined);
      });
    }
  }
  private async resumeActive(thread: InternalThread): Promise<void> {
    const active = thread.active;
    if (!active) return;
    const controller = new AbortController();
    this.controllers.set(thread.threadId, controller);
    try {
      const result = await this.completeModel(active.invocation, {
        signal: controller.signal,
        onDraft: (event) =>
          this.emitDraft(thread.threadId, active.primaryExecutionId, event),
      });
      this.commitModelResult(thread.threadId, active.id, result);
      if (result.finish !== "output_limit" && !result.toolCalls.length)
        await this.applyContinuation(thread.threadId, active.invocationId);
    } catch (error) {
      const prev = this.load(thread.threadId);
      if (prev.active?.id !== active.id) return;
      const detached = controller.signal.reason === RUNTIME_DETACH;
      const next = structuredClone(prev);
      delete next.active;
      next.lastFailedInvocationId = active.invocationId;
      next.errorMessage =
        error instanceof Error ? error.message : "Model result recovery failed";
      next.blockers = next.blockers.filter((b) => b.owner !== "model");
      next.blockers.push({
        owner: "model",
        reasonCode: "model.recovery_unconfirmed",
        since: new Date().toISOString(),
      });
      next.displayState = detached ? "waiting" : "model_error";
      next.requested = false;
      this.options.persistence.transaction(() => {
        this.setExecution(thread.threadId, {
          executionId: active.primaryExecutionId,
          threadId: thread.threadId,
          kind: "model",
          invocationId: active.invocationId,
          state: detached ? "unknown" : "failed",
          primaryModelSelection: structuredClone(active.invocation.selection),
          purpose: active.invocation.purpose,
          inputDigest: active.invocation.inputDigest,
          sources: structuredClone(active.invocation.sources),
          projectionThrough: active.projectionThrough,
          error: {
            category: "unavailable",
            code: "model.recovery_unconfirmed",
            message: next.errorMessage ?? "Model result recovery failed",
          },
        });
        this.save(
          prev,
          next,
          undefined,
          "runtime.model.recovery_unconfirmed",
          "control",
        );
      });
    } finally {
      this.controllers.delete(thread.threadId);
    }
  }
  private async applyContinuation(
    threadId: ThreadId,
    closedInvocationId: string,
  ): Promise<void> {
    if (!this.options.ports.continuation) return;
    try {
      const demand = await this.options.ports.continuation.boundary({
        threadId,
        closedInvocationId,
      });
      if (!demand.required) return;
      const current = this.load(threadId),
        next = structuredClone(current);
      next.pendingContinuation = {
        closedInvocationId,
        sources: structuredClone(demand.sources),
      };
      next.requested = true;
      this.save(
        current,
        next,
        undefined,
        "runtime.continuation.requested",
        "control",
      );
    } catch {
      const current = this.load(threadId),
        next = structuredClone(current);
      next.blockers = next.blockers.filter((b) => b.owner !== "continuation");
      next.blockers.push({
        owner: "continuation",
        reasonCode: "continuation.boundary_failed",
        since: new Date().toISOString(),
      });
      next.displayState = "waiting";
      next.requested = false;
      this.save(
        current,
        next,
        undefined,
        "runtime.continuation.failed",
        "control",
      );
    }
  }
  private async preparePrompt(
    threadId: ThreadId,
    actor: ActorRef,
    context: import("../context/contracts.js").ContextReadView,
    selection: ModelSelection,
    toolSnapshot: Array<{
      modelTool: ModelTool;
      descriptor: import("../contracts/tool.js").ToolDescriptor;
    }>,
  ): Promise<{
    prompt: ModelPrompt;
    inputDigest: Digest;
    sources: SourceRef[];
    projectionDigest: Digest;
  }> {
    const projection = (await this.options.ports.projection?.project({
      threadId,
      actor,
      context,
    })) ?? { systemAdditions: [], contributions: [] };
    const turns: PromptTurn[] = [];
    const contributions = (placement: "before_history" | "after_history") =>
      projection.contributions
        .filter((c) => c.placement === placement)
        .map((c) => ({
          kind: "message" as const,
          role: "user" as const,
          text: c.text,
          ...(c.media?.length ? { media: structuredClone(c.media) } : {}),
        }));
    turns.push(...contributions("before_history"));
    for (const unit of context.units) {
      const body = unit.body as Record<string, any>;
      if (unit.kind === "message")
        turns.push({
          kind: "message",
          role: "user",
          text: String(body.text ?? ""),
          ...(body.replay ? { replay: body.replay } : {}),
        });
      else if (unit.kind === "summary")
        turns.push({
          kind: "message",
          role: "user",
          text: `Earlier conversation summary:\n${String(body.text ?? "")}`,
        });
      else if (unit.kind === "model_round") {
        const assistant = body.assistant ?? {};
        const slots = Array.isArray(body.slots) ? body.slots : [];
        const calls = slots.map((slot: any) => ({
          callId: String(slot.callId ?? ""),
          name: String(slot.name ?? ""),
          arguments: slot.arguments ?? {},
        }));
        if (calls.length)
          turns.push({
            kind: "assistant_calls",
            invocationId: String(body.invocationId ?? unit.unitId),
            text: String(assistant.text ?? ""),
            calls,
            ...(body.replay ? { replay: body.replay } : {}),
          });
        else if (typeof assistant.text === "string" && assistant.text)
          turns.push({
            kind: "message",
            role: "assistant",
            text: assistant.text,
            ...(body.replay ? { replay: body.replay } : {}),
          });
        for (const slot of slots) {
          if (!slot.outcome) continue;
          const outcome = slot.outcome;
          let text = "";
          if (outcome.status === "completed")
            text =
              typeof outcome.result.value === "string"
                ? outcome.result.value
                : JSON.stringify(outcome.result.value);
          else text = JSON.stringify(outcome);
          const invocationId = String(body.invocationId ?? unit.unitId);
          const callId = String(slot.callId ?? "");
          const attachment = projection.toolResultMedia?.find(
            (item) =>
              item.invocationId === invocationId && item.callId === callId,
          );
          if (attachment?.notice) text = `${text}\n${attachment.notice}`;
          turns.push({
            kind: "tool_result",
            invocationId,
            callId,
            toolName: String(slot.name ?? ""),
            text,
            ...(attachment?.media.length
              ? { media: structuredClone(attachment.media) }
              : {}),
          });
        }
      }
    }
    turns.push(...contributions("after_history"));
    const tools = [...toolSnapshot.map((item) => item.modelTool)];
    const prompt: ModelPrompt = {
      systemText: [...projection.systemAdditions].join("\n\n"),
      turns,
      tools,
      parameters: structuredClone(selection.parameters),
    };
    const sources = [
      ...context.sources,
      ...projection.contributions.flatMap((c) => c.sources),
      ...(projection.toolResultMedia ?? []).flatMap(
        (item) => item.sources ?? [],
      ),
    ];
    return {
      prompt,
      projectionDigest: digestJson({
        systemAdditions: projection.systemAdditions,
        contributions: projection.contributions,
        toolResultMedia: projection.toolResultMedia ?? [],
      }),
      inputDigest: hashJson({
        contextRevision: context.contextRevision,
        branchId: context.branchId,
        inboxWatermark: context.inboxWatermark,
        prompt,
        toolResultMedia: projection.toolResultMedia ?? [],
        toolDescriptors: toolSnapshot.map((t) => t.descriptor),
      }),
      sources,
    };
  }
  private async maybeAutoCompact(threadId: ThreadId): Promise<boolean> {
    const budget = this.options.ports.contextBudget?.();
    if (
      !budget ||
      !Number.isFinite(budget.autoCompactThreshold) ||
      budget.autoCompactThreshold <= 0
    )
      return false;
    const thread = this.load(threadId);
    const context = this.options.ports.context.readView({
      threadId,
      branchId: thread.branchId,
      inputWatermark: thread.inboxWatermark,
    });
    const tools = this.options.ports.dispatcher.freezeTools(
      threadId,
      this.agentActor(threadId),
      context.sources,
    );
    const prepared = await this.preparePrompt(
      threadId,
      this.agentActor(threadId),
      context,
      thread.modelSelection,
      tools,
    );
    prepared.prompt.cacheScopeRef = `thread:${threadId}`;
    const layout = context.units.map(({ unitId, digest }) => ({
      unitId,
      digest,
    }));
    const usage = this.accounting.view({
      threadId,
      selection: thread.modelSelection,
      adapterId: thread.modelSelection.adapterId,
      prompt: prepared.prompt,
      inputDigest: prepared.inputDigest,
      unitLayout: layout,
    });
    const currentBudget =
      usage.basis === "recent_request" && usage.promptTokens !== undefined
        ? usage.promptTokens + (usage.outputTokens ?? 0)
        : usage.measurement.inputTokens;
    const threshold = Math.min(
      budget.windowTokens,
      budget.autoCompactThreshold,
    );
    if (currentBudget === undefined || currentBudget < threshold) return false;
    const autoInputIdentity = digestJson({
      inputDigest: prepared.inputDigest,
      selection: thread.modelSelection,
    }).value;
    const attemptKey = `auto-compact/${threadId}`;
    const attempted = this.repo.get<{
      status: "accepted" | "blocked";
      invocationId: string;
      inputDigest: string;
      branchId: string;
    }>(attemptKey);
    if (attempted) {
      if (
        attempted.value.inputDigest === autoInputIdentity &&
        attempted.value.branchId === context.branchId
      ) {
        if (attempted.value.status === "blocked")
          throw new DomainError(
            "busy",
            "context.auto_compact_blocked",
            "Automatic context compact previously failed; continue explicitly to retry the model step.",
          );
        return false;
      }
    }
    const minCalls = Math.max(2, budget.minimumCompleteCalls ?? 2);
    let suffixTokens = 0;
    let suffixCalls = 0;
    let start = context.units.length;
    for (let i = context.units.length - 1; i >= 0; i--) {
      const unit = context.units[i]!;
      if (unit.kind === "model_round" && (unit.body as any).closed)
        suffixCalls++;
      suffixTokens += Math.ceil(JSON.stringify(unit.body).length / 4);
      start = i;
      if (suffixTokens >= budget.keepRecentTokens && suffixCalls >= minCalls)
        break;
    }
    if (start <= 0) return false;
    const selected: typeof context.units = [];
    for (const unit of context.units.slice(0, start)) {
      if (!(
        unit.kind === "message" ||
        unit.kind === "summary" ||
        (unit.kind === "model_round" && Boolean((unit.body as any).closed))
      ))
        break;
      selected.push(unit);
    }
    if (!selected.length) return false;
    const producerId = `auto-compact-${randomUUID()}`;
    this.repo.put(
      attemptKey,
      {
        status: "blocked",
        invocationId: producerId,
        inputDigest: autoInputIdentity,
        branchId: context.branchId,
      },
      attempted?.revision ?? null,
    );
    const invocationId = producerId;
    const frozenSelection = structuredClone(thread.modelSelection);
    const targetRef = this.options.ports.models.freeze(
      invocationId,
      frozenSelection,
    );
    try {
      const prompt = {
        ...prepared.prompt,
        systemText: [
          prepared.prompt.systemText,
          "Summarize the supplied conversation faithfully. Preserve decisions, constraints, names, and unresolved questions. Return only the summary.",
        ]
          .filter(Boolean)
          .join("\n\n"),
        cacheScopeRef: `thread:${threadId}`,
      };
      this.assertPromptMediaSupported(frozenSelection, prompt);
      const invocation: ModelInvocation = {
        invocationId,
        operationId: invocationId,
        purpose: "runtime_compact",
        selection: frozenSelection,
        targetRef,
        prompt,
        inputDigest: digestJson({
          base: prepared.inputDigest,
          purpose: "auto_compact",
          producerId,
        }),
        sources: prepared.sources,
        applicationOwner: owner(threadId),
        contextLayout: layout,
        projectionDigest: prepared.projectionDigest,
      };
      const compactResult = await this.completeModel(invocation, {
        signal: new AbortController().signal,
      });
      this.accounting.observe({
        threadId,
        invocationId,
        purpose: "runtime_compact",
        selection: frozenSelection,
        adapterId: frozenSelection.adapterId,
        prompt,
        inputDigest: invocation.inputDigest,
        contextRevision: context.contextRevision,
        projectionDigest: prepared.projectionDigest,
        unitLayout: layout,
        sources: prepared.sources,
        usage: compactResult.usage,
      });
      if (
        compactResult.finish === "output_limit" ||
        compactResult.toolCalls.length
      )
        throw new DomainError(
          "validation",
          "context.auto_compact_incomplete",
          "Automatic compact result was incomplete.",
        );
      const directInputs = selected.flatMap((unit) => unit.sourceRefs);
      const transitiveSources = [
        ...directInputs,
        ...selected.flatMap((unit) => {
          const evidence = (unit.body as any)?.evidence;
          return Array.isArray(evidence?.transitiveSources)
            ? (evidence.transitiveSources as SourceRef[])
            : [];
        }),
      ];
      // Revalidate all captured inputs immediately before CAS; appended tail remains outside the replacement range.
      const latest = this.load(threadId);
      const latestContext = this.options.ports.context.readView({
        threadId,
        branchId: latest.branchId,
        inputWatermark: latest.inboxWatermark,
      });
      if (
        latest.branchId !== context.branchId ||
        digestJson(latest.modelSelection).value !==
          digestJson(frozenSelection).value
      )
        throw new DomainError(
          "conflict",
          "context.auto_compact_selection_changed",
          "Thread model selection changed during automatic compact.",
        );
      const latestTools = this.options.ports.dispatcher.freezeTools(
        threadId,
        this.agentActor(threadId),
        latestContext.sources,
      );
      const latestPrepared = await this.preparePrompt(
        threadId,
        this.agentActor(threadId),
        latestContext,
        latest.modelSelection,
        latestTools,
      );
      if (
        prepared.projectionDigest.value !==
          latestPrepared.projectionDigest.value ||
        digestJson({
          systemText: prepared.prompt.systemText,
          tools: tools.map((x) => x.modelTool),
          parameters: frozenSelection.parameters,
        }).value !==
          digestJson({
            systemText: latestPrepared.prompt.systemText,
            tools: latestTools.map((x) => x.modelTool),
            parameters: latest.modelSelection.parameters,
          }).value
      )
        throw new DomainError(
          "conflict",
          "context.auto_compact_header_changed",
          "Prompt system, tools, or projection inputs changed during automatic compact.",
        );
      const revision = this.options.ports.context.replaceRange({
        threadId,
        branchId: context.branchId,
        unitIds: selected.map((unit) => unit.unitId),
        expectedDigests: selected.map((unit) => unit.digest),
        summary: {
          text: compactResult.text,
          evidence: {
            directInputs,
            transitiveSources,
            sourceUpperBound: context.inboxWatermark,
            producerInvocationId: invocationId,
            formatRef: "summary/v1",
          },
          source: {
            owner: {
              moduleId: "model",
              entityType: "invocation",
              entityId: invocationId,
            },
            itemId: invocationId,
            digest: digestJson(compactResult),
          },
        },
      });
      const row = this.repo.get<{
        status: "accepted" | "blocked";
        invocationId: string;
        inputDigest: string;
        branchId: string;
      }>(attemptKey)!;
      this.repo.put(
        attemptKey,
        {
          status: "accepted",
          invocationId,
          inputDigest: autoInputIdentity,
          branchId: context.branchId,
        },
        row.revision,
      );
      this.options.persistence.audit.record({
        owner: owner(threadId),
        eventType: "runtime.context.auto_compacted",
        operationId: invocationId,
        inputDigest: prepared.inputDigest,
        resultDigest: digestJson(compactResult),
        summary: { revision, replacedUnits: selected.length },
      });
      return true;
    } catch (error) {
      try {
        this.options.ports.models.releaseFrozenTarget?.(invocationId);
      } catch {
        /* retain the compact error */
      }
      throw error;
    }
  }
  private assertPromptMediaSupported(
    selection: ModelSelection,
    prompt: ModelPrompt,
  ): void {
    const hasImages = prompt.turns.some(
      (turn) => "media" in turn && Boolean(turn.media?.length),
    );
    if (
      hasImages &&
      !this.options.ports.models.resolve(selection).model.supportsImages
    )
      throw new DomainError(
        "unsupported",
        "context.compact_images_unsupported",
        "The selected compact model cannot receive images from this prompt.",
      );
  }
  private async runBatch(
    t: InternalThread,
    reconcileUnknown = false,
  ): Promise<void> {
    const batch = t.batch!;
    if (
      batch.status === "settled" ||
      (batch.status === "unknown" && !reconcileUnknown)
    )
      return;
    let missing = batch.calls.filter((c) => !batch.outcomes[c.executionId]);
    if (batch.interrupted && batch.status === "pending") {
      for (const call of missing)
        await this.acceptToolResult(t.threadId, batch, call.executionId, {
          status: "interrupted",
          reason: "cancelled before dispatch",
          effectCertainty: "none",
        });
      await this.settleBatch(t.threadId, batch.invocationId);
      return;
    }
    const needsRecovery =
      ["running", "interrupted"].includes(batch.status) ||
      (batch.status === "unknown" && reconcileUnknown);
    if (needsRecovery) {
      if (!this.options.ports.dispatcher.recover) {
        await this.markBatchUnknown(t.threadId, "tool.recovery_unavailable");
        return;
      }
      const recoveryController = new AbortController();
      const timeout = setTimeout(
        () => recoveryController.abort(RUNTIME_DETACH),
        10_000,
      );
      this.controllers.set(t.threadId, recoveryController);
      let recovery: Awaited<
        ReturnType<NonNullable<typeof this.options.ports.dispatcher.recover>>
      >;
      try {
        recovery = await this.options.ports.dispatcher.recover(missing, {
          signal: recoveryController.signal,
          batchId: batch.id,
          threadId: t.threadId,
          sources: structuredClone(batch.sources),
        });
      } catch {
        await this.markBatchUnknown(t.threadId, "tool.recovery_unobserved");
        return;
      } finally {
        clearTimeout(timeout);
        if (this.controllers.get(t.threadId) === recoveryController)
          this.controllers.delete(t.threadId);
      }
      const expected = new Set(missing.map((call) => call.executionId));
      const seen = new Set<string>();
      let invalidRecovery = recovery.length !== missing.length;
      for (const item of recovery) {
        if (!expected.has(item.executionId) || seen.has(item.executionId))
          invalidRecovery = true;
        seen.add(item.executionId);
      }
      if (invalidRecovery) {
        await this.markBatchUnknown(t.threadId, "tool.recovery_incomplete");
        return;
      }
      for (const item of recovery) {
        if (item.certainty === "known" && item.outcome)
          await this.acceptToolResult(
            t.threadId,
            batch,
            item.executionId,
            item.outcome,
          );
        else if (
          item.certainty === "unknown" ||
          (item.certainty === "known" && !item.outcome)
        ) {
          await this.markBatchUnknown(t.threadId, "tool.result_unknown");
          return;
        }
      }
      const notSubmitted = recovery.filter(
        (x) => x.certainty === "not_submitted",
      );
      missing = this.load(t.threadId).batch!.calls.filter(
        (c) => !this.load(t.threadId).batch!.outcomes[c.executionId],
      );
      if (missing.length === 0) {
        await this.settleBatch(t.threadId, batch.invocationId);
        return;
      }
      if (notSubmitted.length !== missing.length) {
        await this.markBatchUnknown(t.threadId, "tool.recovery_incomplete");
        return;
      }
      const fresh = this.load(t.threadId);
      if (fresh.batch?.interrupted) {
        for (const call of missing)
          await this.acceptToolResult(t.threadId, batch, call.executionId, {
            status: "interrupted",
            reason: "cancelled before dispatch",
            effectCertainty: "none",
          });
        await this.settleBatch(t.threadId, batch.invocationId);
        return;
      }
      if (fresh.paused) {
        const next = structuredClone(fresh);
        next.requested = false;
        next.displayState = next.paused ? "paused" : "waiting";
        this.save(
          fresh,
          next,
          undefined,
          "runtime.batch.not_submitted",
          "control",
        );
        return;
      }
    }
    if (!missing.length) {
      await this.settleBatch(t.threadId, batch.invocationId);
      return;
    }
    const controller = new AbortController();
    this.controllers.set(t.threadId, controller);
    const old = this.load(t.threadId),
      next = structuredClone(old);
    next.batch!.status = "running";
    this.save(old, next, undefined, "runtime.batch.started", "new_work");
    try {
      const results = await this.options.ports.dispatcher.dispatch(missing, {
        signal: controller.signal,
        batchId: batch.id,
        threadId: t.threadId,
        sources: structuredClone(batch.sources),
      });
      const expected = new Set(missing.map((call) => call.executionId));
      const returned = new Set<string>();
      for (const result of results) {
        if (result.certainty === "unknown") {
          const userInterrupted =
            controller.signal.aborted &&
            controller.signal.reason !== RUNTIME_DETACH;
          await this.markBatchUnknown(
            t.threadId,
            userInterrupted ? "tool.interrupted" : "tool.result_unknown",
          );
          return;
        }
        if (
          !expected.has(result.executionId) ||
          returned.has(result.executionId)
        ) {
          const userInterrupted =
            controller.signal.aborted &&
            controller.signal.reason !== RUNTIME_DETACH;
          await this.markBatchUnknown(
            t.threadId,
            userInterrupted ? "tool.interrupted" : "tool.result_untrusted",
          );
          return;
        }
        returned.add(result.executionId);
        await this.acceptToolResult(
          t.threadId,
          batch,
          result.executionId,
          result.outcome,
        );
      }
      if (
        results.length !== missing.length ||
        missing.some((call) => !returned.has(call.executionId))
      ) {
        const userInterrupted =
          controller.signal.aborted &&
          controller.signal.reason !== RUNTIME_DETACH;
        await this.markBatchUnknown(
          t.threadId,
          userInterrupted ? "tool.interrupted" : "tool.result_unknown",
        );
        return;
      }
      await this.settleBatch(t.threadId, batch.invocationId);
    } catch {
      const detached = controller.signal.reason === RUNTIME_DETACH;
      await this.markBatchUnknown(
        t.threadId,
        controller.signal.aborted && !detached
          ? "tool.interrupted"
          : "tool.result_unknown",
      );
    } finally {
      this.controllers.delete(t.threadId);
    }
  }
  private async acceptToolResult(
    threadId: ThreadId,
    batch: BatchRecord,
    executionId: string,
    outcome: ToolOutcome,
  ): Promise<void> {
    const cur = this.load(threadId);
    if (cur.batch?.outcomes[executionId]) return;
    const call = batch.calls.find((c) => c.executionId === executionId);
    if (!call)
      throw new DomainError(
        "validation",
        "tool.unexpected_result",
        "Dispatcher returned an unknown call.",
      );
    this.options.persistence.transaction(() => {
      this.options.ports.context.setResult({
        threadId,
        roundId: batch.invocationId,
        executionId,
        outcome,
      });
      const n = structuredClone(this.load(threadId));
      n.conversationSequence = inc(n.conversationSequence);
      n.batch!.outcomes[executionId] = outcome;
      this.writeHistory(
        threadId,
        n.conversationSequence,
        "tool_result",
        JSON.parse(
          JSON.stringify({
            executionId,
            invocationId: batch.invocationId,
            callId: call.callId,
            toolName: call.tool.name,
            outcome,
          }),
        ),
        n.branchId,
        batch.invocationId,
      );
      this.setExecution(threadId, {
        executionId,
        threadId,
        kind: "tool",
        invocationId: batch.invocationId,
        batchId: call.batchId,
        callId: call.callId,
        toolName: call.tool.name,
        arguments: structuredClone(call.actualArguments),
        state: outcome.status === "completed" ? "completed" : outcome.status,
        primaryModelSelection: structuredClone(cur.modelSelection),
        outcome,
        ...(outcome.status === "failed"
          ? { error: outcome.error }
          : outcome.status === "completed"
            ? { result: outcome.result.value }
            : {}),
      });
      this.save(cur, n, undefined, "runtime.tool.result", "control");
    });
  }
  private async settleBatch(
    threadId: ThreadId,
    invocationId: string,
  ): Promise<void> {
    const cur = this.load(threadId);
    if (
      !cur.batch ||
      cur.batch.calls.some((c) => !cur.batch!.outcomes[c.executionId])
    )
      return;
    this.options.persistence.transaction(() => {
      this.options.ports.context.closeRound({
        threadId,
        roundId: invocationId,
      });
      const old = this.load(threadId),
        next = structuredClone(old);
      next.batch!.status = "settled";
      next.blockers = next.blockers.filter((x) => x.owner !== "dispatcher");
      next.displayState = next.paused ? "paused" : "idle";
      next.requested = next.paused
        ? next.requested || this.pendingInbox(threadId).length > 0
        : true;
      this.save(old, next, undefined, "runtime.batch.settled", "control");
    });
  }
  private async markBatchUnknown(
    threadId: ThreadId,
    reasonCode: string,
  ): Promise<void> {
    const cur = this.load(threadId),
      next = structuredClone(cur);
    if (next.batch) {
      next.batch.status =
        reasonCode === "tool.interrupted" ? "interrupted" : "unknown";
      if (reasonCode === "tool.interrupted") next.batch.interrupted = true;
      for (const call of next.batch.calls)
        if (!next.batch.outcomes[call.executionId])
          this.setExecution(threadId, {
            executionId: call.executionId,
            threadId,
            kind: "tool",
            invocationId: call.invocationId,
            batchId: call.batchId,
            callId: call.callId,
            toolName: call.tool.name,
            arguments: structuredClone(call.actualArguments),
            state:
              reasonCode === "tool.interrupted" ? "interrupted" : "unknown",
            primaryModelSelection: structuredClone(cur.modelSelection),
          });
    }
    next.displayState =
      reasonCode === "tool.interrupted" || next.paused ? "paused" : "waiting";
    next.blockers = next.blockers.filter((x) => x.owner !== "dispatcher");
    next.blockers.push({
      owner: "dispatcher",
      reasonCode,
      since: new Date().toISOString(),
    });
    next.requested = false;
    this.options.persistence.transaction(() =>
      this.save(cur, next, undefined, "runtime.batch.uncertain", "control"),
    );
  }
  private view(t: InternalThread): ThreadView {
    const {
      threadId,
      title,
      revision,
      branchId,
      loopEpoch,
      displayState,
      blockers,
      inboxWatermark,
      modelSelection,
      createdAt,
      archived,
      active,
      projectId,
      bindingRef,
    } = t;
    return {
      threadId,
      title,
      revision,
      branchId,
      loopEpoch,
      displayState,
      blockers: structuredClone(blockers),
      inboxWatermark,
      modelSelection: structuredClone(modelSelection),
      createdAt,
      archived,
      archivedAt: t.archivedAt ?? null,
      ...(projectId ? { projectId } : {}),
      ...(bindingRef ? { bindingRef } : {}),
      ...(active ? { activeStepId: active.id } : {}),
    };
  }
  private emitDraft(
    threadId: ThreadId,
    executionId: string,
    event: DraftEvent,
  ): void {
    this.options.onDraft?.(threadId, executionId, event);
    for (const listener of this.draftListeners)
      listener(threadId, executionId, structuredClone(event));
  }
  subscribeChanges(
    listener: (threadId: ThreadId, view: ThreadView) => void,
  ): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }
  subscribeDrafts(
    listener: (
      threadId: ThreadId,
      executionId: string,
      event: DraftEvent,
    ) => void,
  ): () => void {
    this.draftListeners.add(listener);
    return () => this.draftListeners.delete(listener);
  }
  async close(): Promise<void> {
    this.closed = true;
    for (const c of this.controllers.values()) c.abort(RUNTIME_DETACH);
    await Promise.allSettled([
      ...this.workers.values(),
      ...(this.reconcileWorker ? [this.reconcileWorker] : []),
    ]);
  }
}
export function createThreadCoordinator(
  options: CoordinatorOptions,
): ThreadCoordinator {
  return new ThreadCoordinator(options);
}
