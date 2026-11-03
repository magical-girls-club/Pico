import type {
  Project,
  Thread,
  CanonicalRecord,
  Execution,
  AssistantPayload,
  ToolResultPayload,
  MessagePayload,
  ThreadModelSelection,
} from "../compat/web-dto.js";
import type {
  ThreadSnapshot,
  ThreadInitialSnapshotResponse,
  ThreadToolView,
} from "../compat/runtime-dto.js";
import type { ModelInputAttempt } from "../compat/runtime-dto.js";
import type { ModelSelection } from "../contracts/model.js";
import { DomainError } from "../codec/errors.js";
import type {
  ApplicationApi,
  ExecutorBindingRecord,
  ProjectRecord,
  ThreadMetadata,
  ThreadSnapshotRead,
} from "./contracts.js";

const safeSeq = (value: string | number): number => {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(n) || n < 0)
    throw new DomainError(
      "validation",
      "history.sequence_out_of_range",
      "This history sequence is too large for the legacy Web interface.",
    );
  return n;
};
export function projectDTO(project: ProjectRecord): Project {
  return {
    id: project.id,
    name: project.name,
    workspacePath: project.workspacePath ?? "",
    createdAt: project.createdAt,
  };
}
function stateName(view: ThreadSnapshotRead["thread"]): Thread["state"] {
  switch (view.displayState) {
    case "running":
      return view.blockers.some((item) => item.owner === "user")
        ? "pausing"
        : "running";
    case "paused":
      return "paused";
    case "waiting":
      return view.blockers.some(
        (item) =>
          item.owner === "permissions" ||
          item.reasonCode.startsWith("permission."),
      )
        ? "waiting_permission"
        : "paused";
    case "model_error":
      return "model_error";
    case "archived":
    case "idle":
      return "idle";
  }
}
export function threadDTO(
  view: ThreadSnapshotRead["thread"],
  metadata: ThreadMetadata,
  binding: ExecutorBindingRecord,
): Thread {
  const remote = binding.kind === "remote-host";
  return {
    id: view.threadId,
    projectId: metadata.projectId,
    executorId: binding.id,
    executorKind: remote ? "host" : (binding.kind as Thread["executorKind"]),
    executorRemote: remote,
    executorLabel: binding.label,
    workspacePath: metadata.workspacePath,
    title: view.title,
    parentThreadId: metadata.parentThreadId ?? null,
    createdByAgent: metadata.createdByAgent ?? false,
    pauseRequested:
      view.displayState === "running" &&
      view.blockers.some((item) => item.owner === "user"),
    pauseReason: view.blockers.length
      ? ((
          {
            "thread.paused": "Paused by user.",
            "thread.interrupting": "Interrupted by user.",
            "thread.restored_paused":
              "Restored from a snapshot. Continue only after reviewing the saved state.",
            "tool.result_unknown":
              "The tool result is not confirmed. Pico will check the original execution without submitting it again.",
            "tool.snapshot_effect_unknown":
              "This restored tool batch has unknown effects. Check the original execution before continuing.",
            "model.recovery_unconfirmed":
              "The last model result could not be confirmed. It has not been regenerated.",
          } as Record<string, string>
        )[view.blockers[0]!.reasonCode] ?? view.blockers[0]!.reasonCode)
      : null,
    ...(view.displayState === "model_error"
      ? { pauseCode: "model_error" as const }
      : {}),
    createdAt: view.createdAt,
    ...(metadata.lastUserMessageAt === undefined
      ? {}
      : { lastUserMessageAt: metadata.lastUserMessageAt }),
    archivedAt: view.archivedAt ?? (view.archived ? view.createdAt : null),
    deletedAt: metadata.hiddenAt ?? null,
    state: stateName(view),
  };
}
function historyPayload(
  kind: string,
  body: Record<string, unknown>,
): { kind: CanonicalRecord["kind"]; payload: Record<string, unknown> } {
  if (kind === "control") {
    const control = String(body.kind ?? "control");
    if (control === "model_output_limit")
      return {
        kind: "assistant",
        payload: {
          content: String(body.text ?? ""),
          ...(typeof body.primaryExecutionId === "string"
            ? { executionId: body.primaryExecutionId }
            : {}),
          toolCalls: [],
          batchId: null,
          projectionThrough: 0,
          usage: null,
          model: "",
          finishReason: "length",
        } satisfies AssistantPayload as unknown as Record<string, unknown>,
      };
    return { kind: "plugin", payload: { ...body, kind: control } };
  }
  if (kind === "message") {
    const origin = objectValue(body.origin);
    const candidate = origin.source ?? origin.kind;
    const source =
      candidate === "agent" || candidate === "child" ? candidate : "user";
    return {
      kind: "message",
      payload: {
        role: "user",
        content: String(body.text ?? ""),
        source,
        ...(typeof body.messageId === "string"
          ? { messageId: body.messageId }
          : {}),
        ...(typeof origin.senderThreadId === "string"
          ? { senderThreadId: origin.senderThreadId }
          : {}),
        ...(typeof origin.senderLabel === "string"
          ? { senderLabel: origin.senderLabel }
          : {}),
      } satisfies MessagePayload as unknown as Record<string, unknown>,
    };
  }
  if (kind === "assistant") {
    const calls = Array.isArray(body.toolCalls)
      ? body.toolCalls.map((item: any) => ({
          id: String(item.callId ?? item.id ?? ""),
          name: String(item.name ?? ""),
          arguments: objectValue(item.arguments),
          ...(typeof item.executionId === "string"
            ? { executionId: item.executionId }
            : {}),
        }))
      : [];
    const finish =
      body.finish === "output_limit"
        ? "length"
        : body.finish === "completed_empty"
          ? "stop"
          : body.finish === "completed"
            ? "stop"
            : null;
    return {
      kind: "assistant",
      payload: {
        content: String(body.text ?? ""),
        ...(typeof body.primaryExecutionId === "string"
          ? { executionId: body.primaryExecutionId }
          : {}),
        toolCalls: calls,
        batchId:
          typeof body.invocationId === "string"
            ? `batch-${body.invocationId}`
            : null,
        projectionThrough: 0,
        usage: body.usage && typeof body.usage === "object" ? body.usage : null,
        model: "",
        ...(typeof body.reasoningSummary === "string"
          ? { reasoningSummary: body.reasoningSummary }
          : {}),
        ...(finish ? { finishReason: finish } : {}),
      } as unknown as AssistantPayload as unknown as Record<string, unknown>,
    };
  }
  if (kind === "tool_result") {
    const outcome = objectValue(body.outcome);
    const status = String(outcome.status ?? "failed");
    const err = objectValue(outcome.error);
    return {
      kind: "tool_result",
      payload: {
        executionId: String(body.executionId ?? ""),
        toolCallId: String(body.callId ?? ""),
        batchId:
          typeof body.invocationId === "string"
            ? `batch-${body.invocationId}`
            : "",
        toolName: String(body.toolName ?? ""),
        status:
          status === "completed"
            ? "completed"
            : status === "interrupted"
              ? "interrupted"
              : "failed",
        ...(status === "completed"
          ? { result: objectValue(outcome.result).value ?? outcome.result }
          : {}),
        ...(status === "failed"
          ? { error: String(err.message ?? err.code ?? "Tool failed") }
          : status === "interrupted"
            ? { error: String(outcome.reason ?? "Interrupted") }
            : {}),
      } satisfies ToolResultPayload as unknown as Record<string, unknown>,
    };
  }
  return { kind: "plugin", payload: body };
}
function objectValue(value: unknown): Record<string, any> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {};
}
export function recordDTO(
  value: ThreadSnapshotRead["records"][number],
): CanonicalRecord {
  const mapped = historyPayload(value.kind, value.body);
  if (mapped.kind === "assistant")
    mapped.payload.projectionThrough = safeSeq(value.seq);
  return {
    id: value.recordId,
    threadId: value.threadId,
    scope: `thread:${value.threadId}`,
    seq: safeSeq(value.seq),
    kind: mapped.kind,
    payload: mapped.payload,
    createdAt: value.createdAt,
  };
}
export function executionDTO(
  value: import("../runtime/contracts.js").ExecutionView,
): Execution {
  const v = value as unknown as Record<string, unknown>;
  const state = String(value.state);
  const status: Execution["status"] =
    state === "pending" ||
    state === "running" ||
    state === "completed" ||
    state === "failed" ||
    state === "interrupted"
      ? state
      : ("unknown" as Execution["status"]);
  return {
    id: value.executionId,
    threadId: value.threadId,
    batchId: typeof v.batchId === "string" ? v.batchId : null,
    kind: value.kind,
    toolName: typeof v.toolName === "string" ? v.toolName : null,
    arguments:
      v.arguments && typeof v.arguments === "object"
        ? (v.arguments as Record<string, unknown>)
        : null,
    status,
    result:
      v.result ??
      (value.outcome && typeof value.outcome === "object"
        ? "result" in value.outcome
          ? value.outcome.result
          : null
        : null),
    error:
      typeof v.error === "string"
        ? v.error
        : typeof v.error === "object" && v.error !== null
          ? String(
              objectValue(v.error).message ??
                objectValue(v.error).code ??
                "Execution failed",
            )
          : value.outcome &&
              typeof value.outcome === "object" &&
              "error" in value.outcome
            ? String(
                objectValue(value.outcome.error).message ??
                  objectValue(value.outcome.error).code ??
                  "Execution failed",
              )
            : null,
    createdAt: typeof v.createdAt === "string" ? v.createdAt : "",
    updatedAt: typeof v.updatedAt === "string" ? v.updatedAt : "",
    ...(value.projectionThrough !== undefined
      ? { projectionThrough: safeSeq(value.projectionThrough) }
      : {}),
    ...(value.assistantSeq !== undefined
      ? { assistantSeq: safeSeq(value.assistantSeq) }
      : {}),
  };
}
export function compatSelection(
  selection: ModelSelection,
  api: ApplicationApi,
): ThreadModelSelection {
  const catalog = api.modelCatalog.view() as {
    models?: Array<{
      modelId: string;
      id: string;
      instanceId: string;
      providerTypeId: string;
    }>;
    instances?: Array<{ id: string; typeId: string; label: string }>;
  };
  const model = catalog.models?.find(
    (item) =>
      item.id === selection.modelId && item.instanceId === selection.instanceId,
  );
  const instance = catalog.instances?.find(
    (item) => item.id === selection.instanceId,
  );
  return {
    modelId: model?.modelId ?? `${selection.instanceId}/${selection.modelId}`,
    adapterId: selection.adapterId,
    parameters: selection.parameters as ThreadModelSelection["parameters"],
    ...(instance
      ? { provider: instance.typeId, connectionId: instance.id }
      : {}),
  };
}
export function snapshotDTO(
  read: ThreadSnapshotRead,
  api: ApplicationApi,
): ThreadSnapshot {
  const metadata =
    api.state.threadMetadata.get(read.thread.threadId) ?? read.metadata;
  const binding = api.state.bindings.get(metadata.bindingRef) ?? read.binding;
  const children = read.children.flatMap((child) => {
    const meta = api.state.threadMetadata.get(child.threadId);
    const bind = meta ? api.state.bindings.get(meta.bindingRef) : undefined;
    return meta && bind ? [threadDTO(child, meta, bind)] : [];
  });
  return {
    thread: threadDTO(read.thread, metadata, binding),
    modelSelection: compatSelection(read.modelSelection, api),
    contextUsage: read.contextUsage,
    records: read.records.map(recordDTO),
    ...(read.activePathRecordIds
      ? { activePathRecordIds: read.activePathRecordIds }
      : {}),
    ...(read.activePathExecutionIds
      ? { activePathExecutionIds: read.activePathExecutionIds }
      : {}),
    ...(read.hasInactiveHistory === undefined
      ? {}
      : { hasInactiveHistory: read.hasInactiveHistory }),
    ...(read.historyBranches
      ? {
          historyBranches: read.historyBranches as NonNullable<
            ThreadSnapshot["historyBranches"]
          >,
        }
      : {}),
    executions: read.executions.map(executionDTO),
    children,
    hasEarlierRecords: read.hasEarlierRecords,
    historyPageSize: read.historyPageSize,
    eventCursor: read.eventCursor,
    domainRevisions: read.domainRevisions,
  };
}
export function initialSnapshotDTO(
  read: ThreadSnapshotRead,
  api: ApplicationApi,
): ThreadInitialSnapshotResponse {
  const snapshot = snapshotDTO({ ...read, contextUsage: null }, api);
  return {
    mode: "initial",
    snapshot: {
      ...snapshot,
      contextUsage: null,
      projectionStatus: "not_loaded",
    },
  };
}
export function createSnapshotDTO(
  api: ApplicationApi,
): (read: ThreadSnapshotRead) => ThreadSnapshot {
  return (read) => snapshotDTO(read, api);
}
export function toolDTO(value: unknown): ThreadToolView {
  return value as ThreadToolView;
}
import { createHash } from "node:crypto";

