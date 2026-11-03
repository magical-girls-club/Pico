import type {
  ApplicationState,
  ThreadSnapshotQueryPort,
  ThreadSnapshotRead,
} from "../server/contracts.js";
import type { Persistence } from "../contracts/persistence.js";
import type {
  ThreadCoordinatorPort,
  HistoryItemView,
} from "../runtime/contracts.js";
import type { ContextServicePort } from "../context/contracts.js";
import type { ModelService } from "../model/service.js";
import { DomainError } from "../codec/errors.js";
import { counter } from "../codec/id.js";
export class ThreadQueries implements ThreadSnapshotQueryPort {
  constructor(
    private readonly persistence: Persistence,
    private readonly runtime: ThreadCoordinatorPort,
    private readonly context: ContextServicePort,
    private readonly state: ApplicationState,
    private readonly models: ModelService,
  ) {}
  snapshot(
    threadId: string,
    input: { limit: number; beforeSeq?: string; initial?: boolean },
  ): ThreadSnapshotRead {
    return this.persistence.transaction(() => {
      const result = this.runtime.get(threadId),
        metadata = this.state.threadMetadata.get(threadId);
      if (result.kind !== "found" || !metadata || metadata.hiddenAt)
        throw new DomainError(
          "not_found",
          "thread.missing",
          "Thread not found.",
        );
      const thread = result.value,
        binding = this.state.bindings.get(metadata.bindingRef);
      if (!binding)
        throw new DomainError(
          "internal",
          "binding.missing",
          "Thread Executor binding is missing.",
        );
      const view = this.context.readView({ threadId });
      const pageSize = Math.max(1, Math.min(200, input.limit));
      const found = this.runtime.history(threadId, {
        limit: pageSize + 1,
        ...(input.beforeSeq
          ? { beforeSeq: counter<"conversation">(input.beforeSeq) }
          : {}),
      });
      const records = found.slice(-pageSize),
        hasEarlierRecords = found.length > pageSize;
      const pendingIds = new Set(this.runtime.inboxPendingIds(threadId));
      const membership = this.context.unitMembership({
        threadId,
        branchId: view.branchId,
        unitIds: records.flatMap((record) =>
          record.contextUnitId ? [record.contextUnitId] : [],
        ),
      });
      const activeRecordIds = records
        .filter(
          (record) =>
            pendingIds.has(String(record.body.messageId)) ||
            (record.contextUnitId
              ? membership[record.contextUnitId] === true
              : this.unitForRecord(record, view.units) !== undefined),
        )
        .map((record) => record.recordId);
      const executions = this.runtime
        .executionViews(threadId)
        .map((execution) => {
          const record = records.find(
            (r) =>
              r.body.primaryExecutionId === execution.executionId ||
              r.body.executionId === execution.executionId,
          );
          const body = record?.body;
          return {
            ...execution,
            ...(typeof body?.batchId === "string"
              ? { batchId: body.batchId }
              : {}),
            ...(typeof body?.toolName === "string"
              ? { toolName: body.toolName }
              : {}),
            ...(record
              ? { createdAt: record.createdAt, updatedAt: record.createdAt }
              : {}),
          };
        });
      const children = this.state.threadMetadata
        .list()
        .filter((m) => m.parentThreadId === threadId && !m.hiddenAt)
        .flatMap((m) => {
          const child = this.runtime.get(m.threadId);
          return child.kind === "found" ? [child.value] : [];
        });
      const connection = binding.connectionId
        ? this.state.executorConnections.get(binding.connectionId)
        : undefined;
      const usage = this.runtime.contextUsage(threadId);
      const currentMeasurement =
        usage.applicability === "exact_current" ||
        usage.applicability === "current_estimate";
      return {
        thread,
        metadata,
        binding,
        ...(connection ? { connection } : {}),
        branch: { branchId: view.branchId },
        records,
        executions,
        children,
        modelSelection: thread.modelSelection,
        contextUsage:
          !input.initial &&
          currentMeasurement &&
          usage.measurement.inputTokens !== undefined &&
          usage.measurement.source !== "unknown"
            ? {
                inputTokens: usage.measurement.inputTokens,
                source: usage.measurement.source,
              }
            : null,
        activePathRecordIds: activeRecordIds,
        activePathExecutionIds: executions
          .filter((e) =>
            records.some(
              (r) =>
                activeRecordIds.includes(r.recordId) &&
                (r.body.primaryExecutionId === e.executionId ||
                  r.body.executionId === e.executionId),
            ),
          )
          .map((e) => e.executionId),
        historyBranches: this.runtime.branchViews(threadId).map((branch) => {
          const target = branch.throughUnitId
            ? this.runtime.historyForUnit(threadId, branch.throughUnitId)
            : undefined;
          return {
            id: branch.branchId,
            parentId: branch.parentBranchId ?? null,
            targetRecordId: target?.recordId ?? "",
            targetSeq: target ? Number(target.seq) : 0,
            createdAt: branch.createdAt,
            preview: target
              ? String(target.body.text ?? target.body.kind ?? "").slice(0, 240)
              : "",
            onActivePath: branch.active,
            active: branch.active,
          };
        }),
        hasInactiveHistory:
          activeRecordIds.length <
          records.filter((r) => r.kind !== "control").length,
        eventCursor: this.persistence.notificationCursor(),
        domainRevisions: {
          thread: thread.revision,
          context: view.contextRevision,
          metadata: metadata.revision,
          inbox: thread.inboxWatermark,
        },
        hasEarlierRecords,
        historyPageSize: pageSize,
      };
    });
  }
  private unitForRecord(
    record: HistoryItemView,
    units: import("../context/contracts.js").ContextUnitView[],
  ): string | undefined {
    return units.find(
      (unit) =>
        unit.unitId === record.contextUnitId ||
        (unit.body.messageId === record.body.messageId &&
          record.kind === "message") ||
        (unit.body.invocationId === record.body.invocationId &&
          (record.kind === "assistant" || record.kind === "tool_result")),
    )?.unitId;
  }
  recordUnitId(threadId: string, recordId: string): string | undefined {
    let beforeSeq: string | undefined;
    for (;;) {
      const rows = this.runtime.history(threadId, {
        limit: 500,
        ...(beforeSeq ? { beforeSeq: counter<"conversation">(beforeSeq) } : {}),
      });
      const row = rows.find((x) => x.recordId === recordId);
      if (row) {
        if (row.contextUnitId) {
          const boundary = this.context.resolveUnitBoundary({
            threadId,
            branchId: this.context.readView({ threadId }).branchId,
            unitId: row.contextUnitId,
          });
          if (boundary.rawIndex !== undefined) return row.contextUnitId;
        }
        return this.unitForRecord(
          row,
          this.context.readView({ threadId }).units,
        );
      }
      if (rows.length < 500) return undefined;
      beforeSeq = rows[0]!.seq;
    }
  }
  modelInputs(threadId: string, executionId: string): unknown {
    if (this.runtime.get(threadId).kind !== "found")
      throw new DomainError("not_found", "thread.missing", "Thread not found.");
    return this.models.diagnosticsForExecution(executionId, {
      moduleId: "runtime",
      entityType: "thread",
      entityId: threadId,
    });
  }
}
