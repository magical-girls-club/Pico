import { createHash } from "node:crypto";
import type { Digest, SourceRef, ThreadId } from "../contracts/common.js";
import type { ModelPrompt, ModelSelection, Usage } from "../contracts/model.js";
import type { Persistence } from "../contracts/persistence.js";

export type ContextMeasurement = {
  source: "provider" | "estimate" | "unknown";
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  modelIdentity?: string;
  reason?: string;
  measuredAt?: string;
};

export interface ContextObservation {
  threadId: ThreadId;
  invocationId: string;
  purpose: string;
  selection: ModelSelection;
  adapterId: string;
  prompt: ModelPrompt;
  inputDigest: Digest;
  contextRevision: string;
  projectionDigest?: Digest;
  unitLayout: Array<{ unitId: string; digest: string }>;
  sources: SourceRef[];
  usage: Usage;
  observedAt?: string;
}

export interface ContextUsageView {
  threadId: ThreadId;
  measurement: ContextMeasurement;
  basis: "recent_request" | "provider_delta" | "estimate" | "unknown";
  inputDigest?: Digest;
  promptTokens?: number;
  outputTokens?: number;
  contextRevision?: string;
  selectionDigest?: string;
  appendedSegmentTokens?: number;
  applicability?:
    "exact_current" | "current_estimate" | "last_request" | "stale" | "unknown";
  lastRequest?: ContextMeasurement;
}

export interface ContextAccountingPort {
  observe(input: ContextObservation): void;
  estimate(
    input: Pick<
      ContextObservation,
      "prompt" | "unitLayout" | "selection" | "adapterId"
    >,
  ): ContextMeasurement;
  view(input: {
    threadId: ThreadId;
    selection: ModelSelection;
    adapterId: string;
    prompt: ModelPrompt;
    inputDigest: Digest;
    unitLayout: Array<{ unitId: string; digest: string }>;
  }): ContextUsageView;
  latest(threadId: ThreadId): ContextUsageView;
}

type StoredObservation = {
  invocationId: string;
  purpose: string;
  selectionKey: string;
  adapterId: string;
  promptDigest: string;
  inputDigest: Digest;
  headerDigest: string;
  contextRevision: string;
  projectionDigest?: Digest;
  unitLayout: Array<{ unitId: string; digest: string }>;
  sourcesDigest: string;
  usage: Usage;
  observedAt: string;
  hasImageOrReplay: boolean;
  appendedSegmentTokens?: number;
};

const stable = (value: unknown): string => JSON.stringify(value);
const hash = (value: unknown): string =>
  createHash("sha256").update(stable(value)).digest("hex");
const selectionKey = (selection: ModelSelection): string => hash(selection);
export const contextSelectionDigest = selectionKey;
const promptHasOpaqueContent = (prompt: ModelPrompt): boolean =>
  prompt.turns.some(
    (turn) =>
      ("replay" in turn && Boolean(turn.replay)) ||
      ("media" in turn && Boolean(turn.media?.length)),
  );
const header = (prompt: ModelPrompt): unknown => ({
  systemText: prompt.systemText,
  tools: prompt.tools,
  parameters: prompt.parameters,
  cacheScopeRef: prompt.cacheScopeRef,
});

