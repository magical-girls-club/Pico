import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ModelInputPromptSnapshot, ProjectionProvenance } from '../contracts/runtime.js';
import type { PluginModelCallRecord } from '../contracts/store.js';
import type { CanonicalRecord, ThreadModelSelection } from '../core/types.js';

export interface ResolvedSummaryEvidence {
  callId: string;
  range: { id: string; sourceHash: string; startSeq: number; endSeq: number };
  version: string;
  count: number;
  body: unknown[];
}

export function canonicalSummarySourceHash(records: readonly CanonicalRecord[]): string {
  return createHash('sha256')
    .update(JSON.stringify(records, null, 2))
    .digest('hex');
}

/**
 * Add this as a dedicated user message to a generic summary request's actual
 * turns. The full durable model-call prompt then proves which Canonical range
 * the call was prepared for. Generic producers must persist the same range and
 * hash in ProjectionProvenance.summary* fields.
 */
export function genericSummarySourceEvidenceTurn(input: {
  threadId: string;
  startSeq: number;
  endSeq: number;
  sourceHash: string;
}): { kind: 'message'; role: 'user'; content: string } {
  const binding = {
    threadId: input.threadId,
    startSeq: input.startSeq,
    endSeq: input.endSeq,
    sourceHash: input.sourceHash,
  };
  return {
    kind: 'message',
    role: 'user',
    content: `pico.summary-source-evidence/v1 ${JSON.stringify(binding)}`,
  };
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function projectedBody(
  prompt: ModelInputPromptSnapshot,
  item: ProjectionProvenance,
): Array<{ kind: 'message'; role: 'assistant'; content: string }> | null {
  const first = item.turnStartIndex;
  const last = item.turnEndIndex;
  if (
    !Number.isSafeInteger(first) ||
    !Number.isSafeInteger(last) ||
    first! < 0 ||
    last! <= first! ||
    last! > prompt.turns.length
  )
    return null;
  const body = prompt.turns.slice(first!, last!);
  const firstTurn = body[0];
  return body.length === 1 &&
    firstTurn?.kind === 'message' &&
    firstTurn.role === 'assistant' &&
    firstTurn.content.trim()
    ? (body as Array<{ kind: 'message'; role: 'assistant'; content: string }>)
    : null;
}

/** Shared, source-agnostic proof for a summary provenance item and its completed model call. */
export function resolveGenericSummaryEvidence(input: {
  item: ProjectionProvenance;
  prompt: ModelInputPromptSnapshot;
  threadId: string;
  selection: ThreadModelSelection;
  sourceHash: string;
  call: PluginModelCallRecord | undefined;
  expectedPurpose?: string;
  /** Legacy Rolling calls are source-bound by their v2 idempotency key. */
  requireSourceEvidence?: boolean;
}): ResolvedSummaryEvidence | null {
  const { item, prompt, threadId, selection, sourceHash, call } = input;
  const start = item.canonicalStartSeq;
  const end = item.canonicalEndSeq;
  const version = item.summaryVersion;
  const visible = item.summaryResponseVisibleTokens;
  const body = projectedBody(prompt, item);
  const response = object(call?.response);
  const callPrompt = object(call?.prompt);
  const callSelection = object(callPrompt?.tokenAccountingSelection);
  const callTurns = Array.isArray(callPrompt?.turns) ? callPrompt.turns : [];
  const responseUsage = object(response?.usage);
  const callUsage = object(call?.usage);
  const output = responseUsage?.outputTokens;
  const reasoning = responseUsage?.reasoningTokens;
  if (
    !count(start) ||
    start < 1 ||
    !count(end) ||
    end < start ||
    !version ||
    !count(visible) ||
    !body ||
    !item.summaryCallId ||
    !item.summarySourceHash ||
    item.summarySourceHash !== sourceHash ||
    (input.requireSourceEvidence !== false &&
      !callTurns.some((turn) => {
        const message = object(turn);
        return (
          message?.kind === 'message' &&
          message.role === 'user' &&
          message.content ===
            genericSummarySourceEvidenceTurn({
              threadId,
              startSeq: start!,
              endSeq: end!,
              sourceHash,
            }).content
        );
      })) ||
    !call ||
    call.id !== item.summaryCallId ||
    call.pluginId !== item.sourcePluginId ||
    call.threadId !== threadId ||
    call.status !== 'completed' ||
    (input.expectedPurpose !== undefined && call.purpose !== input.expectedPurpose) ||
    (item.summaryPurpose !== undefined && call.purpose !== item.summaryPurpose) ||
    !callSelection ||
    !isDeepStrictEqual(callSelection, selection) ||
    call.provider !== selection.provider ||
    call.model !== selection.model ||
    response?.content !== body[0]?.content ||
    (Array.isArray(response?.toolCalls) && response.toolCalls.length > 0) ||
    !count(output) ||
    !count(reasoning) ||
    reasoning > output ||
    output - reasoning !== visible ||
    callUsage?.outputTokens !== output ||
    callUsage?.reasoningTokens !== reasoning
  )
    return null;
  return {
    callId: item.summaryCallId,
    range: { id: item.id, sourceHash, startSeq: start!, endSeq: end! },
    version,
    count: visible,
    body,
  };
}

/**
 * Compatibility adapter for persisted Rolling Context v2 summaries. All plugin
 * private ID, version, purpose and idempotency parsing is intentionally confined here.
 */
export function resolveLegacyRollingSummaryEvidence(input: {
  item: ProjectionProvenance;
  prompt: ModelInputPromptSnapshot;
  threadId: string;
  selection: ThreadModelSelection;
  source: readonly CanonicalRecord[];
  call: PluginModelCallRecord | undefined;
}): ResolvedSummaryEvidence | null {
  const { item, prompt, threadId, selection, source, call } = input;
  if (item.sourcePluginId !== 'pico.rolling-context' || item.kind !== 'rolling_segment') return null;
  const start = item.canonicalStartSeq;
  const end = item.canonicalEndSeq;
  if (
    !count(start) ||
    !count(end) ||
    source.some((record) => record.kind !== 'assistant' && record.kind !== 'tool_result' && record.kind !== 'message')
  )
    return null;
  const sourceHash = canonicalSummarySourceHash(source);
  const segmentId = `rc-${createHash('sha256')
    .update(`${threadId}:${source[0]?.seq}:${source.at(-1)?.seq}:${sourceHash}`)
    .digest('hex')
    .slice(0, 20)}`;
  const legacyId = item.id === `rolling:${segmentId}` || item.id === `rolling:raw:${start}`;
  const version = item.summaryVersion;
  const directKey = `summary:direct-summary-v2:${segmentId}:${sourceHash}`;
  const retryPrefix = `summary:direct-summary-v2:${segmentId}-retry-`;
  const retrySuffix = `:${sourceHash}`;
  const idempotencyKey = call?.idempotencyKey ?? '';
  const retryNonce =
    idempotencyKey.startsWith(retryPrefix) && idempotencyKey.endsWith(retrySuffix)
      ? idempotencyKey.slice(retryPrefix.length, -retrySuffix.length)
      : '';
  if (
    !legacyId ||
    version !== `direct-summary-v2:${sourceHash.slice(0, 12)}` ||
    call?.purpose !== 'rolling-summary' ||
    !(idempotencyKey === directKey || /^[0-9a-f]{8}$/.test(retryNonce))
  )
    return null;
  // Historical snapshots predate generic source/model/purpose fields. Adapt in
  // memory, then run them through the same complete call, usage, and body checks.
  const adapted: ProjectionProvenance = {
    ...item,
    summarySourceHash: sourceHash,
    summaryPurpose: 'rolling-summary',
  };
  return resolveGenericSummaryEvidence({
    item: adapted,
    prompt,
    threadId,
    selection,
    sourceHash,
    call,
    expectedPurpose: 'rolling-summary',
    requireSourceEvidence: false,
  });
}
