import type { ProjectionInput, ProjectionTransitionEvidence } from '../contracts/plugin-pipeline.js';
import type { ProjectionProvenance } from '../contracts/runtime.js';
import type { CanonicalRecord } from '../core/types.js';

/** Stable identity for persisted-versus-current provenance attribution. */
export function projectionProvenanceIdentity(item: ProjectionProvenance): string {
  const identity: Record<string, unknown> = {
    id: item.id,
    sourcePluginId: item.sourcePluginId,
    label: item.label,
    kind: item.kind,
    disposition: item.disposition,
    canonicalStartSeq: item.canonicalStartSeq,
    canonicalEndSeq: item.canonicalEndSeq,
    summaryVersion: item.summaryVersion,
    summaryResponseVisibleTokens: item.summaryResponseVisibleTokens,
    summaryCallId: item.summaryCallId,
    summarySourceHash: item.summarySourceHash,
    summaryPurpose: item.summaryPurpose,
  };
  return JSON.stringify(
    Object.fromEntries(
      Object.entries(identity)
        .filter(([, value]) => value !== undefined)
        .sort(([left], [right]) => left.localeCompare(right)),
    ),
  );
}

/** Declare only records returned by this request's Canonical append operation. */
export function declareProjectionTransitionEvidence(
  input: ProjectionInput,
  records: readonly CanonicalRecord[],
  transitionType: string,
): void {
  if (!input.modelStep || !transitionType.trim()) return;
  const target = input.transitionEvidence ?? (input.transitionEvidence = []);
  for (const record of records) {
    if (record.kind !== 'plugin') continue;
    const payload =
      record.payload && typeof record.payload === 'object' && !Array.isArray(record.payload)
        ? (record.payload as Record<string, unknown>)
        : null;
    const sourcePluginId = typeof payload?.pluginId === 'string' ? payload.pluginId : '';
    if (!sourcePluginId || payload?.type !== transitionType) continue;
    target.push({ recordId: record.id, seq: record.seq, sourcePluginId, transitionType });
  }
}

/**
 * A stale projection is considered current only if every intervening record was
 * explicitly declared by the middleware that appended it and is a matching plugin fact.
 */
export function matchesProjectionTransitionEvidence(
  through: number,
  latestRecords: readonly CanonicalRecord[],
  evidence: readonly ProjectionTransitionEvidence[] | undefined,
): boolean {
  const later = latestRecords.filter((record) => record.seq > through);
  if (later.length === 0 || !evidence || evidence.length !== later.length) return false;
  const byId = new Map(evidence.map((item) => [item.recordId, item]));
  if (byId.size !== evidence.length) return false;
  return later.every((record) => {
    if (record.kind !== 'plugin') return false;
    const declaration = byId.get(record.id);
    const payload =
      record.payload && typeof record.payload === 'object' && !Array.isArray(record.payload)
        ? (record.payload as Record<string, unknown>)
        : null;
    return Boolean(
      declaration &&
      declaration.seq === record.seq &&
      declaration.sourcePluginId &&
      declaration.transitionType &&
      payload?.pluginId === declaration.sourcePluginId &&
      payload.type === declaration.transitionType,
    );
  });
}