/** Bounded, expiring diagnostic metadata only; prompt bodies are never persisted. */
export class ContextAccounting implements ContextAccountingPort {
  private readonly repo;
  constructor(
    private readonly persistence: Persistence,
    private readonly options: {
      capacity?: number;
      ttlMs?: number;
      now?: () => number;
    } = {},
  ) {
    this.repo = persistence.owner("context-accounting");
  }
  private key(threadId: ThreadId, purpose = "primary"): string {
    return `observation/${threadId}/${purpose === "primary" ? "primary" : `aux-${purpose}`}`;
  }
  private now(): number {
    return (this.options.now ?? Date.now)();
  }
  private prune(): void {
    const rows = this.repo.list<StoredObservation>("observation/");
    const expireBefore = this.now() - (this.options.ttlMs ?? 30 * 60_000);
    const expired = rows.filter(
      (row) => Date.parse(row.value.observedAt) < expireBefore,
    );
    for (const row of expired) this.repo.delete(row.key, row.revision);
    const keep = Math.max(1, this.options.capacity ?? 2048);
    const remaining = rows
      .filter((row) => !expired.includes(row))
      .sort((a, b) => a.value.observedAt.localeCompare(b.value.observedAt));
    for (const row of remaining.slice(0, Math.max(0, remaining.length - keep)))
      this.repo.delete(row.key, row.revision);
  }
  observe(input: ContextObservation): void {
    this.prune();
    const promptDigest = hash(input.prompt);
    const key = this.key(input.threadId, input.purpose);
    const oldRow = this.repo.get<StoredObservation>(key);
    const old = oldRow?.value;
    let appendedSegmentTokens: number | undefined;
    if (input.purpose === "primary" && old) {
      const oldLayout = old.unitLayout ?? [];
      const prefixMatches =
        oldLayout.length < input.unitLayout.length &&
        oldLayout.every(
          (unit, index) =>
            input.unitLayout[index]?.unitId === unit.unitId &&
            input.unitLayout[index]?.digest === unit.digest,
        );
      const sameProjection =
        old.projectionDigest?.value !== undefined &&
        old.projectionDigest.value === input.projectionDigest?.value;
      if (
        prefixMatches &&
        sameProjection &&
        old.selectionKey === selectionKey(input.selection) &&
        old.adapterId === input.adapterId &&
        old.headerDigest === hash(header(input.prompt)) &&
        !old.hasImageOrReplay &&
        !promptHasOpaqueContent(input.prompt) &&
        old.usage.inputTokens !== undefined &&
        input.usage.inputTokens !== undefined &&
        input.usage.inputTokens >= old.usage.inputTokens
      ) {
        appendedSegmentTokens = input.usage.inputTokens - old.usage.inputTokens;
      }
    }
    const record: StoredObservation = {
      invocationId: input.invocationId,
      purpose: input.purpose,
      selectionKey: selectionKey(input.selection),
      adapterId: input.adapterId,
      promptDigest,
      inputDigest: input.inputDigest,
      headerDigest: hash(header(input.prompt)),
      contextRevision: input.contextRevision,
      ...(input.projectionDigest
        ? { projectionDigest: input.projectionDigest }
        : {}),
      unitLayout: structuredClone(input.unitLayout),
      sourcesDigest: hash(input.sources),
      usage: structuredClone(input.usage),
      observedAt: input.observedAt ?? new Date(this.now()).toISOString(),
      hasImageOrReplay: promptHasOpaqueContent(input.prompt),
      ...(appendedSegmentTokens === undefined ? {} : { appendedSegmentTokens }),
    };
    this.repo.put(key, record, oldRow?.revision ?? null);
    this.prune();
  }
  estimate(
    input: Pick<
      ContextObservation,
      "prompt" | "unitLayout" | "selection" | "adapterId"
    >,
  ): ContextMeasurement {
    if (promptHasOpaqueContent(input.prompt))
      return {
        source: "unknown",
        reason: "image_or_replay_has_no_reliable_token_mapping",
        modelIdentity: input.selection.modelId,
      };
    // Deliberately labeled estimate: this character heuristic is not provider tokenization.
    const serialized = stable(input.prompt);
    return {
      source: "estimate",
      inputTokens: Math.ceil(serialized.length / 4),
      modelIdentity: input.selection.modelId,
      reason: "serialized_prompt_characters_divided_by_four",
    };
  }
  view(input: {
    threadId: ThreadId;
    selection: ModelSelection;
    adapterId: string;
    prompt: ModelPrompt;
    inputDigest: Digest;
    unitLayout: Array<{ unitId: string; digest: string }>;
  }): ContextUsageView {
    this.prune();
    const row = this.repo.get<StoredObservation>(
      this.key(input.threadId, "primary"),
    )?.value;
    const promptDigest = hash(input.prompt);
    const base = { threadId: input.threadId, inputDigest: input.inputDigest };
    if (
      row &&
      row.selectionKey === selectionKey(input.selection) &&
      row.adapterId === input.adapterId &&
      row.promptDigest === promptDigest &&
      row.inputDigest.value === input.inputDigest.value &&
      row.inputDigest.algorithm === input.inputDigest.algorithm &&
      row.usage.inputTokens !== undefined
    ) {
      const tokens = row.usage.inputTokens;
      const out = row.usage.outputTokens;
      return {
        ...base,
        basis: "recent_request",
        applicability: "exact_current",
        promptTokens: tokens,
        ...(out === undefined ? {} : { outputTokens: out }),
        measurement: {
          source: "provider",
          inputTokens: tokens,
          ...(out === undefined ? {} : { outputTokens: out }),
          ...(row.usage.cachedInputTokens === undefined
            ? {}
            : { cachedInputTokens: row.usage.cachedInputTokens }),
          ...(row.usage.cacheWriteTokens === undefined
            ? {}
            : { cacheWriteTokens: row.usage.cacheWriteTokens }),
          modelIdentity: input.selection.modelId,
          measuredAt: row.observedAt,
        },
      };
    }
    const measurement = this.estimate({
      prompt: input.prompt,
      unitLayout: input.unitLayout,
      selection: input.selection,
      adapterId: input.adapterId,
    });
    return {
      ...base,
      basis: measurement.source === "estimate" ? "estimate" : "unknown",
      applicability:
        measurement.source === "estimate" ? "current_estimate" : "unknown",
      ...(measurement.inputTokens === undefined
        ? {}
        : { promptTokens: measurement.inputTokens }),
      measurement,
    };
  }
  latest(threadId: ThreadId): ContextUsageView {
    this.prune();
    const row = this.repo.get<StoredObservation>(
      this.key(threadId, "primary"),
    )?.value;
    if (!row)
      return {
        threadId,
        basis: "unknown",
        measurement: { source: "unknown", reason: "no_provider_observation" },
      };
    const tokens = row.usage.inputTokens;
    const output = row.usage.outputTokens;
    return {
      threadId,
      basis: tokens === undefined ? "unknown" : "recent_request",
      applicability: "last_request",
      inputDigest: row.inputDigest,
      contextRevision: row.contextRevision,
      selectionDigest: row.selectionKey,
      ...(row.appendedSegmentTokens === undefined
        ? {}
        : { appendedSegmentTokens: row.appendedSegmentTokens }),
      ...(tokens === undefined ? {} : { promptTokens: tokens }),
      ...(output === undefined ? {} : { outputTokens: output }),
      measurement:
        tokens === undefined
          ? {
              source: "unknown",
              modelIdentity: row.selectionKey,
              reason: "provider_input_usage_missing",
              measuredAt: row.observedAt,
            }
          : {
              source: "provider",
              inputTokens: tokens,
              ...(output === undefined ? {} : { outputTokens: output }),
              ...(row.usage.cachedInputTokens === undefined
                ? {}
                : { cachedInputTokens: row.usage.cachedInputTokens }),
              ...(row.usage.cacheWriteTokens === undefined
                ? {}
                : { cacheWriteTokens: row.usage.cacheWriteTokens }),
              modelIdentity: row.selectionKey,
              measuredAt: row.observedAt,
            },
      ...(tokens === undefined
        ? {}
        : {
            lastRequest: {
              source: "provider" as const,
              inputTokens: tokens,
              ...(output === undefined ? {} : { outputTokens: output }),
              ...(row.usage.cachedInputTokens === undefined
                ? {}
                : { cachedInputTokens: row.usage.cachedInputTokens }),
              ...(row.usage.cacheWriteTokens === undefined
                ? {}
                : { cacheWriteTokens: row.usage.cacheWriteTokens }),
              modelIdentity: row.selectionKey,
              measuredAt: row.observedAt,
            },
          }),
    };
  }
}
