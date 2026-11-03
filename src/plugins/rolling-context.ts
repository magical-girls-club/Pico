import type {
  ActorRef,
  CommandContext,
  JsonObject,
  Revision,
  SourceRef,
  ThreadId,
} from "../contracts/common.js";
import type {
  FixedToolCall,
  ToolDescriptor,
  ToolOutcome,
} from "../contracts/tool.js";
import type { ContextReadView, ContextUnitView } from "../context/contracts.js";
import type {
  PluginHttpRequest,
  PluginRuntime,
  PluginServices,
} from "./contracts.js";
import { digestJson } from "../codec/digest.js";
import { commandIntentDigest } from "../codec/intent.js";
import { DomainError, asContractError } from "../codec/errors.js";

const pluginId = "pico.rolling-context",
  owner = { moduleId: pluginId, entityType: "plugin", entityId: pluginId };
type Tier = "hot" | "warm";
type SummaryStatus =
  "missing" | "pending" | "completed" | "failed" | "cannot_estimate";
interface Economics {
  provider: string;
  model: string;
  inputPerMillion: number;
  cachedInputPerMillion: number;
  cacheWritePerMillion: number;
  expectedFutureCalls: number;
  revision: Revision;
  updatedAt: string;
}
interface SegmentState {
  threadId: string;
  segmentId: string;
  sourceHash: string;
  tier: Tier;
  summaryStatus: SummaryStatus;
  summary?: string;
  summaryVersion: number;
  summaryInvocationId?: string;
  summaryCommandId?: string;
  summaryError?: string;
  summaryChars?: number;
  sourceSnapshot: JsonObject;
  sourceRefs: SourceRef[];
  startSeq: number;
  endSeq: number;
  sourceRecordIds: string[];
  evaluator: {
    status: string;
    recommendation?: string;
    reason?: string;
    expectedSavings?: number | null;
    cacheCostDataKnown: boolean;
  };
  transitions: Array<{
    from: Tier;
    to: Tier;
    reason: string;
    createdAt: string;
  }>;
  revision: Revision;
  updatedAt: string;
}
interface Attempt {
  digest: string;
  threadId: string;
  segmentId: string;
  commandId: string;
  generation: number;
  status: "pending" | "completed" | "failed";
  result?: SegmentState;
  error?: string;
}
const next = (r: Revision) => (BigInt(r) + 1n).toString() as Revision;
const json = <T>(v: T) => JSON.parse(JSON.stringify(v)) as JsonObject;
const noExtra = { type: "object", additionalProperties: false } as JsonObject;
const compactSchema = {
  type: "object",
  additionalProperties: false,
  required: ["keep_recent_rounds"],
  properties: {
    keep_recent_rounds: { type: "integer", minimum: 0, maximum: 500 },
  },
} as JsonObject;
const segmentSchema = {
  type: "object",
  additionalProperties: false,
  required: ["segment_id"],
  properties: { segment_id: { type: "string", minLength: 1, maxLength: 160 } },
} as JsonObject;
const toolOwner = {
  moduleId: pluginId,
  entityType: "tool",
  entityId: "rolling",
};
const descriptor = (
  name: string,
  schema: JsonObject,
  description: string,
): ToolDescriptor => ({
  toolId: `${pluginId}.${name}`,
  owner: toolOwner,
  name,
  description,
  inputSchema: schema,
  schema: {
    owner: toolOwner,
    schemaId: `${name}.v1`,
    revision: "1" as Revision,
    dialect: "json-schema-draft-07",
    digest: digestJson(schema),
  },
  source: "runtime",
  target: { kind: "runtime", handlerId: name },
  resultMaxBytes: 64_000,
  runWithinMs: 120_000,
});
const text = (x: unknown, max = 2000) =>
  typeof x === "string" ? x.slice(0, max) : "";

