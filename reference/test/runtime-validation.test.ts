import { describe, expect, it } from 'vitest';
import type { CoreRuntimeEvent, RuntimeEvent } from '../src/contracts/runtime-events.js';
import {
  decodeCanonicalRecord,
  decodeRuntimeEvent,
  decodeThread,
  decodeThreadInitialSnapshotResponse,
  decodeThreadSnapshot,
} from '../src/contracts/runtime-validation.js';
import { setupRuntime } from './helpers.js';

// These assignments are compile-time contract checks: producers cannot publish malformed core events.
const validCoreEvent: CoreRuntimeEvent = { type: 'model.delta', threadId: 'thread', executionId: 'execution', delta: 'x', offset: 0 };
void validCoreEvent;
// @ts-expect-error Core publishers must supply a numeric model delta offset.
const invalidCoreOffset: CoreRuntimeEvent = { type: 'model.delta', threadId: 'thread', executionId: 'execution', delta: 'x', offset: '0' };
void invalidCoreOffset;
// @ts-expect-error Arbitrary event names are not part of the Runtime core publisher contract.
const invalidCoreExtension: CoreRuntimeEvent = { type: 'plugin.arbitrary', data: true };
void invalidCoreExtension;
const validPluginSubscriberExtension: RuntimeEvent = { type: 'plugin.arbitrary', data: true };
void validPluginSubscriberExtension;

describe('runtime transport validation', () => {
  it('preserves PicoRuntime host, container, runtime, independent threads and snapshots by reference', async () => {
    const env = await setupRuntime({
      async complete() {
        return { content: '', toolCalls: [], usage: null, model: 'test-model', finishReason: 'stop' };
      },
    });
    try {
      const projectThreads = (['host', 'container', 'runtime'] as const).map((kind) => env.createThread(kind, `${kind} thread`));
      const independentThreads = (['host', 'container', 'runtime'] as const).map((kind) => env.runtime.createIndependentThread(kind, `independent ${kind}`));

      for (const thread of [...projectThreads, ...independentThreads]) {
        expect(decodeThread(thread)).toBe(thread);
        const initial = env.runtime.getInitialSnapshot(thread.id);
        expect(initial).not.toBeNull();
        expect(decodeThreadInitialSnapshotResponse(initial)).toBe(initial);
        const full = env.runtime.getSnapshot(thread.id);
        expect(decodeThreadSnapshot(full)).toBe(full);
        if (thread.projectId === null) {
          expect(thread.workspacePath).toBe('');
        }
      }

      const thread = projectThreads[0]!;
      const generated = env.store.appendCanonical(thread.id, 'validation-message', 'message', {
        role: 'user', content: 'hello', source: 'user', parts: [{ type: 'text', text: 'hello' }, { type: 'image', data: 'opaque' }],
      });
      expect(decodeCanonicalRecord(generated.record)).toBe(generated.record);
      const execution = env.store.createModelExecution('validation-execution', thread.id, generated.record.seq, undefined, 'test-model');
      expect(decodeRuntimeEvent({ type: 'execution.updated', execution })).toMatchObject({ execution });
      const snapshot = env.runtime.getSnapshot(thread.id)!;
      expect(decodeThreadSnapshot(snapshot)).toBe(snapshot);
      const legacy = { id: 'legacy-reply', threadId: thread.id, seq: 999, kind: 'assistant', createdAt: thread.createdAt,
        payload: { content: 'Historical reply', reasoningReplay: { opaque: true } } };
      const historical = { ...snapshot, records: [legacy] };
      expect(decodeCanonicalRecord(legacy)).toBe(legacy);
      expect(decodeThreadSnapshot(historical)).toBe(historical);
    } finally {
      await env.cleanup();
    }
  });

  it('accepts all UI-consumed runtime events, compatible draft offsets, and plugin extensions', () => {
    const cases: unknown[] = [
      { type: 'connected' },
      { type: 'model.delta', threadId: 't', executionId: 'e', delta: 'legacy' },
      { type: 'model.delta', threadId: 't', executionId: 'e', delta: 'new', offset: 4 },
      { type: 'model.reasoning_summary.delta', threadId: 't', executionId: 'e', delta: 'because' },
      { type: 'model.tool_call.preview', threadId: 't', executionId: 'e', index: 0, argumentsText: '{', id: 'call', name: 'tool' },
      { type: 'model.resume.result', threadId: 't', executionId: 'e', requestId: 'r', status: 'available', text: 'ab', fromOffset: 2, nextOffset: 4, latestOffset: 4 },
      { type: 'model.resume.result', threadId: 't', executionId: 'e', requestId: 'r', status: 'gap', requestedOffset: 4, availableFromOffset: 2, availableThroughOffset: 8 },
      { type: 'model.resume.result', threadId: 't', executionId: 'e', requestId: 'r', status: 'unavailable' },
      { type: 'runtime.notice', threadId: 't', message: 'notice' },
      { type: 'settings.updated', settings: { baseUrl: '', model: 'm', temperature: 0.5, provider: 'p', hasApiKey: false } },
      { type: 'mcp.server.deleted', serverId: 's' },
      { type: 'mcp.server.updated', server: {
        id: 's', name: 'Server', transport: 'stdio', status: 'ready', autoStart: false, visibleByDefault: true,
        hasToken: false, localExecutionConfirmed: true, privateNetworkConfirmed: false, lastError: null, tools: [],
      } },
      { type: 'mcp.tools.updated', serverId: 's', tools: [{ name: 'tool', description: '' }] },
      { type: 'plugin.updated', pluginId: 'p' },
      { type: 'plugin.catalog.updated', pluginId: 'p' },
      { type: 'plugin.vendor.extra', arbitrary: { retained: true } },
    ];
    for (const event of cases) expect(decodeRuntimeEvent(event)).toBe(event);
  });

  it('rejects malformed core events, JSON null arrays and invalid snapshots without transforming valid data', () => {
    const malformed: unknown[] = [
      null,
      [],
      { type: 'not.a.runtime.event' },
      { type: 'record', record: null },
      { type: 'model.delta', threadId: 't', executionId: 'e', delta: 'x', offset: -1 },
      { type: 'model.delta', threadId: 't', executionId: 'e', delta: 'x', offset: 1.5 },
      { type: 'model.resume.result', threadId: 't', executionId: 'e', requestId: 'r', status: 'available', text: 'abc', fromOffset: 0, nextOffset: 2, latestOffset: 2 },
      { type: 'model.resume.result', threadId: 't', executionId: 'e', requestId: 'r', status: 'gap', requestedOffset: 3, availableFromOffset: 5, availableThroughOffset: 4 },
      { type: 'plugin.updated', pluginId: '' },
      { type: 'mcp.tools.updated', serverId: 's', tools: null },
      { type: 'mcp.server.updated', server: {} },
      { type: 'record', record: { id: 'r', threadId: null, seq: 1, kind: 'message', createdAt: 'now', payload: null } },
    ];
    for (const event of malformed) expect(decodeRuntimeEvent(event)).toBeNull();
    expect(decodeRuntimeEvent({ type: 'plugin.vendor.extra', arbitrary: true })).not.toBeNull();
    expect(decodeRuntimeEvent({ type: 'plugin.updated', pluginId: 'p' })).not.toBeNull();
    expect(decodeRuntimeEvent({ type: 'plugin.updated', pluginId: 'p', detail: { unknown: true } })).toMatchObject({ detail: { unknown: true } });
  });
});
