import { createHash, randomUUID } from "node:crypto";
import type {
  JsonObject,
  Counter,
  Revision,
  SourceRef,
  ThreadId,
} from "../contracts/common.js";
import type { Persistence, Versioned } from "../contracts/persistence.js";
import type {
  ContextBranchView,
  ContextMessage,
  ContextReadView,
  ContextRound,
  ContextServicePort,
  ContextUnitPage,
  ContextUnitView,
  SummaryEvidence,
} from "./contracts.js";

interface Meta {
  threadId: ThreadId;
  activeBranchId: string;
  revision: Revision;
  inboxWatermark: Counter<"inbox">;
}
interface Branch {
  branchId: string;
  parentBranchId?: string;
  parentCount: number;
  localCount: number;
  visibleHead?: string;
  visibleCount: number;
  overlayReset?: boolean;
  revision: Revision;
  createdAt: string;
  throughUnitId?: string;
}
interface VisibleNode {
  nodeId: string;
  unitId: string;
  previous?: string;
}
interface UnitRecord {
  unit: ContextUnitView;
  round?: {
    invocationId: string;
    closed: boolean;
    replay?: ContextRound["replay"];
    slotIds: string[];
  };
}
interface SlotRecord {
  call: ContextRound["slots"][number]["call"];
  outcome?: ContextRound["slots"][number]["outcome"];
}
interface ReplaceOverlay {
  at: number;
  count: number;
  summaryUnitId: string;
  restored?: boolean;
}

const digest = (value: unknown): string =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");
const increment = (value: string): string => (BigInt(value) + 1n).toString();
const threadOwner = (threadId: ThreadId) => ({
  moduleId: "context",
  entityType: "thread_context",
  entityId: threadId,
});
const indexKey = (index: number): string => index.toString().padStart(12, "0");

