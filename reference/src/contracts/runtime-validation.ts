import type { CanonicalRecord, Execution, Thread, ThreadModelSelection } from '../core/types.js';
import type { McpServerView } from './mcp.js';
import type { ThreadInitialSnapshotResponse, ThreadSnapshot } from './runtime.js';
import type { RuntimeEvent } from './runtime-events.js';

type ObjectValue = Record<string, unknown>;
const object = (value: unknown): value is ObjectValue => value !== null && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const array = (value: unknown): value is unknown[] => Array.isArray(value);
const safeInt = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const nullableString = (value: unknown): value is string | null => value === null || typeof value === 'string';
const oneOf = (value: unknown, values: readonly string[]): boolean => typeof value === 'string' && values.includes(value);

function validSelection(value: unknown): value is ThreadModelSelection {
  // Empty identifiers are the Runtime's legitimate "not selected yet" default.
  if (!object(value) || typeof value.provider !== 'string' || typeof value.connectionId !== 'string' || typeof value.model !== 'string' || typeof value.modelId !== 'string' || typeof value.adapterId !== 'string') return false;
  const parameters = value.parameters;
  if (!object(parameters) || !object(parameters.options)) return false;
  if (parameters.temperature !== undefined && parameters.temperature !== null && (typeof parameters.temperature !== 'number' || !Number.isFinite(parameters.temperature))) return false;
  if (Object.values(parameters.options).some((option) => !(typeof option === 'string' || typeof option === 'boolean' || (typeof option === 'number' && Number.isFinite(option))))) return false;
  return value.unavailableReason === undefined || typeof value.unavailableReason === 'string';
}

export function decodeThread(value: unknown): Thread | null {
  if (!object(value) || !nonempty(value.id) || !(value.projectId === null || nonempty(value.projectId))) return null;
  if (!nonempty(value.executorId) || !oneOf(value.executorKind, ['host', 'container', 'runtime']) || typeof value.workspacePath !== 'string' || typeof value.title !== 'string') return null;
  if (typeof value.executorRemote !== 'boolean' || typeof value.executorLabel !== 'string' || !(value.parentThreadId === null || nonempty(value.parentThreadId))) return null;
  if (typeof value.createdByAgent !== 'boolean' || typeof value.pauseRequested !== 'boolean' || !(value.pauseReason === null || typeof value.pauseReason === 'string')) return null;
  if (!nonempty(value.createdAt) || !(value.lastUserMessageAt === undefined || value.lastUserMessageAt === null || typeof value.lastUserMessageAt === 'string')) return null;
  if (!(value.archivedAt === undefined || value.archivedAt === null || typeof value.archivedAt === 'string') || !(value.deletedAt === undefined || value.deletedAt === null || typeof value.deletedAt === 'string')) return null;
  if (!(value.pauseCode === undefined || value.pauseCode === null || value.pauseCode === 'model_error')) return null;
  if (!oneOf(value.state, ['idle', 'running', 'pausing', 'paused', 'model_error', 'waiting_permission'])) return null;
  return value as unknown as Thread;
}

export function decodeExecution(value: unknown): Execution | null {
  if (!object(value) || !nonempty(value.id) || !nonempty(value.threadId) || !oneOf(value.status, ['pending', 'running', 'completed', 'failed', 'interrupted']) || !oneOf(value.kind, ['model', 'tool'])) return null;
  if (!(value.batchId === null || typeof value.batchId === 'string') || !(value.toolName === null || typeof value.toolName === 'string')) return null;
  if (!(value.arguments === null || object(value.arguments)) || !(value.error === null || typeof value.error === 'string')) return null;
  if (typeof value.createdAt !== 'string' || !value.createdAt || typeof value.updatedAt !== 'string' || !value.updatedAt || !('result' in value)) return null;
  return value as unknown as Execution;
}