export function modelInputAttemptsDTO(raw: unknown): {
  attempts: ModelInputAttempt[];
} {
  if (Array.isArray(raw))
    return {
      attempts: raw.flatMap((item) => modelInputAttemptsDTO(item).attempts),
    };
  const value = objectValue(raw);
  const diagnostics =
    value.diagnostics && typeof value.diagnostics === "object"
      ? objectValue(value.diagnostics)
      : value;
  const request =
    diagnostics.request && typeof diagnostics.request === "object"
      ? objectValue(diagnostics.request)
      : undefined;
  const prompt =
    request?.prompt && typeof request.prompt === "object"
      ? objectValue(request.prompt)
      : undefined;
  const result =
    diagnostics.result && typeof diagnostics.result === "object"
      ? objectValue(diagnostics.result)
      : undefined;
  const attempts = Array.isArray(diagnostics.attempts)
    ? diagnostics.attempts.map(objectValue)
    : [];
  if (!request || !prompt) return { attempts: [] };
  const turns = Array.isArray(prompt.turns)
    ? prompt.turns.map(objectValue)
    : [];
  const tools = Array.isArray(prompt.tools)
    ? prompt.tools.map(objectValue)
    : [];
  const systemText =
    typeof prompt.systemText === "string" ? prompt.systemText : "";
  const fingerprint = (input: unknown) =>
    createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const safeUsage = (usage: unknown) => {
    const source = objectValue(usage);
    const result: Record<string, number> = {};
    for (const key of [
      "inputTokens",
      "outputTokens",
      "totalTokens",
      "cacheReadInputTokens",
      "cacheCreationInputTokens",
    ])
      if (
        typeof source[key] === "number" &&
        Number.isFinite(source[key]) &&
        source[key] >= 0
      )
        result[key] = source[key];
    return result;
  };
  const safeErrorCode = (value: unknown) =>
    typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,160}$/.test(value)
      ? value
      : undefined;
  const safePrompt = {
    systemText,
    turns: turns.map((turn) => ({
      kind: turn.kind,
      ...(typeof turn.role === "string" ? { role: turn.role } : {}),
      ...(typeof turn.text === "string" ? { text: turn.text } : {}),
      ...(typeof turn.invocationId === "string"
        ? { invocationId: turn.invocationId }
        : {}),
      ...(Array.isArray(turn.calls)
        ? {
            calls: turn.calls.map((call) => {
              const c = objectValue(call);
              return {
                name: String(c.name ?? ""),
                arguments: objectValue(c.arguments),
              };
            }),
          }
        : {}),
      ...(Array.isArray(turn.media)
        ? {
            media: turn.media.map((media) => {
              const m = objectValue(media);
              const content = objectValue(m.content);
              return {
                kind: m.kind,
                mimeType: m.mimeType,
                byteLength: content.byteLength,
              };
            }),
          }
        : {}),
    })),
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    })),
    parameters: objectValue(prompt.parameters),
  };
  const summary: ModelInputAttempt["promptSummary"] = {
    version: 1,
    model: `${objectValue(request.selection).instanceId ?? ""}/${objectValue(request.selection).modelId ?? ""}`,
    temperature:
      typeof objectValue(prompt.parameters).temperature === "number"
        ? (objectValue(prompt.parameters).temperature as number)
        : 0,
    systemCharacters: systemText.length,
    systemFingerprint: fingerprint(systemText),
    turns: turns.map((turn) => {
      const text = typeof turn.text === "string" ? turn.text : "";
      const calls = Array.isArray(turn.calls) ? turn.calls : [];
      const media = Array.isArray(turn.media) ? turn.media : [];
      return {
        kind: String(turn.kind ?? "unknown"),
        ...(typeof turn.role === "string"
          ? { role: turn.role as "user" | "assistant" }
          : {}),
        characters: text.length,
        ...(calls.length ? { toolCallCount: calls.length } : {}),
        ...(media.length
          ? {
              imageCount: media.length,
              imageBytes: media.reduce(
                (sum, item) =>
                  sum + (Number(objectValue(item.content).byteLength) || 0),
                0,
              ),
            }
          : {}),
      };
    }),
    toolCount: tools.length,
    toolNames: tools.map((tool) => String(tool.name ?? "")),
    toolDefinitionCharacters: tools.reduce(
      (sum, tool) =>
        sum +
        String(tool.description ?? "").length +
        JSON.stringify(tool.inputSchema ?? {}).length,
      0,
    ),
    toolsFingerprint: fingerprint(
      tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      })),
    ),
  };
  const attemptRows = attempts.length
    ? attempts
    : [
        {
          attemptId: String(diagnostics.invocationId ?? "invocation"),
          status: diagnostics.status ?? "unknown",
        },
      ];
  const attemptStatus = (status: unknown): ModelInputAttempt["status"] => {
    switch (status) {
      case "running":
        return "running";
      case "completed":
      case "settled":
        return "completed";
      case "interrupted":
        return "interrupted";
      case "failed":
      default:
        return "failed";
    }
  };
  return {
    attempts: attemptRows.map((attempt, index) => ({
      id: String(
        attempt.attemptId ??
          `${diagnostics.invocationId ?? "invocation"}-${index + 1}`,
      ),
      createdAt: String(
        attempt.createdAt ?? diagnostics.createdAt ?? new Date().toISOString(),
      ),
      prompt: safePrompt,
      promptSummary: summary,
      projectionProvenance: Array.isArray(request.sources)
        ? request.sources.map((item) => {
            const source = objectValue(item);
            const owner = objectValue(source.owner);
            return {
              owner: { moduleId: owner.moduleId, entityType: owner.entityType },
              itemId: source.itemId,
              digest: source.digest,
            };
          })
        : [],
      status: attemptStatus(attempt.status ?? diagnostics.status),
      ...(safeErrorCode(attempt.errorCode)
        ? { error: safeErrorCode(attempt.errorCode)! }
        : diagnostics.error &&
            safeErrorCode(objectValue(diagnostics.error).code)
          ? { error: safeErrorCode(objectValue(diagnostics.error).code)! }
          : {}),
      ...(index === attemptRows.length - 1 && result
        ? {
            result: {
              textCharacters:
                typeof result.text === "string" ? result.text.length : 0,
              toolCallCount: Array.isArray(result.toolCalls)
                ? result.toolCalls.length
                : 0,
              finishReason:
                typeof result.finish === "string" ? result.finish : null,
              usage:
                result.usage && typeof result.usage === "object"
                  ? safeUsage(result.usage)
                  : null,
              empty:
                typeof result.text !== "string" || result.text.length === 0,
            },
          }
        : {}),
    })),
  };
}
