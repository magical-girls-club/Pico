import { describe, expect, it } from 'vitest';
import type { ModelInputPromptSnapshot, ProjectionProvenance } from '../src/contracts/runtime.js';
import type { PluginModelCallRecord } from '../src/contracts/store.js';
import type { ThreadModelSelection } from '../src/core/types.js';
import {
  genericSummarySourceEvidenceTurn,
  resolveGenericSummaryEvidence,
} from '../src/runtime/context-summary-evidence.js';

const selection: ThreadModelSelection = {
  provider: 'provider-a',
  connectionId: 'connection-a',
  model: 'model-a',
  modelId: 'model-id-a',
  adapterId: 'adapter-a',
  parameters: { temperature: 0.7, options: {} },
};
const prompt = {
  version: 1,
  system: '',
  turns: [{ kind: 'message', role: 'assistant', content: 'Verified summary' }],
  tools: [],
  model: 'model-a',
  temperature: 0.7,
} as ModelInputPromptSnapshot;
const item: ProjectionProvenance = {
  id: 'project-memory:summary-1',
  sourcePluginId: 'example.project-memory',
  label: 'Summary',
  kind: 'canonical',
  disposition: 'summary',
  canonicalStartSeq: 2,
  canonicalEndSeq: 4,
  summaryVersion: 'summary-v1',
  summaryResponseVisibleTokens: 7,
  summaryCallId: 'call-1',
  summaryPurpose: 'memory-summary',
  summarySourceHash: 'source-hash',
  turnStartIndex: 0,
  turnEndIndex: 1,
};
const call = {
  id: 'call-1',
  pluginId: item.sourcePluginId,
  idempotencyKey: 'memory:source-hash',
  threadId: 'thread-a',
  projectId: null,
  purpose: 'memory-summary',
  provider: selection.provider,
  model: selection.model,
  prompt: {
    tokenAccountingSelection: selection,
    turns: [
      genericSummarySourceEvidenceTurn({
        threadId: 'thread-a',
        startSeq: 2,
        endSeq: 4,
        sourceHash: 'source-hash',
      }),
    ],
  },
  status: 'completed',
  response: { content: 'Verified summary', usage: { outputTokens: 9, reasoningTokens: 2 } },
  usage: { outputTokens: 9, reasoningTokens: 2 },
  attempts: [],
  error: null,
  createdAt: 'now',
  updatedAt: 'now',
} as PluginModelCallRecord;

describe('generic context summary evidence', () => {
  it('binds a non-Rolling provenance source to its completed model call and source hash', () => {
    expect(
      resolveGenericSummaryEvidence({ item, prompt, threadId: 'thread-a', selection, sourceHash: 'source-hash', call }),
    ).toMatchObject({
      callId: 'call-1',
      range: { id: item.id, sourceHash: 'source-hash', startSeq: 2, endSeq: 4 },
      count: 7,
    });
    expect(
      resolveGenericSummaryEvidence({ item, prompt, threadId: 'thread-a', selection, sourceHash: 'changed', call }),
    ).toBeNull();
    expect(
      resolveGenericSummaryEvidence({
        item,
        prompt,
        threadId: 'thread-a',
        selection,
        sourceHash: 'source-hash',
        call: { ...call, prompt: { tokenAccountingSelection: selection, turns: [] } },
      }),
    ).toBeNull();
    expect(
      resolveGenericSummaryEvidence({
        item,
        prompt,
        threadId: 'thread-a',
        selection,
        sourceHash: 'source-hash',
        call: {
          ...call,
          prompt: {
            tokenAccountingSelection: selection,
            turns: [
              genericSummarySourceEvidenceTurn({
                threadId: 'thread-a',
                startSeq: 2,
                endSeq: 4,
                sourceHash: 'other-source',
              }),
            ],
          },
        },
      }),
    ).toBeNull();
    expect(
      resolveGenericSummaryEvidence({
        item,
        prompt,
        threadId: 'thread-a',
        selection,
        sourceHash: 'source-hash',
        call: {
          ...call,
          prompt: {
            tokenAccountingSelection: selection,
            turns: [
              genericSummarySourceEvidenceTurn({
                threadId: 'thread-b',
                startSeq: 2,
                endSeq: 4,
                sourceHash: 'source-hash',
              }),
            ],
          },
        },
      }),
    ).toBeNull();
    expect(
      resolveGenericSummaryEvidence({
        item,
        prompt,
        threadId: 'thread-a',
        selection,
        sourceHash: 'source-hash',
        call: {
          ...call,
          prompt: {
            tokenAccountingSelection: selection,
            turns: [
              genericSummarySourceEvidenceTurn({
                threadId: 'thread-a',
                startSeq: 1,
                endSeq: 4,
                sourceHash: 'source-hash',
              }),
            ],
          },
        },
      }),
    ).toBeNull();
    expect(
      resolveGenericSummaryEvidence({
        item,
        prompt,
        threadId: 'thread-a',
        selection,
        sourceHash: 'source-hash',
        call: { ...call, pluginId: 'other.plugin' },
      }),
    ).toBeNull();
  });
});