function validRecordPayload(kind: unknown, payload: ObjectValue): boolean {
  if (kind === 'message') {
    return oneOf(payload.role, ['user', 'assistant']) && typeof payload.content === 'string' && oneOf(payload.source, ['user', 'agent', 'child']) &&
      (payload.senderThreadId === undefined || nonempty(payload.senderThreadId)) && (payload.senderLabel === undefined || typeof payload.senderLabel === 'string');
  }
  if (kind === 'assistant') {
    // Canonical projection already supports historical replies without tool or usage metadata.
    if (typeof payload.content !== 'string' ||
        !(payload.toolCalls === undefined || array(payload.toolCalls)) ||
        !(payload.batchId === undefined || payload.batchId === null || typeof payload.batchId === 'string') ||
        !(payload.projectionThrough === undefined || safeInt(payload.projectionThrough)) ||
        !(payload.usage === undefined || payload.usage === null || validTokenUsage(payload.usage)) ||
        !(payload.model === undefined || typeof payload.model === 'string')) return false;
    if (payload.provider !== undefined && typeof payload.provider !== 'string') return false;
    if (payload.reasoningSummary !== undefined && typeof payload.reasoningSummary !== 'string') return false;
    if (payload.reasoningContent !== undefined && typeof payload.reasoningContent !== 'string') return false;
    if (payload.finishReason !== undefined && !(payload.finishReason === null || typeof payload.finishReason === 'string')) return false;
    return payload.toolCalls === undefined || payload.toolCalls.every((call) => object(call) && nonempty(call.id) && nonempty(call.name) && object(call.arguments));
  }
  if (kind === 'tool_result') {
    return nonempty(payload.executionId) && nonempty(payload.toolCallId) && nonempty(payload.batchId) && nonempty(payload.toolName) && oneOf(payload.status, ['completed', 'failed', 'interrupted']) &&
      (payload.error === undefined || typeof payload.error === 'string');
  }
  return kind === 'plugin';
}

function validTokenUsage(value: unknown): boolean {
  return object(value) && ['inputTokens', 'outputTokens', 'totalTokens', 'cachedInputTokens', 'cacheWriteTokens', 'reasoningTokens'].every((key) =>
    value[key] === undefined || (typeof value[key] === 'number' && Number.isFinite(value[key]) && value[key] >= 0));
}

export function decodeCanonicalRecord(value: unknown): CanonicalRecord | null {
  if (!object(value) || !nonempty(value.id) || !(value.threadId === null || nonempty(value.threadId)) || !oneOf(value.kind, ['message', 'assistant', 'tool_result', 'plugin']) || !safeInt(value.seq) || !object(value.payload) || !nonempty(value.createdAt)) return null;
  if (value.scope !== undefined && typeof value.scope !== 'string') return null;
  if (!validRecordPayload(value.kind, value.payload)) return null;
  return value as unknown as CanonicalRecord;
}

function validHistoryBranch(value: unknown): boolean {
  return object(value) && nonempty(value.id) && (value.parentId === null || nonempty(value.parentId)) && nonempty(value.targetRecordId) && safeInt(value.targetSeq) && nonempty(value.createdAt) && typeof value.preview === 'string' && typeof value.onActivePath === 'boolean' && typeof value.active === 'boolean';
}

export function decodeThreadSnapshot(value: unknown): ThreadSnapshot | null {
  if (!object(value) || !decodeThread(value.thread) || !validSelection(value.modelSelection) || !array(value.records) || !array(value.executions) || !array(value.children)) return null;
  if (!value.records.every(decodeCanonicalRecord) || !value.executions.every(decodeExecution) || !value.children.every(decodeThread)) return null;
  if (!(value.contextUsage === null || (object(value.contextUsage) && safeInt(value.contextUsage.inputTokens) && oneOf(value.contextUsage.source, ['provider', 'provider+estimate', 'estimate'])))) return null;
  if (value.projectionStatus !== undefined && value.projectionStatus !== 'not_loaded') return null;
  if (value.activePathRecordIds !== undefined && (!array(value.activePathRecordIds) || !value.activePathRecordIds.every(nonempty))) return null;
  if (value.activePathExecutionIds !== undefined && (!array(value.activePathExecutionIds) || !value.activePathExecutionIds.every(nonempty))) return null;
  if (value.hasInactiveHistory !== undefined && typeof value.hasInactiveHistory !== 'boolean') return null;
  if (value.historyBranches !== undefined && (!array(value.historyBranches) || !value.historyBranches.every(validHistoryBranch))) return null;
  if (typeof value.hasEarlierRecords !== 'boolean' || !safeInt(value.historyPageSize) || value.historyPageSize === 0) return null;
  return value as unknown as ThreadSnapshot;
}

export function decodeThreadInitialSnapshotResponse(value: unknown): ThreadInitialSnapshotResponse | null {
  if (!object(value) || (value.mode !== 'initial' && value.mode !== 'complete')) return null;
  const snapshot = decodeThreadSnapshot(value.snapshot);
  if (!snapshot) return null;
  if (value.mode === 'initial' && (snapshot.projectionStatus !== 'not_loaded' || snapshot.contextUsage !== null)) return null;
  return value as unknown as ThreadInitialSnapshotResponse;
}

function validMcpServer(value: unknown): value is McpServerView {
  return object(value) && nonempty(value.id) && nonempty(value.name) && oneOf(value.transport, ['stdio', 'streamable-http']) &&
    oneOf(value.status, ['stopped', 'starting', 'connecting', 'ready', 'stopping', 'failed']) && typeof value.autoStart === 'boolean' && typeof value.visibleByDefault === 'boolean' &&
    typeof value.hasToken === 'boolean' && typeof value.localExecutionConfirmed === 'boolean' && typeof value.privateNetworkConfirmed === 'boolean' && nullableString(value.lastError) &&
    array(value.tools) && value.tools.every((tool) => object(tool) && nonempty(tool.name) && typeof tool.description === 'string');
}

