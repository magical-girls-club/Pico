import type { CanonicalRecord, TokenUsage } from '../core/types.js';
import { runtimeContextCompaction } from '../contracts/canonical-projection.js';

export const RUNTIME_COMPACTION_MIN_RECENT_TURNS = 2;
export const RUNTIME_COMPACTION_MAX_SUMMARY_CHARS = 12_000;

export function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

export function diagnosticUsage(value: unknown): TokenUsage | null {
  const usage = objectValue(value);
  if (!usage) return null;
  const count = (key: string): number | undefined => {
    const raw = usage[key];
    return typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0
      ? Math.min(raw, 1_000_000_000_000)
      : undefined;
  };
  const inputTokens = count('inputTokens');
  const outputTokens = count('outputTokens');
  const totalTokens = count('totalTokens');
  const cachedInputTokens = count('cachedInputTokens');
  const cacheWriteTokens = count('cacheWriteTokens');
  const reasoningTokens = count('reasoningTokens');
  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    totalTokens === undefined &&
    cachedInputTokens === undefined &&
    cacheWriteTokens === undefined &&
    reasoningTokens === undefined
  ) return null;
  return {
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(totalTokens === undefined ? {} : { totalTokens }),
    ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
    ...(cacheWriteTokens === undefined ? {} : { cacheWriteTokens }),
    ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
  };
}

/** Bounded text-size proxy; it is not a provider tokenizer or token count. */
export function estimatePromptCharacters(value: unknown, limit: number): number {
  const pending: unknown[] = [value];
  let characters = 0;
  while (pending.length > 0 && characters < limit) {
    const value = pending.pop();
    if (typeof value === 'string') {
      characters = Math.min(limit, characters + value.length);
    } else if (typeof value === 'number' || typeof value === 'boolean') {
      characters = Math.min(limit, characters + String(value).length);
    } else if (value === null) {
      characters = Math.min(limit, characters + 4);
    } else if (Array.isArray(value)) {
      for (const entry of value) pending.push(entry);
    } else if (value && typeof value === 'object') {
      for (const key of Object.keys(value)) {
        characters = Math.min(limit, characters + key.length);
        pending.push((value as Record<string, unknown>)[key]);
        if (characters >= limit) break;
      }
    }
  }
  return characters;
}

export function validTokenCount(count: number | null): number | null {
  if (count === null) return null;
  if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('Projected token count must be a non-negative safe integer.');
  return count;
}

export function stableJson(value: unknown): string {
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (item && typeof item === 'object') {
      return Object.fromEntries(
        Object.entries(item as Record<string, unknown>)
          .filter(([, entry]) => entry !== undefined)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, entry]) => [key, normalize(entry)]),
      );
    }
    return item;
  };
  return JSON.stringify(normalize(value));
}

export function compactionBlockTokenEstimate(
  block: readonly CanonicalRecord[],
  previousBlock: readonly CanonicalRecord[] | undefined,
  limit: number,
): number {
  const assistant = [...block].reverse().find((record) => record.kind === 'assistant');
  const previousAssistant = previousBlock
    ? [...previousBlock].reverse().find((record) => record.kind === 'assistant')
    : undefined;
  const payload = assistant ? objectValue(assistant.payload) : null;
  const previousPayload = previousAssistant ? objectValue(previousAssistant.payload) : null;
  const usage = diagnosticUsage(payload?.usage);
  const previousUsage = diagnosticUsage(previousPayload?.usage);
  // Keep provider-observed per-round input deltas when available. If a round
  // cannot be attributed exactly, estimate from its complete Canonical records,
  // including opaque replay and multimodal payloads, and retain the minimum two
  // full invocations enforced by Runtime compaction.
  const contentEstimate = estimatePromptCharacters(block, limit);
  const sameModel = payload?.model === previousPayload?.model;
  const providersCompatible =
    typeof payload?.provider !== 'string' ||
    typeof previousPayload?.provider !== 'string' ||
    payload.provider === previousPayload.provider;
  if (sameModel && providersCompatible && usage?.inputTokens !== undefined && previousUsage?.inputTokens !== undefined) {
    const delta = usage.inputTokens - previousUsage.inputTokens;
    if (delta > 0) return Math.min(limit, Math.max(delta, contentEstimate));
  }
  return Math.max(1, contentEstimate);
}

export function activeRuntimeContextCompaction(records: readonly CanonicalRecord[]) {
  return runtimeContextCompaction(records);
}

export function isRuntimeContextCompactionReset(payload: Record<string, unknown> | null): boolean {
  return Boolean(
    payload?.pluginId === 'pico.runtime' &&
    payload.action === 'context-compaction-reset' &&
    payload.version === 1 &&
    Number.isSafeInteger(payload.resetThroughSeq) &&
    (payload.resetThroughSeq as number) >= 0 &&
    typeof payload.resetSourceHash === 'string' &&
    /^[a-f0-9]{64}$/i.test(payload.resetSourceHash),
  );
}