export class ContextService implements ContextServicePort {
  private readonly repo;
  constructor(private readonly persistence: Persistence) {
    this.repo = persistence.owner("context");
  }
  private key(threadId: ThreadId, kind: string, id = ""): string {
    return `${kind}/${threadId}/${id}`;
  }
  private meta(threadId: ThreadId): Versioned<Meta> {
    let row = this.repo.get<Meta>(this.key(threadId, "meta"));
    if (!row) {
      const branchId = randomUUID();
      this.persistence.transaction(() => {
        const current = this.repo.get<Meta>(this.key(threadId, "meta"));
        if (current) return;
        const now = new Date().toISOString();
        this.repo.put(
          this.key(threadId, "branch", branchId),
          {
            branchId,
            parentCount: 0,
            localCount: 0,
            visibleCount: 0,
            revision: "0",
            createdAt: now,
          } satisfies Branch,
          null,
        );
        this.repo.put(
          this.key(threadId, "meta"),
          {
            threadId,
            activeBranchId: branchId,
            revision: "0",
            inboxWatermark: "0",
          } satisfies Meta,
          null,
        );
      });
      row = this.repo.get<Meta>(this.key(threadId, "meta"));
    }
    if (!row) throw new Error("context.meta_unavailable");
    return row;
  }
  private branch(threadId: ThreadId, branchId: string): Versioned<Branch> {
    const row = this.repo.get<Branch>(this.key(threadId, "branch", branchId));
    if (!row) throw new Error(`context.branch_not_found:${branchId}`);
    return row;
  }
  private updateMeta(
    threadId: ThreadId,
    change: (meta: Meta, branch: Branch) => void,
  ): Revision {
    return this.persistence.transaction(() => {
      const oldMeta = this.meta(threadId);
      const oldBranch = this.branch(threadId, oldMeta.value.activeBranchId);
      const nextMeta = structuredClone(oldMeta.value);
      const nextBranch = structuredClone(oldBranch.value);
      change(nextMeta, nextBranch);
      nextMeta.revision = increment(oldMeta.value.revision) as Revision;
      nextBranch.revision = nextMeta.revision;
      this.repo.put(
        this.key(threadId, "branch", nextBranch.branchId),
        nextBranch,
        oldBranch.revision,
      );
      this.repo.put(this.key(threadId, "meta"), nextMeta, oldMeta.revision);
      return nextMeta.revision;
    });
  }
  private path(
    threadId: ThreadId,
    branchId: string,
  ): Array<{ branchId: string; limit: number }> {
    const branch = this.branch(threadId, branchId).value;
    const inherited = branch.parentBranchId
      ? this.path(threadId, branch.parentBranchId)
      : [];
    let remaining = branch.parentCount;
    const visibleParent: Array<{ branchId: string; limit: number }> = [];
    for (const part of inherited) {
      if (remaining <= 0) break;
      const limit = Math.min(part.limit, remaining);
      visibleParent.push({ branchId: part.branchId, limit });
      remaining -= limit;
    }
    return [...visibleParent, { branchId, limit: branch.localCount }];
  }
  private pathEntries(threadId: ThreadId, branchId: string): ContextUnitView[] {
    const branch = this.branch(threadId, branchId).value;
    const reverse: ContextUnitView[] = [];
    let nodeId = branch.visibleHead;
    while (nodeId) {
      const node = this.repo.get<VisibleNode>(
        this.key(threadId, "visible-node", nodeId),
      )?.value;
      if (!node) throw new Error("context.visible_node_missing");
      const record = this.repo.get<UnitRecord>(
        this.key(threadId, "unit", node.unitId),
      )?.value;
      if (!record) throw new Error("context.unit_missing");
      reverse.push(this.materialize(threadId, record));
      nodeId = node.previous;
    }
    if (reverse.length !== branch.visibleCount)
      throw new Error("context.visible_count_mismatch");
    return reverse.reverse();
  }
  private visibleNodeAt(
    threadId: ThreadId,
    branchId: string,
    count: number,
  ): string | undefined {
    if (count <= 0) return undefined;
    const branch = this.branch(threadId, branchId).value;
    if (count > branch.visibleCount)
      throw new Error("context.invalid_boundary");
    let nodeId = branch.visibleHead;
    for (let index = branch.visibleCount; index > count; index--) {
      const node = nodeId
        ? this.repo.get<VisibleNode>(this.key(threadId, "visible-node", nodeId))
            ?.value
        : undefined;
      if (!node) throw new Error("context.visible_node_missing");
      nodeId = node.previous;
    }
    return nodeId;
  }
  private replaceVisible(
    threadId: ThreadId,
    branch: Branch,
    units: ContextUnitView[],
  ): void {
    let previous: string | undefined;
    for (const unit of units) {
      const nodeId = randomUUID();
      const node: VisibleNode = {
        nodeId,
        unitId: unit.unitId,
        ...(previous ? { previous } : {}),
      };
      this.repo.put(this.key(threadId, "visible-node", nodeId), node, null);
      previous = nodeId;
    }
    if (previous) branch.visibleHead = previous;
    else delete branch.visibleHead;
    branch.visibleCount = units.length;
  }
  private materialize(threadId: ThreadId, record: UnitRecord): ContextUnitView {
    if (!record.round) return structuredClone(record.unit);
    const slots = record.round.slotIds
      .map(
        (id) =>
          this.repo.get<SlotRecord>(
            this.key(threadId, `slot/${record.unit.unitId}`, id),
          )?.value,
      )
      .filter((x): x is SlotRecord => Boolean(x));
    const original = record.unit.body as Record<string, any>;
    const body = JSON.parse(
      JSON.stringify({
        ...original,
        closed: record.round.closed,
        ...(record.round.replay ? { replay: record.round.replay } : {}),
        slots: slots.map((slot) => ({
          executionId: slot.call.executionId,
          callId: slot.call.callId,
          name: slot.call.tool.name,
          arguments: slot.call.actualArguments,
          ...(slot.outcome ? { outcome: slot.outcome } : {}),
        })),
      }),
    ) as JsonObject;
    return { ...structuredClone(record.unit), body, digest: digest(body) };
  }
  private refreshRoundSource(
    threadId: ThreadId,
    roundId: string,
    recordRow: Versioned<UnitRecord>,
    closed?: boolean,
  ): void {
    const record = structuredClone(recordRow.value);
    if (!record.round) throw new Error("context.round_not_found");
    if (closed !== undefined) record.round.closed = closed;
    const materialized = this.materialize(threadId, record);
    record.unit.digest = materialized.digest;
    const ownSource: SourceRef = {
      owner: {
        moduleId: "context",
        entityType: "model_round",
        entityId: roundId,
      },
      itemId: roundId,
      digest: { algorithm: "sha256", value: materialized.digest },
    };
    record.unit.sourceRefs = [
      ownSource,
      ...record.unit.sourceRefs.filter(
        (source) =>
          !(
            source.owner.moduleId === "context" &&
            source.owner.entityType === "model_round" &&
            source.owner.entityId === roundId &&
            source.itemId === roundId
          ),
      ),
    ];
    this.repo.put(
      this.key(threadId, "unit", roundId),
      record,
      recordRow.revision,
    );
  }
  private applyOverlays(
    threadId: ThreadId,
    branchId: string,
    source: ContextUnitView[],
  ): ContextUnitView[] {
    const chain: string[] = [];
    let current: string | undefined = branchId;
    while (current) {
      chain.unshift(current);
      const branch: Branch = this.branch(threadId, current).value;
      current = branch.overlayReset ? undefined : branch.parentBranchId;
    }
    const entries = new Map<number, ReplaceOverlay>();
    for (const id of chain)
      for (const row of this.repo.list<ReplaceOverlay>(
        this.key(threadId, `overlay/${id}`),
      ))
        entries.set(Number(row.key.split("/").at(-1)), row.value);
    if (!entries.size) return source;
    const out: ContextUnitView[] = [];
    for (let i = 0; i < source.length;) {
      const overlay = entries.get(i);
      if (overlay) {
        if (overlay.restored) {
          out.push(source[i++]!);
          continue;
        }
        const record = this.repo.get<UnitRecord>(
          this.key(threadId, "unit", overlay.summaryUnitId),
        )?.value;
        if (record) out.push(structuredClone(record.unit));
        i += Math.max(1, overlay.count);
      } else out.push(source[i++]!);
    }
    return out;
  }
  private overlays(
    threadId: ThreadId,
    branchId: string,
  ): Map<number, ReplaceOverlay> {
    const chain: string[] = [];
    let current: string | undefined = branchId;
    while (current) {
      chain.unshift(current);
      const branch: Branch = this.branch(threadId, current).value;
      current = branch.overlayReset ? undefined : branch.parentBranchId;
    }
    const entries = new Map<number, ReplaceOverlay>();
    for (const id of chain)
      for (const row of this.repo.list<ReplaceOverlay>(
        this.key(threadId, `overlay/${id}`),
      ))
        entries.set(Number(row.key.split("/").at(-1)), row.value);
    return entries;
  }
  private rawCount(threadId: ThreadId, branchId: string): number {
    return this.path(threadId, branchId).reduce(
      (total, part) => total + part.limit,
      0,
    );
  }
  private logicalCount(threadId: ThreadId, branchId: string): number {
    const raw = this.rawCount(threadId, branchId);
    const overlays = [...this.overlays(threadId, branchId).values()].sort(
      (a, b) => a.at - b.at,
    );
    let rawIndex = 0,
      logical = 0;
    for (const overlay of overlays) {
      if (overlay.at < rawIndex || overlay.at >= raw) continue;
      logical += overlay.at - rawIndex;
      rawIndex = overlay.at;
      if (overlay.restored) continue;
      logical++;
      rawIndex += Math.max(1, overlay.count);
    }
    return logical + Math.max(0, raw - rawIndex);
  }
  private appendUnit(
    threadId: ThreadId,
    branch: Branch,
    unit: ContextUnitView,
    record?: UnitRecord,
  ): void {
    const index = branch.localCount;
    this.repo.put(
      this.key(threadId, "unit", unit.unitId),
      record ?? { unit },
      null,
    );
    this.repo.put(
      this.key(threadId, `ref/${branch.branchId}`, indexKey(index)),
      unit.unitId,
      null,
    );
    const nodeId = randomUUID();
    this.repo.put(
      this.key(threadId, "visible-node", nodeId),
      {
        nodeId,
        unitId: unit.unitId,
        ...(branch.visibleHead ? { previous: branch.visibleHead } : {}),
      } satisfies VisibleNode,
      null,
    );
    branch.visibleHead = nodeId;
    branch.visibleCount++;
    branch.localCount++;
  }
  readView({
    threadId,
    branchId,
  }: {
    threadId: ThreadId;
    branchId?: string;
    inputWatermark?: Counter<"inbox">;
  }): ContextReadView {
    const meta = this.meta(threadId).value;
    const selected = branchId ?? meta.activeBranchId;
    const units = this.pathEntries(threadId, selected);
    return {
      viewId: randomUUID(),
      threadId,
      branchId: selected,
      contextRevision: this.branch(threadId, selected).value.revision,
      inboxWatermark: meta.inboxWatermark,
      units,
      sources: units.flatMap((unit) => unit.sourceRefs),
    };
  }
  appendMessage({
    threadId,
    message,
  }: {
    threadId: ThreadId;
    message: ContextMessage;
  }): Revision {
    return this.persistence.transaction(() => {
      const idKey = this.key(threadId, "message-id", message.messageId);
      const existing = this.repo.get<ContextMessage>(idKey)?.value;
      if (existing) {
        if (digest(existing) !== digest(message))
          throw new Error("context.message_conflict");
        return this.meta(threadId).value.revision;
      }
      const metaRow = this.meta(threadId),
        branchRow = this.branch(threadId, metaRow.value.activeBranchId);
      const nextMeta = structuredClone(metaRow.value),
        nextBranch = structuredClone(branchRow.value);
      const body = {
        messageId: message.messageId,
        acceptedSeq: message.acceptedSeq,
        text: message.text,
      };
      this.appendUnit(threadId, nextBranch, {
        unitId: message.messageId,
        kind: "message",
        body,
        digest: digest(body),
        sourceRefs: [
          message.source,
          ...(message.provenanceSource ? [message.provenanceSource] : []),
        ],
      });
      nextMeta.inboxWatermark = increment(
        nextMeta.inboxWatermark,
      ) as Counter<"inbox">;
      nextMeta.revision = increment(nextMeta.revision) as Revision;
      nextBranch.revision = nextMeta.revision;
      this.repo.put(idKey, message, null);
      this.repo.put(
        this.key(threadId, "branch", nextBranch.branchId),
        nextBranch,
        branchRow.revision,
      );
      this.repo.put(this.key(threadId, "meta"), nextMeta, metaRow.revision);
      return nextMeta.revision;
    });
  }
  openRound({
    threadId,
    round,
  }: {
    threadId: ThreadId;
    round: ContextRound;
  }): Revision {
    return this.persistence.transaction(() => {
      const metaRow = this.meta(threadId),
        branchRow = this.branch(threadId, metaRow.value.activeBranchId);
      if (this.repo.get(this.key(threadId, "unit", round.roundId)))
        throw new Error("context.round_exists");
      if (round.closed && round.slots.length)
        throw new Error("context.invalid_closed_round");
      const nextMeta = structuredClone(metaRow.value),
        nextBranch = structuredClone(branchRow.value);
      const body = {
        roundId: round.roundId,
        invocationId: round.invocationId,
        assistant: round.assistant,
        closed: round.closed,
        ...(round.replay ? { replay: round.replay } : {}),
        slots: round.slots.map((slot) => ({
          executionId: slot.call.executionId,
          callId: slot.call.callId,
          name: slot.call.tool.name,
          arguments: slot.call.actualArguments,
        })),
      };
      const unit: ContextUnitView = {
        unitId: round.roundId,
        kind: "model_round",
        body: JSON.parse(JSON.stringify(body)),
        digest: digest(body),
        sourceRefs: [
          {
            owner: {
              moduleId: "context",
              entityType: "model_round",
              entityId: round.roundId,
            },
            itemId: round.roundId,
            digest: { algorithm: "sha256", value: digest(body) },
          },
          ...(round.sources ?? []),
        ],
      };
      const record: UnitRecord = {
        unit,
        round: {
          invocationId: round.invocationId,
          closed: round.closed,
          ...(round.replay ? { replay: structuredClone(round.replay) } : {}),
          slotIds: round.slots.map((slot) => slot.call.executionId),
        },
      };
      this.appendUnit(threadId, nextBranch, unit, record);
      for (const slot of round.slots)
        this.repo.put(
          this.key(threadId, `slot/${round.roundId}`, slot.call.executionId),
          { call: structuredClone(slot.call) } satisfies SlotRecord,
          null,
        );
      const savedRound = this.repo.get<UnitRecord>(
        this.key(threadId, "unit", round.roundId),
      );
      if (savedRound)
        this.refreshRoundSource(threadId, round.roundId, savedRound);
      nextMeta.revision = increment(nextMeta.revision) as Revision;
      nextBranch.revision = nextMeta.revision;
      this.repo.put(
        this.key(threadId, "branch", nextBranch.branchId),
        nextBranch,
        branchRow.revision,
      );
      this.repo.put(this.key(threadId, "meta"), nextMeta, metaRow.revision);
      return nextMeta.revision;
    });
  }
  setResult({
    threadId,
    roundId,
    executionId,
    outcome,
  }: {
    threadId: ThreadId;
    roundId: string;
    executionId: string;
    outcome: import("../contracts/tool.js").ToolOutcome;
  }): Revision {
    return this.persistence.transaction(() => {
      const recordRow = this.repo.get<UnitRecord>(
        this.key(threadId, "unit", roundId),
      );
      if (!recordRow?.value.round || recordRow.value.round.closed)
        throw new Error("context.round_not_open");
      const slotKey = this.key(threadId, `slot/${roundId}`, executionId),
        slotRow = this.repo.get<SlotRecord>(slotKey);
      if (!slotRow) throw new Error("context.slot_not_found");
      if (slotRow.value.outcome) {
        if (digest(slotRow.value.outcome) !== digest(outcome))
          throw new Error("context.result_conflict");
        return this.meta(threadId).value.revision;
      }
      const metaRow = this.meta(threadId),
        branchRow = this.branch(threadId, metaRow.value.activeBranchId),
        nextMeta = structuredClone(metaRow.value),
        nextBranch = structuredClone(branchRow.value);
      this.repo.put(
        slotKey,
        { ...slotRow.value, outcome: structuredClone(outcome) },
        slotRow.revision,
      );
      this.refreshRoundSource(threadId, roundId, recordRow);
      nextMeta.revision = increment(nextMeta.revision) as Revision;
      nextBranch.revision = nextMeta.revision;
      this.repo.put(
        this.key(threadId, "branch", nextBranch.branchId),
        nextBranch,
        branchRow.revision,
      );
      this.repo.put(this.key(threadId, "meta"), nextMeta, metaRow.revision);
      return nextMeta.revision;
    });
  }
  closeRound({
    threadId,
    roundId,
  }: {
    threadId: ThreadId;
    roundId: string;
  }): Revision {
    return this.persistence.transaction(() => {
      const recordRow = this.repo.get<UnitRecord>(
        this.key(threadId, "unit", roundId),
      );
      if (!recordRow?.value.round) throw new Error("context.round_not_found");
      const slots = recordRow.value.round.slotIds.map(
        (id) =>
          this.repo.get<SlotRecord>(this.key(threadId, `slot/${roundId}`, id))
            ?.value,
      );
      if (slots.some((slot) => !slot?.outcome))
        throw new Error("context.round_incomplete");
      if (recordRow.value.round.closed)
        return this.meta(threadId).value.revision;
      const metaRow = this.meta(threadId),
        branchRow = this.branch(threadId, metaRow.value.activeBranchId),
        nextMeta = structuredClone(metaRow.value),
        nextBranch = structuredClone(branchRow.value);
      this.refreshRoundSource(threadId, roundId, recordRow, true);
      nextMeta.revision = increment(nextMeta.revision) as Revision;
      nextBranch.revision = nextMeta.revision;
      this.repo.put(
        this.key(threadId, "branch", nextBranch.branchId),
        nextBranch,
        branchRow.revision,
      );
      this.repo.put(this.key(threadId, "meta"), nextMeta, metaRow.revision);
      return nextMeta.revision;
    });
  }
  replaceRange({
    threadId,
    branchId,
    unitIds,
    expectedDigests,
    summary,
  }: {
    threadId: ThreadId;
    branchId: string;
    unitIds: string[];
    expectedDigests: string[];
    summary: { text: string; evidence: SummaryEvidence; source: SourceRef };
  }): Revision {
    return this.persistence.transaction(() => {
      const metaRow = this.meta(threadId);
      if (branchId !== metaRow.value.activeBranchId)
        throw new Error("context.branch_changed");
      if (!unitIds.length || unitIds.length !== expectedDigests.length)
        throw new Error("context.invalid_range");
      const activeUnits = this.pathEntries(threadId, branchId),
        start = activeUnits.findIndex((unit) => unit.unitId === unitIds[0]);
      const matched = activeUnits.slice(start, start + unitIds.length);
      if (
        start < 0 ||
        matched.some(
          (unit, i) =>
            unit.unitId !== unitIds[i] ||
            unit.digest !== expectedDigests[i] ||
            (unit.kind === "model_round" &&
              !this.repo.get<UnitRecord>(
                this.key(threadId, "unit", unit.unitId),
              )?.value.round?.closed),
        )
      )
        throw new Error("context.range_conflict");
      const meta = metaRow.value;
      const directSources = matched.flatMap((unit) => unit.sourceRefs);
      const expectedDirect = directSources.map(digest).sort();
      const suppliedDirect = summary.evidence.directInputs.map(digest).sort();
      if (
        summary.evidence.formatRef.length === 0 ||
        summary.evidence.producerInvocationId.length === 0 ||
        BigInt(summary.evidence.sourceUpperBound) >
          BigInt(meta.inboxWatermark) ||
        expectedDirect.length !== suppliedDirect.length ||
        expectedDirect.some((value, i) => value !== suppliedDirect[i])
      )
        throw new Error("context.summary_evidence_invalid");
      const transitive = new Set(
        summary.evidence.transitiveSources.map(digest),
      );
      if (suppliedDirect.some((value) => !transitive.has(value)))
        throw new Error("context.summary_source_closure_invalid");
      const body = JSON.parse(
        JSON.stringify({ text: summary.text, evidence: summary.evidence }),
      );
      const unit: ContextUnitView = {
        unitId: randomUUID(),
        kind: "summary",
        body,
        digest: digest(body),
        sourceRefs: [summary.source],
      };
      const represented = new Set<string>();
      for (const prior of matched) {
        represented.add(prior.unitId);
        for (const row of this.repo.list<{ unitId: string }>(
          this.key(threadId, `represented/${prior.unitId}`),
        ))
          represented.add(row.value.unitId);
      }
      for (const representedUnitId of represented)
        this.repo.put(
          this.key(threadId, `represented/${unit.unitId}`, representedUnitId),
          { unitId: representedUnitId },
          null,
        );
      this.repo.put(
        this.key(threadId, "unit", unit.unitId),
        { unit } satisfies UnitRecord,
        null,
      );
      const startIndex = this.absoluteIndex(threadId, branchId, start);
      const endIndex = this.absoluteIndex(
        threadId,
        branchId,
        start + unitIds.length,
      );
      const overlayKey = this.key(
        threadId,
        `overlay/${branchId}`,
        indexKey(startIndex),
      );
      const existingOverlay = this.repo.get<ReplaceOverlay>(overlayKey);
      this.repo.put(
        overlayKey,
        {
          at: startIndex,
          count: Math.max(1, endIndex - startIndex),
          summaryUnitId: unit.unitId,
        } satisfies ReplaceOverlay,
        existingOverlay?.revision ?? null,
      );
      const nextMeta = structuredClone(metaRow.value),
        branchRow = this.branch(threadId, branchId),
        nextBranch = structuredClone(branchRow.value);
      const nextVisible = [...activeUnits];
      nextVisible.splice(start, unitIds.length, unit);
      this.replaceVisible(threadId, nextBranch, nextVisible);
      nextMeta.revision = increment(nextMeta.revision) as Revision;
      nextBranch.revision = nextMeta.revision;
      this.repo.put(
        this.key(threadId, "branch", branchId),
        nextBranch,
        branchRow.revision,
      );
      this.repo.put(this.key(threadId, "meta"), nextMeta, metaRow.revision);
      return nextMeta.revision;
    });
  }
  restoreRange({
    threadId,
    branchId,
    summaryUnitId,
    expectedRevision,
  }: {
    threadId: ThreadId;
    branchId: string;
    summaryUnitId: string;
    expectedRevision: Revision;
  }): Revision {
    return this.persistence.transaction(() => {
      const metaRow = this.meta(threadId);
      if (metaRow.value.revision !== expectedRevision)
        throw new Error("context.revision_conflict");
      if (metaRow.value.activeBranchId !== branchId)
        throw new Error("context.branch_changed");
      const effective = [...this.overlays(threadId, branchId).values()].filter(
        (overlay) =>
          !overlay.restored && overlay.summaryUnitId === summaryUnitId,
      );
      if (effective.length !== 1)
        throw new Error(
          effective.length
            ? "context.summary_ambiguous"
            : "context.summary_not_active",
        );
      const target = effective[0]!;
      const visible = this.pathEntries(threadId, branchId);
      if (
        !visible.some(
          (unit) => unit.unitId === summaryUnitId && unit.kind === "summary",
        )
      )
        throw new Error("context.summary_not_active");
      const overlapping = [...this.overlays(threadId, branchId).values()].some(
        (overlay) =>
          !overlay.restored &&
          overlay.summaryUnitId !== summaryUnitId &&
          overlay.at >= target.at &&
          overlay.at < target.at + Math.max(1, target.count),
      );
      if (overlapping) throw new Error("context.summary_ambiguous");

      const overlayKey = this.key(
        threadId,
        `overlay/${branchId}`,
        indexKey(target.at),
      );
      const oldOverlay = this.repo.get<ReplaceOverlay>(overlayKey);
      this.repo.put(
        overlayKey,
        {
          at: target.at,
          count: 0,
          summaryUnitId,
          restored: true,
        } satisfies ReplaceOverlay,
        oldOverlay?.revision ?? null,
      );
      const branchRow = this.branch(threadId, branchId);
      const rawUnits = this.rawEntries(threadId, branchId);
      const logicalUnits = this.applyOverlays(threadId, branchId, rawUnits);
      this.replaceVisible(threadId, branchRow.value, logicalUnits);
      const nextMeta = {
        ...metaRow.value,
        revision: increment(metaRow.value.revision) as Revision,
      };
      const nextBranch = { ...branchRow.value, revision: nextMeta.revision };
      this.repo.put(
        this.key(threadId, "branch", branchId),
        nextBranch,
        branchRow.revision,
      );
      this.repo.put(this.key(threadId, "meta"), nextMeta, metaRow.revision);
      return nextMeta.revision;
    });
  }
  private absoluteIndex(
    threadId: ThreadId,
    branchId: string,
    visibleIndex: number,
  ): number {
    return this.rawIndexForLogical(threadId, branchId, visibleIndex);
  }
  private rawIndexForLogical(
    threadId: ThreadId,
    branchId: string,
    logicalIndex: number,
  ): number {
    const rawCount = this.rawCount(threadId, branchId);
    const overlays = [...this.overlays(threadId, branchId).values()].sort(
      (a, b) => a.at - b.at,
    );
    let raw = 0,
      logical = 0;
    for (const overlay of overlays) {
      if (overlay.at < raw || overlay.at >= rawCount) continue;
      const visibleGap = overlay.at - raw;
      if (logicalIndex < logical + visibleGap)
        return raw + logicalIndex - logical;
      logical += visibleGap;
      raw = overlay.at;
      if (overlay.restored) continue;
      if (logicalIndex === logical) return raw;
      logical++;
      raw += Math.max(1, overlay.count);
    }
    return Math.min(rawCount, raw + Math.max(0, logicalIndex - logical));
  }
  forkBranch({
    threadId,
    branchId,
    throughUnitId,
    expectedRevision,
  }: {
    threadId: ThreadId;
    branchId: string;
    throughUnitId?: string;
    expectedRevision: Revision;
  }): Revision {
    return this.persistence.transaction(() => {
      const metaRow = this.meta(threadId);
      if (metaRow.value.revision !== expectedRevision)
        throw new Error("context.revision_conflict");
      if (this.repo.get(this.key(threadId, "branch", branchId)))
        throw new Error("context.branch_exists");
      const visible = this.pathEntries(threadId, metaRow.value.activeBranchId);
      let count = visible.length;
      let selectedPrefix = visible;
      let parentCount: number;
      let resetOverlays = false;
      if (throughUnitId) {
        const i = visible.findIndex((unit) => unit.unitId === throughUnitId);
        if (i >= 0) {
          count = i + 1;
          selectedPrefix = visible.slice(0, count);
          parentCount = this.absoluteIndex(
            threadId,
            metaRow.value.activeBranchId,
            count,
          );
        } else {
          const raw = this.rawEntries(threadId, metaRow.value.activeBranchId);
          const rawIndex = raw.findIndex(
            (unit) => unit.unitId === throughUnitId,
          );
          if (rawIndex < 0) throw new Error("context.checkpoint_missing");
          count = rawIndex + 1;
          selectedPrefix = raw.slice(0, count);
          parentCount = count;
          resetOverlays = true;
        }
      } else {
        count = visible.length;
        selectedPrefix = visible;
        parentCount = this.rawCount(threadId, metaRow.value.activeBranchId);
      }
      selectedPrefix = selectedPrefix.slice(0, count);
      if (
        selectedPrefix.some(
          (unit) =>
            unit.kind === "model_round" &&
            !this.repo.get<UnitRecord>(this.key(threadId, "unit", unit.unitId))
              ?.value.round?.closed,
        )
      )
        throw new Error("context.checkpoint_open_round");
      const oldBranch = this.branch(threadId, metaRow.value.activeBranchId),
        nextMeta = structuredClone(metaRow.value),
        revision = increment(nextMeta.revision) as Revision;
      const visibleHead = resetOverlays
        ? undefined
        : this.visibleNodeAt(threadId, oldBranch.value.branchId, count);
      const branch: Branch = {
        branchId,
        parentBranchId: oldBranch.value.branchId,
        parentCount,
        localCount: 0,
        ...(resetOverlays ? { overlayReset: true } : {}),
        visibleCount: count,
        ...(visibleHead ? { visibleHead } : {}),
        revision,
        createdAt: new Date().toISOString(),
        ...(count ? { throughUnitId: selectedPrefix[count - 1]!.unitId } : {}),
      };
      nextMeta.activeBranchId = branchId;
      nextMeta.revision = revision;
      if (resetOverlays) this.replaceVisible(threadId, branch, selectedPrefix);
      this.repo.put(this.key(threadId, "branch", branchId), branch, null);
      this.repo.put(this.key(threadId, "meta"), nextMeta, metaRow.revision);
      return revision;
    });
  }
  restoreCheckpoint({
    threadId,
    branchId,
    expectedRevision,
    confirmedInboxWatermark,
  }: {
    threadId: ThreadId;
    branchId: string;
    expectedRevision: Revision;
    confirmedInboxWatermark: Counter<"inbox">;
  }): Revision {
    return this.persistence.transaction(() => {
      const metaRow = this.meta(threadId);
      if (metaRow.value.revision !== expectedRevision)
        throw new Error("context.revision_conflict");
      if (metaRow.value.inboxWatermark !== confirmedInboxWatermark)
        throw new Error("context.inbox_watermark_conflict");
      this.branch(threadId, branchId);
      if (
        this.pathEntries(threadId, branchId).some(
          (unit) =>
            unit.kind === "model_round" &&
            !this.repo.get<UnitRecord>(this.key(threadId, "unit", unit.unitId))
              ?.value.round?.closed,
        )
      )
        throw new Error("context.checkpoint_open_round");
      const next = {
        ...metaRow.value,
        activeBranchId: branchId,
        revision: increment(metaRow.value.revision) as Revision,
      };
      const branchRow = this.branch(threadId, branchId),
        branch = { ...branchRow.value, revision: next.revision };
      this.repo.put(
        this.key(threadId, "branch", branchId),
        branch,
        branchRow.revision,
      );
      this.repo.put(this.key(threadId, "meta"), next, metaRow.revision);
      return next.revision;
    });
  }
  branchViews(threadId: ThreadId): ContextBranchView[] {
    const meta = this.meta(threadId).value;
    return this.repo.list<Branch>(this.key(threadId, "branch")).map((row) => ({
      branchId: row.value.branchId,
      ...(row.value.parentBranchId
        ? { parentBranchId: row.value.parentBranchId }
        : {}),
      active: row.value.branchId === meta.activeBranchId,
      revision: row.value.revision,
      unitCount: this.logicalCount(threadId, row.value.branchId),
      createdAt: row.value.createdAt,
      ...(row.value.throughUnitId
        ? { throughUnitId: row.value.throughUnitId }
        : {}),
    }));
  }
  unitPage({
    threadId,
    branchId,
    beforeIndex,
    limit = 100,
  }: {
    threadId: ThreadId;
    branchId: string;
    beforeIndex?: number;
    limit?: number;
  }): ContextUnitPage {
    const target =
      beforeIndex === undefined
        ? this.logicalCount(threadId, branchId)
        : Math.max(
            0,
            Math.min(this.logicalCount(threadId, branchId), beforeIndex),
          );
    const wanted = Math.max(1, Math.min(500, limit));
    const rawCount = this.rawCount(threadId, branchId),
      overlays = this.overlays(threadId, branchId);
    let rawIndex = this.rawIndexForLogical(
      threadId,
      branchId,
      Math.max(0, target - wanted),
    );
    const rawEnd = this.rawIndexForLogical(threadId, branchId, target);
    let logicalIndex = Math.max(0, target - wanted);
    const output: ContextUnitView[] = [];
    while (rawIndex < rawCount && rawIndex < rawEnd && logicalIndex < target) {
      const overlay = overlays.get(rawIndex);
      if (overlay && !overlay.restored) {
        const summary = this.repo.get<UnitRecord>(
          this.key(threadId, "unit", overlay.summaryUnitId),
        )?.value;
        if (summary) output.push(structuredClone(summary.unit));
        rawIndex += Math.max(1, overlay.count);
        logicalIndex++;
        continue;
      }
      const unitId = this.unitIdAtRaw(threadId, branchId, rawIndex);
      const unit = unitId
        ? this.repo.get<UnitRecord>(this.key(threadId, "unit", unitId))?.value
        : undefined;
      if (unit) output.push(this.materialize(threadId, unit));
      rawIndex++;
      logicalIndex++;
    }
    const start = Math.max(0, target - output.length);
    return { branchId, units: output, ...(start ? { nextBefore: start } : {}) };
  }
  private unitIdAtRaw(
    threadId: ThreadId,
    branchId: string,
    rawIndex: number,
  ): string | undefined {
    let remaining = rawIndex;
    for (const part of this.path(threadId, branchId)) {
      if (remaining < part.limit)
        return this.repo.get<string>(
          this.key(threadId, `ref/${part.branchId}`, indexKey(remaining)),
        )?.value;
      remaining -= part.limit;
    }
    return undefined;
  }
  private rawEntries(threadId: ThreadId, branchId: string): ContextUnitView[] {
    const units: ContextUnitView[] = [];
    for (const part of this.path(threadId, branchId)) {
      for (let index = 0; index < part.limit; index++) {
        const unitId = this.repo.get<string>(
          this.key(threadId, `ref/${part.branchId}`, indexKey(index)),
        )?.value;
        const record = unitId
          ? this.repo.get<UnitRecord>(this.key(threadId, "unit", unitId))?.value
          : undefined;
        if (record) units.push(this.materialize(threadId, record));
      }
    }
    return units;
  }
  unitMembership({
    threadId,
    branchId,
    unitIds,
  }: {
    threadId: ThreadId;
    branchId: string;
    unitIds: string[];
  }): Record<string, boolean> {
    const activeUnits = this.pathEntries(threadId, branchId);
    const active = new Set(activeUnits.map((unit) => unit.unitId));
    for (const unit of activeUnits) {
      if (unit.kind !== "summary") continue;
      const body = unit.body as { evidence?: SummaryEvidence };
      for (const source of body.evidence?.directInputs ?? []) {
        if (source.owner.moduleId !== "context") continue;
        active.add(source.itemId);
      }
      for (const row of this.repo.list<{ unitId: string }>(
        this.key(threadId, `represented/${unit.unitId}`),
      ))
        active.add(row.value.unitId);
    }
    return Object.fromEntries(unitIds.map((id) => [id, active.has(id)]));
  }
  resolveUnitBoundary({
    threadId,
    branchId,
    unitId,
  }: {
    threadId: ThreadId;
    branchId: string;
    unitId: string;
  }): { visible: boolean; rawIndex?: number; representedBy?: string } {
    const visible = this.pathEntries(threadId, branchId);
    const directIndex = visible.findIndex((unit) => unit.unitId === unitId);
    if (directIndex >= 0)
      return {
        visible: true,
        rawIndex: this.absoluteIndex(threadId, branchId, directIndex),
      };
    for (const unit of visible) {
      if (unit.kind !== "summary") continue;
      const represented =
        this.repo.get<{ unitId: string }>(
          this.key(threadId, `represented/${unit.unitId}`, unitId),
        ) !== undefined ||
        (
          unit.body as { evidence?: SummaryEvidence }
        ).evidence?.directInputs.some(
          (source) =>
            source.owner.moduleId === "context" && source.itemId === unitId,
        ) === true;
      if (represented) {
        const summaryIndex = visible.findIndex(
          (entry) => entry.unitId === unit.unitId,
        );
        const rawIndex = this.rawEntries(threadId, branchId).findIndex(
          (entry) => entry.unitId === unitId,
        );
        return {
          visible: false,
          rawIndex: rawIndex >= 0 ? rawIndex : summaryIndex,
          representedBy: unit.unitId,
        };
      }
    }
    return { visible: false };
  }
}
export function createContextService(persistence: Persistence): ContextService {
  return new ContextService(persistence);
}