/** Rolling stores summaries and segment transitions separately from canonical Context history. */
export class RollingContextPlugin {
  readonly runtime: PluginRuntime;
  private readonly repo;
  constructor(private readonly services: PluginServices) {
    this.repo = services.repository(pluginId);
    this.runtime = {
      manifest: {
        pluginId,
        pluginVersion: "1.0.0",
        hostApi: { name: "pico.plugin-host", major: 1 },
        entrypoints: { runtime: "builtin:rolling-context", ui: "index.html" },
        uiAssetsRoot: "ui/pico.rolling-context",
        capabilities: [
          "context.rolling.read",
          "context.rolling.write",
          "model.calls.auxiliary",
        ],
        stateSchemas: [],
        modelCalls: [{ purpose: "rolling.summary", selectionMode: "thread" }],
        projectionPriority: 40,
        tools: [
          {
            descriptor: descriptor(
              "rolling_segments",
              noExtra,
              "Inspect Rolling Context model round segments, tier, summaries, evaluator status, and evidence.",
            ),
            modelVisibleByDefault: true,
          },
          {
            descriptor: descriptor(
              "rolling_recall",
              segmentSchema,
              "Retrieve the exact saved source snapshot for a Rolling Context segment.",
            ),
            modelVisibleByDefault: true,
          },
          {
            descriptor: descriptor(
              "rolling_pin",
              segmentSchema,
              "Keep a hot model round in verbatim context. Warm segments cannot be pinned without restoring their Context range.",
            ),
            modelVisibleByDefault: true,
          },
          {
            descriptor: descriptor(
              "rolling_warm",
              segmentSchema,
              "Compact one summarized hot model round after the positive economics gate.",
            ),
            modelVisibleByDefault: true,
          },
          {
            descriptor: descriptor(
              "rolling_compact",
              compactSchema,
              "Warm eligible older summarized rounds while keeping the requested number of recent completed rounds hot.",
            ),
            modelVisibleByDefault: true,
          },
        ],
      },
      contributions: {
        panels: [
          {
            id: "rolling-context",
            label: "Rolling Context",
            placement: "thread-toolbar",
            schema: noExtra,
          },
        ],
        ui: [
          {
            entryId: "webui",
            entry: "webui",
            entrypoint: "index.html",
            id: "rolling-context",
            slot: "thread.toolbar",
            label: "Rolling Context",
            description:
              "Inspect rolling segments, sources, model inputs, and cost estimate settings.",
            component: "RollingContextPanel",
            placement: "thread-toolbar",
            supportsPopover: true,
            toolNames: [
              "rolling_segments",
              "rolling_recall",
              "rolling_pin",
              "rolling_warm",
              "rolling_compact",
            ],
          },
        ],
      },
      routes: [
        {
          method: "GET",
          path: "/segments",
          capability: "context.rolling.read",
          handle: (r) => this.listHttp(r),
        },
        {
          method: "GET",
          path: "/inputs",
          capability: "context.rolling.read",
          handle: (r) => this.inputsHttp(r),
        },
        {
          method: "GET",
          path: "/source",
          capability: "context.rolling.read",
          handle: (r) => this.sourceHttp(r),
        },
        {
          method: "GET",
          path: "/economics",
          capability: "context.rolling.read",
          handle: (r) => this.economicsHttp(r),
        },
        {
          method: "PUT",
          path: "/economics",
          capability: "context.rolling.write",
          handle: (r) => this.saveEconomicsHttp(r),
        },
        {
          method: "POST",
          path: "/action",
          capability: "context.rolling.write",
          handle: (r) => this.actionHttp(r),
        },
      ],
      toolHandlers: {
        rolling_segments: (c, s) => this.tool(c, s, "segments"),
        rolling_recall: (c, s) => this.tool(c, s, "recall"),
        rolling_pin: (c, s) => this.tool(c, s, "pin"),
        rolling_warm: (c, s) => this.tool(c, s, "warm"),
        rolling_compact: (c, s) => this.tool(c, s, "compact"),
      },
      project: (input) => this.project(input.threadId, input.context),
    };
  }

  /** Called by Runtime immediately before a new primary model invocation. */
  async beforePrimaryModel(input: {
    threadId: string;
    actor: ActorRef;
    selection: import("../contracts/model.js").ModelSelection;
  }): Promise<void> {
    const view = this.services.context.readView({
      threadId: input.threadId as ThreadId,
    });
    const rounds = view.units.filter(
      (u) =>
        u.kind === "model_round" &&
        (u.body as Record<string, unknown>).closed === true,
    );
    const latest = rounds.at(-1);
    if (!latest) return;
    const existing = this.state(input.threadId, latest.unitId, latest);
    if (
      existing.summaryStatus === "completed" ||
      existing.summaryStatus === "pending"
    )
      return;
    const profile = this.economics(input.threadId);
    if (!this.matches(profile, input.selection)) return;
    if (this.hasOpaqueOrImage(latest)) return;
    const result = this.economicsResult(profile, latest, "before_next_primary");
    if (!result.eligible) return;
    try {
      await this.generate({
        threadId: input.threadId,
        segment: latest,
        commandId: `boundary:${(latest.body as Record<string, unknown>).invocationId ?? latest.unitId}`,
        actor: input.actor,
        source: "boundary",
      });
    } catch {
      /* Rolling summary failure never blocks the primary model step. */
    }
  }