export function decodeRuntimeEvent(value: unknown): RuntimeEvent | null {
  if (!object(value) || !nonempty(value.type)) return null;
  const thread = (key: string) => decodeThread(value[key]);
  const execution = (key: string) => decodeExecution(value[key]);
  const record = (key: string) => decodeCanonicalRecord(value[key]);
  const accepted = (): RuntimeEvent => value as unknown as RuntimeEvent;
  switch (value.type) {
    case 'record': return record('record') ? accepted() : null;
    case 'execution.updated': return execution('execution') ? accepted() : null;
    case 'thread.created': case 'thread.updated': case 'thread.hidden': return thread('thread') ? accepted() : null;
    case 'thread.tools.updated': return nonempty(value.threadId) ? accepted() : null;
    case 'thread.model-selection.updated': return nonempty(value.threadId) && validSelection(value.selection) ? accepted() : null;
    case 'model.delta': return nonempty(value.threadId) && nonempty(value.executionId) && typeof value.delta === 'string' && (value.offset === undefined || safeInt(value.offset)) ? accepted() : null;
    case 'model.reasoning_summary.delta': return nonempty(value.threadId) && nonempty(value.executionId) && typeof value.delta === 'string' ? accepted() : null;
    case 'model.tool_call.preview': return nonempty(value.threadId) && nonempty(value.executionId) && safeInt(value.index) && typeof value.argumentsText === 'string' && (value.id === undefined || typeof value.id === 'string') && (value.name === undefined || typeof value.name === 'string') ? accepted() : null;
    case 'model.draft-ended': return nonempty(value.threadId) && nonempty(value.executionId) ? accepted() : null;
    case 'model.resume.result': {
      if (!nonempty(value.threadId) || !nonempty(value.executionId) || !nonempty(value.requestId)) return null;
      if (value.status === 'unavailable') return accepted();
      if (value.status === 'gap') {
        const from = value.availableFromOffset;
        const through = value.availableThroughOffset;
        return safeInt(value.requestedOffset) && (from === null || safeInt(from)) && (through === null || safeInt(through)) &&
          ((from === null && through === null) || (from !== null && through !== null && from <= through)) ? accepted() : null;
      }
      if (value.status === 'available' && typeof value.text === 'string' && safeInt(value.fromOffset) && safeInt(value.nextOffset) && safeInt(value.latestOffset) && value.nextOffset === value.fromOffset + value.text.length && value.nextOffset === value.latestOffset) return accepted();
      return null;
    }
    case 'mcp.server.updated': return validMcpServer(value.server) ? accepted() : null;
    case 'mcp.server.deleted': return nonempty(value.serverId) ? accepted() : null;
    case 'mcp.tools.updated': return nonempty(value.serverId) && array(value.tools) && value.tools.every((tool) => object(tool) && nonempty(tool.name) && typeof tool.description === 'string') ? accepted() : null;
    case 'runtime.compaction': return nonempty(value.threadId) && oneOf(value.status, ['started', 'completed', 'failed']) ? accepted() : null;
    case 'runtime.error': return typeof value.message === 'string' && (value.threadId === undefined || nonempty(value.threadId)) && (value.executionId === undefined || nonempty(value.executionId)) && (value.source === undefined || typeof value.source === 'string') ? accepted() : null;
    case 'runtime.notice': return nonempty(value.threadId) && typeof value.message === 'string' ? accepted() : null;
    case 'model-catalog.updated': case 'models.updated': case 'connected': return accepted();
    case 'settings.updated': {
      const s = value.settings;
      return object(s) && typeof s.baseUrl === 'string' && typeof s.model === 'string' && typeof s.temperature === 'number' && Number.isFinite(s.temperature) && nonempty(s.provider) && typeof s.hasApiKey === 'boolean' &&
        (s.modelsByProvider === undefined || (object(s.modelsByProvider) && Object.values(s.modelsByProvider).every((name) => typeof name === 'string'))) ? accepted() : null;
    }
    case 'plugin.updated': case 'plugin.catalog.updated': return nonempty(value.pluginId) ? accepted() : null;
    case 'project.created': case 'project.updated': return object(value.project) && nonempty(value.project.id) && typeof value.project.name === 'string' && typeof value.project.workspacePath === 'string' && nonempty(value.project.createdAt) ? accepted() : null;
    default: return value.type.startsWith('plugin.') ? accepted() : null;
  }
}
