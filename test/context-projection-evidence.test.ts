import { describe, expect, it } from 'vitest';
import type { ProjectionInput } from '../src/contracts/plugin-pipeline.js';
import type { CanonicalRecord } from '../src/core/types.js';
import {
  declareProjectionTransitionEvidence,
  matchesProjectionTransitionEvidence,
  projectionProvenanceIdentity,
} from '../src/runtime/context-projection-evidence.js';
import type { ProjectionProvenance } from '../src/contracts/runtime.js';

const thread = { id: 'thread-a' } as ProjectionInput['thread'];
function pluginRecord(seq: number, id: string, pluginId: string, type: string): CanonicalRecord {
  return { id, threadId: thread.id, seq, kind: 'plugin', payload: { pluginId, type }, createdAt: 'now' };
}

describe('generic projection transition evidence', () => {
  it('includes generic summary source binding fields in persisted provenance identity', () => {
    const provenance: ProjectionProvenance = {
      id: 'memory:summary',
      sourcePluginId: 'example.memory',
      label: 'Memory summary',
      kind: 'canonical',
      disposition: 'summary',
      canonicalStartSeq: 2,
      canonicalEndSeq: 4,
      summaryVersion: 'v1',
      summaryCallId: 'call-a',
    };
    const identity = projectionProvenanceIdentity(provenance);
    expect(projectionProvenanceIdentity({ ...provenance, summarySourceHash: 'hash-b' })).not.toBe(identity);
    expect(projectionProvenanceIdentity({ ...provenance, summaryPurpose: 'memory-summary' })).not.toBe(identity);
    // Missing additions preserve prior snapshots and legacy identities.
    const {
      summarySourceHash: _sourceHash,
      summaryPurpose: _purpose,
      ...legacyProvenance
    } = {
      ...provenance,
      summarySourceHash: 'hash-a',
      summaryPurpose: 'memory-summary',
    };
    expect(projectionProvenanceIdentity(legacyProvenance)).toBe(identity);
  });

  it('accepts only the exact, owner-matched plugin records declared in this request', () => {
    const input: ProjectionInput = {
      thread,
      records: [],
      through: 4,
      modelStep: true,
      systemPrompt: '',
      turns: [],
      tools: [],
      transitionEvidence: [],
    };
    const fact = pluginRecord(5, 'record-5', 'example.plugin', 'projection.transition');
    declareProjectionTransitionEvidence(input, [fact], 'projection.transition');
    expect(matchesProjectionTransitionEvidence(4, [fact], input.transitionEvidence)).toBe(true);
    expect(
      matchesProjectionTransitionEvidence(
        4,
        [fact, pluginRecord(6, 'record-6', 'example.plugin', 'other')],
        input.transitionEvidence,
      ),
    ).toBe(false);
    expect(
      matchesProjectionTransitionEvidence(
        4,
        [{ ...fact, payload: { pluginId: 'other.plugin', type: 'projection.transition' } }],
        input.transitionEvidence,
      ),
    ).toBe(false);
    expect(matchesProjectionTransitionEvidence(4, [{ ...fact, seq: 4 }], input.transitionEvidence)).toBe(false);
    expect(matchesProjectionTransitionEvidence(4, [fact], undefined)).toBe(false);
  });

  it('does not declare facts outside a model-step projection', () => {
    const input: ProjectionInput = { thread, records: [], through: 4, systemPrompt: '', turns: [], tools: [] };
    const fact = pluginRecord(5, 'record-5', 'example.plugin', 'projection.transition');
    declareProjectionTransitionEvidence(input, [fact], 'projection.transition');
    expect(input.transitionEvidence).toBeUndefined();
  });
});