  private list(threadId: string) {
    const view = this.view(threadId),
      visible = new Map(view.units.map((x) => [x.unitId, x]));
    const stored = this.repo
      .list<SegmentState>(`thread/${threadId}/segment/`)
      .map((x) => x.value);
    const byId = new Map(stored.map((x) => [x.segmentId, x]));
    for (const unit of view.units) {
      if (
        unit.kind === "model_round" &&
        (unit.body as Record<string, unknown>).closed === true
      )
        byId.set(unit.unitId, this.state(threadId, unit.unitId, unit));
      else if (unit.kind === "summary")
        this.importWarmSummary(threadId, unit, byId);
    }
    return [...byId.values()]
      .map((x) => ({
        ...x,
        sourceHash: x.sourceHash,
        summaryStatus: x.summaryStatus,
        evaluator: structuredClone(x.evaluator),
        transitions: structuredClone(x.transitions),
        sourceRecordIds: [...x.sourceRecordIds],
      }))
      .sort((a, b) => a.startSeq - b.startSeq)
      .map((x) => ({
        ...x,
        id: x.segmentId,
        currentlyVisible: visible.has(x.segmentId),
      }));
  }
  private state(
    threadId: string,
    segmentId: string,
    unit: ContextUnitView,
  ): SegmentState {
    const key = this.segmentKey(threadId, segmentId),
      row = this.repo.get<SegmentState>(key);
    if (row) return row.value;
    const seq = this.nearbySeq(this.view(threadId), unit.unitId);
    const snapshot = json(unit.body);
    const result: SegmentState = {
      threadId,
      segmentId,
      sourceHash: unit.digest,
      tier: "hot",
      summaryStatus: "missing",
      summaryVersion: 0,
      sourceSnapshot: snapshot,
      sourceRefs: structuredClone(unit.sourceRefs),
      startSeq: seq,
      endSeq: seq,
      sourceRecordIds: unit.sourceRefs.map((s) => s.itemId),
      evaluator: {
        status: "not_evaluated",
        reason: "No summary has been generated.",
        cacheCostDataKnown: false,
      },
      transitions: [],
      revision: "1" as Revision,
      updatedAt: new Date().toISOString(),
    };
    return result;
  }
  private importWarmSummary(
    threadId: string,
    unit: ContextUnitView,
    byId: Map<string, SegmentState>,
  ) {
    const body = unit.body as Record<string, unknown>,
      evidence = body.evidence as Record<string, unknown> | undefined,
      producer =
        typeof evidence?.producerInvocationId === "string"
          ? evidence.producerInvocationId
          : "";
    if (!producer.startsWith("rolling-summary:")) return;
    const id = producer.split(":").at(-2) ?? unit.unitId;
    const prior = byId.get(id);
    if (prior) {
      prior.tier = "warm";
      prior.summaryStatus = "completed";
      prior.summary = text(body.text, 8000);
      byId.set(id, prior);
    }
  }
  private economicsKey(threadId: string) {
    return `thread/${threadId}/economics`;
  }
  private economics(threadId: string) {
    return this.repo.get<Economics>(this.economicsKey(threadId))?.value;
  }
  private matches(
    profile: Economics | undefined,
    selection: import("../contracts/model.js").ModelSelection,
  ) {
    return (
      !!profile &&
      profile.provider === selection.instanceId &&
      profile.model === selection.modelId
    );
  }
  private economicsResult(
    profile: Economics | undefined,
    unit: ContextUnitView,
    reason: string,
    actualSummaryChars?: number,
  ) {
    if (!profile)
      return {
        eligible: false,
        score: null,
        reason: "cost settings are missing",
      };
    if (!this.hasOpaqueOrImage(unit)) {
      const sourceChars = JSON.stringify(unit.body).length,
        predictedSummaryChars =
          actualSummaryChars ?? Math.max(200, Math.ceil(sourceChars * 0.3)),
        future = profile.expectedFutureCalls;
      const costInput = (sourceChars * profile.inputPerMillion) / 1e6;
      const oldCache =
        ((sourceChars * profile.cachedInputPerMillion) / 1e6) * future;
      const summaryCache =
        (predictedSummaryChars *
          (profile.cacheWritePerMillion +
            profile.cachedInputPerMillion * future)) /
        1e6;
      const score = oldCache - summaryCache - costInput;
      return {
        eligible: score > 0,
        score,
        reason: score > 0 ? reason : "estimated savings are not positive",
      };
    }
    return {
      eligible: false,
      score: null,
      reason: "image or opaque replay prevents a safe estimate",
    };
  }
  private hasOpaqueOrImage(unit: ContextUnitView) {
    const body = unit.body as Record<string, unknown>;
    if (body.replay) return true;
    const slots = Array.isArray(body.slots) ? body.slots : [];
    for (const slot of slots) {
      if (!slot || typeof slot !== "object") continue;
      const outcome = (slot as Record<string, unknown>).outcome;
      if (!outcome || typeof outcome !== "object") continue;
      const result = (outcome as Record<string, unknown>).result;
      if (!result || typeof result !== "object") continue;
      const value = (result as Record<string, unknown>).value;
      if (
        value &&
        typeof value === "object" &&
        (value as Record<string, unknown>).kind ===
          "pico.multimodal-tool-result"
      )
        return true;
    }
    return false;
  }
  private nearbySeq(view: ContextReadView, unitId: string) {
    const index = view.units.findIndex((u) => u.unitId === unitId);
    for (let i = index - 1; i >= 0; i--) {
      const body = view.units[i]!.body as Record<string, unknown>;
      if (typeof body.acceptedSeq === "string")
        return Number(body.acceptedSeq) || 0;
    }
    return 0;
  }
  private view(threadId: string) {
    return this.services.context.readView({ threadId: threadId as ThreadId });
  }
  private segmentKey(threadId: string, segmentId: string) {
    return `thread/${threadId}/segment/${encodeURIComponent(segmentId)}`;
  }
  private safeThread(actor: ActorRef, threadId: string) {
    const relation = this.services.relationships?.get(threadId as ThreadId);
    if (!relation)
      throw new DomainError(
        "not_found",
        "rolling.thread_unavailable",
        "Thread is unavailable.",
      );
    if (
      actor.kind === "user" &&
      actor.principalId !== relation.ownerPrincipalId
    )
      throw new DomainError(
        "forbidden",
        "rolling.thread_scope",
        "Thread is outside your ownership.",
      );
    if (
      actor.kind !== "user" &&
      !(
        actor.originOwner?.moduleId === "runtime" &&
        actor.originOwner.entityType === "thread" &&
        actor.originOwner.entityId === threadId
      )
    )
      throw new DomainError(
        "forbidden",
        "rolling.thread_scope",
        "Caller is outside the current Thread.",
      );
    return relation;
  }
  private httpThread(r: PluginHttpRequest) {
    const threadId = r.query.threadId ?? String(r.body.threadId ?? "");
    if (!threadId)
      throw new DomainError(
        "validation",
        "rolling.thread_required",
        "threadId is required.",
      );
    this.safeThread(r.actor, threadId);
    return threadId;
  }
  private listHttp(r: PluginHttpRequest) {
    const threadId = this.httpThread(r);
    return { segments: this.list(threadId) };
  }
  private inputsHttp(r: PluginHttpRequest) {
    const threadId = this.httpThread(r),
      executions = this.services
        .threads()
        .executionViews(threadId as ThreadId, { limit: 200 })
        .filter((x) => x.kind === "model");
    const inputs = executions.flatMap((execution) => {
      const diagnostics = this.services.modelsInvocations?.forExecution(
        threadId,
        execution.executionId,
      );
      const rows = Array.isArray(diagnostics) ? diagnostics : [];
      if (!rows.length)
        return [
          {
            executionId: execution.executionId,
            attempt: {
              id: execution.executionId,
              status: execution.state,
              createdAt: execution.createdAt,
              prompt: null,
              error: execution.error?.message ?? null,
            },
          },
        ];
      return rows.flatMap((raw: unknown) => {
        if (!raw || typeof raw !== "object") return [];
        const invocation = raw as Record<string, unknown>,
          request =
            invocation.request && typeof invocation.request === "object"
              ? (invocation.request as Record<string, unknown>)
              : undefined,
          selection = request?.selection as Record<string, unknown> | undefined,
          prompt = request?.prompt as Record<string, unknown> | undefined;
        const attempts = Array.isArray(invocation.attempts)
          ? invocation.attempts
          : [];
        return attempts.map((attempt: unknown) => {
          const a =
            attempt && typeof attempt === "object"
              ? (attempt as Record<string, unknown>)
              : {};
          return {
            executionId: execution.executionId,
            attempt: {
              id: a.attemptId ?? invocation.invocationId,
              status: a.status ?? invocation.status,
              createdAt: a.startedAt ?? invocation.createdAt,
              prompt: prompt
                ? {
                    model: selection?.modelId ?? "model unknown",
                    selection,
                    systemText: prompt.systemText,
                    turns: prompt.turns,
                    tools: prompt.tools,
                  }
                : null,
              error: a.error ?? invocation.error ?? null,
            },
          };
        });
      });
    });
    return { inputs };
  }
  private sourceHttp(r: PluginHttpRequest) {
    const threadId = this.httpThread(r),
      id = r.query.segmentId;
    if (!id)
      throw new DomainError(
        "validation",
        "rolling.segment_required",
        "segmentId is required.",
      );
    const state = this.repo.get<SegmentState>(
      this.segmentKey(threadId, id),
    )?.value;
    if (!state)
      throw new DomainError(
        "not_found",
        "rolling.segment_missing",
        "Rolling segment source is unavailable.",
      );
    return {
      source: JSON.stringify(
        {
          unitId: id,
          sourceHash: state.sourceHash,
          sourceRecordIds: state.sourceRecordIds,
          sourceRefs: state.sourceRefs,
          body: state.sourceSnapshot,
        },
        null,
        2,
      ),
    };
  }
  private economicsHttp(r: PluginHttpRequest) {
    const threadId = this.httpThread(r),
      economics = this.economics(threadId);
    return { economics: economics ? { ...economics } : null };
  }
  private saveEconomicsHttp(r: PluginHttpRequest) {
    if (r.actor.kind !== "user")
      throw new DomainError(
        "forbidden",
        "rolling.user_only",
        "Only a user can set Rolling cost estimates.",
      );
    const threadId = this.httpThread(r),
      thread = this.services.threads().get(threadId as ThreadId);
    if (thread.kind !== "found")
      throw new DomainError(
        "not_found",
        "rolling.thread_missing",
        "Thread is unavailable.",
      );
    const body = r.body,
      provider = text(body.provider, 160).trim(),
      model = text(body.model, 256).trim();
    if (
      !provider ||
      !model ||
      provider !== thread.value.modelSelection.instanceId ||
      model !== thread.value.modelSelection.modelId
    )
      throw new DomainError(
        "validation",
        "rolling.economics_selection",
        "Cost estimate must match the Thread current provider and model.",
      );
    const fields = [
      "inputPerMillion",
      "cachedInputPerMillion",
      "cacheWritePerMillion",
      "expectedFutureCalls",
    ] as const;
    const values = Object.fromEntries(fields.map((k) => [k, body[k]]));
    if (
      fields.some(
        (k) =>
          typeof values[k] !== "number" ||
          !Number.isFinite(values[k]) ||
          Number(values[k]) < 0,
      ) ||
      !Number.isInteger(values.expectedFutureCalls) ||
      Number(values.expectedFutureCalls) < 1 ||
      Number(values.expectedFutureCalls) > 1_000_000
    )
      throw new DomainError(
        "validation",
        "rolling.economics_values",
        "Enter nonnegative rates and a positive expected call count.",
      );
    const intent = { threadId, provider, model, ...values };
    return this.command(r.context, intent, () => {
      const old = this.repo.get<Economics>(this.economicsKey(threadId));
      if (old && body.expectedRevision !== old.value.revision)
        throw new DomainError(
          "conflict",
          "rolling.economics_revision",
          "Cost estimate changed; reload before saving.",
        );
      const saved: Economics = {
        provider,
        model,
        inputPerMillion: Number(values.inputPerMillion),
        cachedInputPerMillion: Number(values.cachedInputPerMillion),
        cacheWritePerMillion: Number(values.cacheWritePerMillion),
        expectedFutureCalls: Number(values.expectedFutureCalls),
        revision: old ? next(old.value.revision) : ("1" as Revision),
        updatedAt: new Date().toISOString(),
      };
      this.repo.put(this.economicsKey(threadId), saved, old?.revision ?? null);
      this.audit(r.context, threadId, "rolling.economics.updated", {
        revision: saved.revision,
      });
      return { economics: saved };
    });
  }
  private actionHttp(r: PluginHttpRequest) {
    const threadId = this.httpThread(r),
      action = text(r.body.action, 64),
      segmentId = text(r.body.segmentId, 160),
      commandId = text(r.body.commandId, 160);
    if (action === "refresh") return { segments: this.list(threadId) };
    if (action === "retry-summary") {
      if (!commandId)
        throw new DomainError(
          "validation",
          "rolling.command_id",
          "commandId is required for retry-summary.",
        );
      const segment = this.visibleRound(threadId, segmentId);
      return this.generate({
        threadId,
        segment,
        commandId,
        actor: r.actor,
        source: "manual",
      });
    }
    if (action === "pin")
      return { segment: this.pin(threadId, segmentId, r.context) };
    if (action === "warm")
      return this.warm(threadId, segmentId, r.context, r.actor, "manual");
    if (action === "compact-all")
      return this.compact(
        threadId,
        Number(r.body.keep_recent_rounds ?? 2),
        r.context,
        r.actor,
      );
    throw new DomainError(
      "validation",
      "rolling.action",
      "Unknown Rolling action.",
    );
  }
  private visibleRound(threadId: string, segmentId: string) {
    const unit = this.view(threadId).units.find((x) => x.unitId === segmentId);
    if (
      !unit ||
      unit.kind !== "model_round" ||
      (unit.body as Record<string, unknown>).closed !== true
    )
      throw new DomainError(
        "not_found",
        "rolling.segment_missing",
        "A visible closed model round is required.",
      );
    return unit;
  }
  private async generate(input: {
    threadId: string;
    segment: ContextUnitView;
    commandId: string;
    actor: ActorRef;
    source: "manual" | "boundary";
  }) {
    const { threadId, segment, commandId } = input;
    if (this.hasOpaqueOrImage(segment))
      throw new DomainError(
        "unavailable",
        "rolling.cannot_estimate",
        "Image or opaque replay prevents safe summary generation.",
      );
    const thread = this.services.threads().get(threadId as ThreadId);
    if (thread.kind !== "found")
      throw new DomainError(
        "not_found",
        "rolling.thread_missing",
        "Thread is unavailable.",
      );
    const profile = this.economics(threadId);
    if (!this.matches(profile, thread.value.modelSelection))
      throw new DomainError(
        "validation",
        "rolling.economics_mismatch",
        "Save complete cost settings matching the Thread current provider and model before summarizing.",
      );
    const gate = this.economicsResult(profile, segment, "summary");
    if (!gate.eligible)
      throw new DomainError(
        "validation",
        "rolling.not_profitable",
        `Summary paused: ${gate.reason}.`,
      );
    const generationKey = `thread/${threadId}/attempt/${encodeURIComponent(commandId)}`,
      intentDigest = digestJson({
        threadId,
        segmentId: segment.unitId,
        sourceHash: segment.digest,
        source: input.source,
      }).value;
    let attempt = this.repo.get<Attempt>(generationKey)?.value;
    if (attempt && attempt.digest !== intentDigest)
      throw new DomainError(
        "conflict",
        "rolling.command_conflict",
        "commandId was already used for a different summary request.",
      );
    if (attempt?.status === "completed" && attempt.result)
      return { segment: attempt.result, duplicate: true };
    if (!attempt) {
      attempt = {
        digest: intentDigest,
        threadId,
        segmentId: segment.unitId,
        commandId,
        generation:
          (this.repo.get<SegmentState>(
            this.segmentKey(threadId, segment.unitId),
          )?.value.summaryVersion ?? 0) + 1,
        status: "pending",
      };
      this.services.persistence.transaction(() =>
        this.repo.put(generationKey, attempt!, null),
      );
    }
    const current = this.visibleRound(threadId, segment.unitId);
    if (current.digest !== segment.digest)
      throw new DomainError(
        "conflict",
        "rolling.source_changed",
        "Canonical model round changed; reload before summarizing.",
      );
    const invocationId = `rolling-summary:${threadId}:${segment.unitId}:${commandId}`;
    const state = this.state(threadId, segment.unitId, segment);
    const leaseId = `rolling:${threadId}:${segment.unitId}`;
    let timer: ReturnType<typeof setInterval> | undefined;
    await this.services.leases.renew({
      threadId,
      pluginId,
      leaseId,
      ttlMs: 120_000,
    });
    timer = setInterval(
      () =>
        void this.services.leases
          .renew({ threadId, pluginId, leaseId, ttlMs: 120_000 })
          .catch(() => {}),
      30_000,
    );
    timer.unref?.();
    try {
      const selection = thread.value.modelSelection,
        ctx: CommandContext = {
          operationId: invocationId,
          actor: input.actor,
          receiverAuthority: this.services.persistence.authority,
          requiredContract: { name: "pico.plugin-host", major: 1 },
        },
        completion = await this.services.auxModel.invoke({
          ctx,
          pluginId,
          purpose: "rolling.summary",
          selection,
          prompt: `Summarize only this completed assistant model round and its tool results. Preserve decisions, constraints, names, and unresolved questions. Do not include unrelated user messages. Return only a concise factual summary.\n\n${JSON.stringify(segment.body).slice(0, 48_000)}`,
          sources: structuredClone(segment.sourceRefs),
          operationId: invocationId,
        });
      const summary = completion.text
        .trim()
        .replace(/^```(?:text|markdown)?\s*/i, "")
        .replace(/\s*```$/, "")
        .slice(0, 8000);
      if (!summary)
        throw new DomainError(
          "validation",
          "rolling.empty_summary",
          "Summary model returned no summary.",
        );
      const after = this.visibleRound(threadId, segment.unitId);
      if (after.digest !== segment.digest)
        throw new DomainError(
          "conflict",
          "rolling.source_changed",
          "Canonical model round changed while its summary was generated.",
        );
      const score = this.economicsResult(
        profile,
        segment,
        "summary",
        summary.length,
      );
      const { summaryError: _previousError, ...cleanState } = state;
      const resultState = this.transition(
        {
          ...cleanState,
          sourceHash: segment.digest,
          summary,
          summaryStatus: "completed",
          summaryVersion: state.summaryVersion + 1,
          summaryInvocationId: invocationId,
          summaryCommandId: commandId,
          summaryChars: summary.length,
          evaluator: {
            status: "evaluated",
            recommendation: score.eligible ? "positive" : "not_profitable",
            reason: score.reason,
            expectedSavings: score.score,
            cacheCostDataKnown: true,
          },
          updatedAt: new Date().toISOString(),
          revision: next(state.revision),
        },
        "hot",
        "hot",
        "summary_generated",
      );
      this.services.persistence.transaction(() => {
        this.repo.put(
          this.segmentKey(threadId, segment.unitId),
          resultState,
          this.repo.get(this.segmentKey(threadId, segment.unitId))?.revision ??
            null,
        );
        attempt = { ...attempt!, status: "completed", result: resultState };
        this.repo.put(
          generationKey,
          attempt,
          this.repo.get(generationKey)!.revision,
        );
        this.audit(ctx, threadId, "rolling.summary.completed", {
          segmentId: segment.unitId,
          summaryVersion: resultState.summaryVersion,
          sourceHash: resultState.sourceHash,
        });
      });
      return {
        segment: resultState,
        duplicate: false,
        usage: completion.usage,
      };
    } catch (error) {
      const latest = this.repo.get<SegmentState>(
        this.segmentKey(threadId, segment.unitId),
      );
      if (latest) {
        const failed = {
          ...latest.value,
          summaryStatus: "failed" as const,
          summaryError: asContractError(error).message,
          evaluator: {
            status: "paused",
            recommendation: "retry",
            reason: asContractError(error).message,
            cacheCostDataKnown: true,
          },
          updatedAt: new Date().toISOString(),
          revision: next(latest.value.revision),
        };
        this.services.persistence.transaction(() =>
          this.repo.put(
            this.segmentKey(threadId, segment.unitId),
            failed,
            latest.revision,
          ),
        );
      }
      attempt = {
        ...attempt!,
        status: "failed",
        error: asContractError(error).message,
      };
      const row = this.repo.get<Attempt>(generationKey);
      if (row)
        this.services.persistence.transaction(() =>
          this.repo.put(generationKey, attempt!, row.revision),
        );
      throw error;
    } finally {
      if (timer) clearInterval(timer);
      await this.services.leases
        .release({ threadId, pluginId, leaseId })
        .catch(() => {});
    }
  }
  private transition(
    state: SegmentState,
    from: Tier,
    to: Tier,
    reason: string,
  ): SegmentState {
    return {
      ...state,
      tier: to,
      transitions: [
        ...state.transitions,
        { from, to, reason, createdAt: new Date().toISOString() },
      ],
      revision: next(state.revision),
    };
  }
  private pin(threadId: string, id: string, ctx: CommandContext) {
    const view = this.view(threadId),
      visible = view.units.find(
        (x) => x.unitId === id && x.kind === "model_round",
      );
    let state = this.repo.get<SegmentState>(
      this.segmentKey(threadId, id),
    )?.value;
    if (visible) {
      state = state ?? this.state(threadId, id, visible);
      if (state.tier === "hot") return state;
    } else {
      state =
        state ??
        (() => {
          throw new DomainError(
            "not_found",
            "rolling.segment_missing",
            "Rolling segment is unavailable.",
          );
        })();
      const summary = view.units.find(
        (x) =>
          x.kind === "summary" &&
          (
            (x.body as Record<string, unknown>).evidence as
              Record<string, unknown> | undefined
          )?.producerInvocationId === state!.summaryInvocationId,
      );
      if (!summary)
        throw new DomainError(
          "conflict",
          "rolling.warm_restore_unavailable",
          "Warm source is no longer visible on this branch.",
        );
      this.services.persistence.transaction(() =>
        this.services.context.restoreRange({
          threadId: threadId as ThreadId,
          branchId: view.branchId,
          summaryUnitId: summary.unitId,
          expectedRevision: view.contextRevision,
        }),
      );
    }
    const updated = this.transition(
      { ...state, updatedAt: new Date().toISOString() },
      state.tier,
      "hot",
      "pinned_hot",
    );
    this.services.persistence.transaction(() => {
      this.repo.put(
        this.segmentKey(threadId, id),
        updated,
        this.repo.get(this.segmentKey(threadId, id))?.revision ?? null,
      );
      this.audit(ctx, threadId, "rolling.segment.pinned", { segmentId: id });
    });
    return updated;
  }
  private warm(
    threadId: string,
    id: string,
    ctx: CommandContext,
    actor: ActorRef,
    reason: string,
  ) {
    const unit = this.visibleRound(threadId, id),
      state = this.state(threadId, id, unit),
      profile = this.economics(threadId);
    if (!state.summary || state.summaryStatus !== "completed")
      throw new DomainError(
        "validation",
        "rolling.summary_required",
        "Generate a successful summary before warming this segment.",
      );
    const thread = this.services.threads().get(threadId as ThreadId);
    if (
      thread.kind !== "found" ||
      !this.matches(profile, thread.value.modelSelection)
    )
      throw new DomainError(
        "validation",
        "rolling.economics_mismatch",
        "Cost settings must match the current Thread model.",
      );
    const gate = this.economicsResult(
      profile,
      unit,
      reason,
      state.summary.length,
    );
    if (!gate.eligible)
      throw new DomainError(
        "validation",
        "rolling.not_profitable",
        `Segment remains hot: ${gate.reason}.`,
      );
    const view = this.view(threadId),
      direct = unit.sourceRefs,
      transitive = [...direct];
    const source: SourceRef = {
      owner: { moduleId: pluginId, entityType: "summary", entityId: threadId },
      itemId: `${id}:${state.summaryVersion}`,
      digest: digestJson(state.summary),
    };
    let revision: Revision;
    this.services.persistence.transaction(() => {
      revision = this.services.context.replaceRange({
        threadId: threadId as ThreadId,
        branchId: view.branchId,
        unitIds: [id],
        expectedDigests: [unit.digest],
        summary: {
          text: state.summary!,
          evidence: {
            directInputs: direct,
            transitiveSources: transitive,
            sourceUpperBound: view.inboxWatermark,
            producerInvocationId: `rolling-summary:${threadId}:${id}:${state.summaryCommandId ?? state.summaryVersion}`,
            formatRef: "pico.rolling.summary.v1",
          },
          source,
        },
      });
      const updated = this.transition(
        {
          ...state,
          evaluator: {
            status: "evaluated",
            recommendation: "positive",
            reason: gate.reason,
            expectedSavings: gate.score,
            cacheCostDataKnown: true,
          },
          updatedAt: new Date().toISOString(),
        },
        "hot",
        "warm",
        reason,
      );
      this.repo.put(
        this.segmentKey(threadId, id),
        updated,
        this.repo.get(this.segmentKey(threadId, id))?.revision ?? null,
      );
      this.audit(ctx, threadId, "rolling.segment.warmed", {
        segmentId: id,
        revision,
      });
    });
    return {
      segment: this.repo.get<SegmentState>(this.segmentKey(threadId, id))
        ?.value,
      contextRevision: revision!,
    };
  }
  private compact(
    threadId: string,
    keep: number,
    ctx: CommandContext,
    actor: ActorRef,
  ) {
    if (!Number.isInteger(keep) || keep < 0 || keep > 500)
      throw new DomainError(
        "validation",
        "rolling.keep_recent",
        "keep_recent_rounds must be a nonnegative integer.",
      );
    const view = this.view(threadId),
      rounds = view.units.filter(
        (u) =>
          u.kind === "model_round" &&
          (u.body as Record<string, unknown>).closed === true,
      ),
      eligible = rounds.slice(0, Math.max(0, rounds.length - keep));
    const results = [];
    for (const unit of eligible) {
      const state = this.state(threadId, unit.unitId, unit);
      if (state.summaryStatus === "completed" && state.tier === "hot")
        results.push(
          this.warm(threadId, unit.unitId, ctx, actor, "agent_compact"),
        );
    }
    return { warmed: results.length, segments: results.map((x) => x.segment) };
  }
  private tool(
    call: FixedToolCall,
    signal: AbortSignal,
    op: "segments" | "recall" | "pin" | "warm" | "compact",
  ): Promise<ToolOutcome> {
    if (signal.aborted)
      return Promise.resolve({
        status: "interrupted",
        reason: "cancelled before Rolling action",
        effectCertainty: "none",
      });
    try {
      const threadId = call.threadId,
        value =
          op === "segments"
            ? { segments: this.list(threadId) }
            : op === "recall"
              ? this.source(
                  threadId,
                  text(call.actualArguments.segment_id, 160),
                )
              : op === "pin"
                ? {
                    segment: this.pin(
                      threadId,
                      text(call.actualArguments.segment_id, 160),
                      this.context(call),
                    ),
                  }
                : op === "warm"
                  ? this.warm(
                      threadId,
                      text(call.actualArguments.segment_id, 160),
                      this.context(call),
                      call.actor,
                      "agent_warm",
                    )
                  : this.compact(
                      threadId,
                      Number(call.actualArguments.keep_recent_rounds),
                      this.context(call),
                      call.actor,
                    );
      return Promise.resolve({
        status: "completed",
        result: { value: json(value) },
        effectCertainty:
          op === "segments" || op === "recall" ? "none" : "observed",
      });
    } catch (error) {
      return Promise.resolve({
        status: "failed",
        error: asContractError(error),
        effectCertainty: "none",
      });
    }
  }
  private source(threadId: string, id: string) {
    const state =
      this.repo.get<SegmentState>(this.segmentKey(threadId, id))?.value ??
      (() => {
        const unit = this.visibleRound(threadId, id);
        return this.state(threadId, id, unit);
      })();
    return {
      segmentId: id,
      sourceHash: state.sourceHash,
      sourceRefs: state.sourceRefs,
      body: state.sourceSnapshot,
    };
  }
  private project(_threadId: string, _view: ContextReadView) {
    return [];
  }
  private context(call: FixedToolCall): CommandContext {
    return {
      operationId: call.executionId,
      actor: call.actor,
      receiverAuthority: this.services.persistence.authority,
      requiredContract: { name: "pico.plugin-host", major: 1 },
    };
  }
  private audit(
    ctx: CommandContext,
    threadId: string,
    eventType: string,
    summary: JsonObject,
  ) {
    this.services.persistence.audit.record({
      owner: { moduleId: pluginId, entityType: "thread", entityId: threadId },
      eventType,
      operationId: ctx.operationId,
      actor: ctx.actor,
      summary,
      notification: { type: "thread.invalidated", threadId },
      usageClass: "control",
    });
  }
  private command<T>(ctx: CommandContext, intent: unknown, run: () => T) {
    const key = `receipt/${ctx.operationId}`;
    try {
      const digest = commandIntentDigest(
        ctx,
        intent,
        this.services.persistence.authority,
      ).value;
      return this.services.persistence.transaction(() => {
        const old = this.repo.get<{
          digest: string;
          reply: import("../contracts/common.js").CommandReply<T>;
        }>(key)?.value;
        if (old) {
          if (old.digest !== digest)
            throw new DomainError(
              "conflict",
              "operation.intent_conflict",
              "Operation ID was used for another Rolling command.",
            );
          return {
            ...old.reply,
            duplicate: true,
          } as import("../contracts/common.js").CommandReply<T>;
        }
        try {
          const value = this.services.persistence.transaction(run),
            reply: import("../contracts/common.js").CommandReply<T> = {
              kind: "committed",
              operation: {
                owner: {
                  moduleId: pluginId,
                  entityType: "operation",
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
          const reply: import("../contracts/common.js").CommandReply<T> = {
            kind: "rejected",
            error: asContractError(error),
          };
          this.repo.put(key, { digest, reply }, null);
          return reply;
        }
      });
    } catch (error) {
      return { kind: "rejected" as const, error: asContractError(error) };
    }
  }
}
