import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ThreadInitialSnapshotResponse, ThreadSnapshot } from '../src/contracts/runtime.js';
import type { CanonicalRecord, Execution, Thread, ThreadModelSelection } from '../src/core/types.js';
import { ThreadSessionCoordinator, type ThreadSessionOptions } from '../src/web/thread-session-coordinator.js';
import { deferred } from './helpers.js';

const selection = (model: string): ThreadModelSelection => ({
  provider: 'test', connectionId: 'connection', model, modelId: `model:${model}`, adapterId: 'adapter',
  parameters: { temperature: 0.5, options: {} },
});

const thread = (id: string, overrides: Partial<Thread> = {}): Thread => ({
  id, projectId: 'project', executorId: 'executor', executorKind: 'host', executorRemote: false,
  executorLabel: 'Host', workspacePath: `/workspace/${id}`, title: `Thread ${id}`, parentThreadId: null,
  createdByAgent: false, pauseRequested: false, pauseReason: null, createdAt: '2026-01-01T00:00:00Z', state: 'idle',
  ...overrides,
});

const record = (threadId: string, seq: number, id = `${threadId}-record-${seq}`): CanonicalRecord => ({
  id, threadId, scope: `thread:${threadId}`, seq, kind: 'message', createdAt: `2026-01-01T00:00:${String(seq).padStart(2, '0')}Z`,
  payload: { role: 'user', source: 'user', content: `message ${seq}` },
});

const execution = (threadId: string, id = `${threadId}-execution`): Execution => ({
  id, threadId, batchId: null, kind: 'model', toolName: null, arguments: null, status: 'running', result: null,
  error: null, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:01Z',
});

const snapshot = (id: string, overrides: Partial<ThreadSnapshot> = {}): ThreadSnapshot => ({
  thread: thread(id), modelSelection: selection('base'), contextUsage: null, records: [], executions: [], children: [],
  hasEarlierRecords: false, historyPageSize: 20, ...overrides,
});

function harness(initialSnapshot: ThreadSnapshot | null = null, initialSelected = 'thread-a') {
  let selected: string | null = initialSelected;
  let current = initialSnapshot;
  const ready = vi.fn<(value: ThreadSnapshot, initial: boolean) => void>();
  const error = vi.fn<(value: { threadId: string; message: string } | null) => void>();
  const retry = vi.fn<(value: { threadId: string; attempt: number } | null) => void>();
  const refreshing = vi.fn<(threadId: string | null) => void>();
  const initialFetch = vi.fn<(threadId: string) => Promise<ThreadInitialSnapshotResponse>>();
  const fullFetch = vi.fn<(threadId: string) => Promise<ThreadSnapshot>>();
  const options: ThreadSessionOptions = {
    selectedThreadId: () => selected,
    getSnapshot: () => current,
    updateSnapshot: (update) => { current = update(current); },
    fetchInitial: initialFetch,
    fetchFull: fullFetch,
    ready,
    error,
    retry,
    refreshing,
    schedule: (callback, milliseconds) => {
      const timer = setTimeout(callback, milliseconds);
      return () => clearTimeout(timer);
    },
  };
  const coordinator = new ThreadSessionCoordinator(() => options);
  return {
    coordinator, ready, error, retry, refreshing, initialFetch, fullFetch,
    get snapshot() { return current; },
    select(id: string | null) { selected = id; },
  };
}

async function settle() {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

afterEach(() => vi.useRealTimers());

describe('ThreadSessionCoordinator', () => {
  it('shares the same promise for concurrent loads of one selected Thread', async () => {
    const env = harness();
    const pendingInitial = deferred<ThreadInitialSnapshotResponse>();
    const pendingFull = deferred<ThreadSnapshot>();
    env.initialFetch.mockReturnValue(pendingInitial.promise);
    env.fullFetch.mockReturnValue(pendingFull.promise);

    const first = env.coordinator.load('thread-a');
    const second = env.coordinator.load('thread-a');
    expect(second).toBe(first);
    expect(env.initialFetch).toHaveBeenCalledTimes(1);

    pendingInitial.resolve({ mode: 'initial', snapshot: snapshot('thread-a') as ThreadSnapshot & { contextUsage: null; projectionStatus: 'not_loaded' } });
    await settle();
    expect(env.fullFetch).toHaveBeenCalledTimes(1);
    pendingFull.resolve(snapshot('thread-a'));
    await first;
  });

  it('does not let an old Thread request submit or clear the new request state', async () => {
    const env = harness();
    const oldInitial = deferred<ThreadInitialSnapshotResponse>();
    const newInitial = deferred<ThreadInitialSnapshotResponse>();
    const newFull = deferred<ThreadSnapshot>();
    env.initialFetch.mockImplementation((id) => id === 'thread-a' ? oldInitial.promise : newInitial.promise);
    env.fullFetch.mockReturnValue(newFull.promise);

    const oldLoad = env.coordinator.load('thread-a');
    env.select('thread-b');
    const newLoad = env.coordinator.load('thread-b');
    oldInitial.resolve({ mode: 'complete', snapshot: snapshot('thread-a') });
    await settle();
    expect(env.ready).not.toHaveBeenCalled();
    expect(env.refreshing).not.toHaveBeenCalledWith(null);

    newInitial.resolve({ mode: 'complete', snapshot: snapshot('thread-b') });
    await settle();
    expect(env.fullFetch).toHaveBeenCalledWith('thread-b');
    expect(env.coordinator.load('thread-b')).toBe(newLoad);
    expect(env.ready).toHaveBeenCalledWith(expect.objectContaining({ thread: expect.objectContaining({ id: 'thread-b' }) }), true);

    newFull.resolve(snapshot('thread-b'));
    await Promise.all([oldLoad, newLoad]);
  });

  it('replays record, execution, Thread, and model selection events captured during the initial request', async () => {
    const env = harness();
    const pendingInitial = deferred<ThreadInitialSnapshotResponse>();
    env.initialFetch.mockReturnValue(pendingInitial.promise);
    env.fullFetch.mockResolvedValue(snapshot('thread-a'));
    const load = env.coordinator.load('thread-a');
    const updatedThread = thread('thread-a', { title: 'Updated title', state: 'running' });
    const updatedSelection = selection('captured-model');
    env.coordinator.capture({ type: 'record', record: record('thread-a', 1) });
    env.coordinator.capture({ type: 'execution', execution: execution('thread-a') });
    env.coordinator.capture({ type: 'thread', thread: updatedThread });
    env.coordinator.capture({ type: 'modelSelection', selection: updatedSelection });

    pendingInitial.resolve({ mode: 'initial', snapshot: {
      ...snapshot('thread-a'), contextUsage: null, projectionStatus: 'not_loaded',
    } });
    await load;

    const provisional = env.ready.mock.calls.find(([, initial]) => initial)?.[0];
    expect(provisional?.records.map((item) => item.id)).toContain('thread-a-record-1');
    expect(provisional?.executions.map((item) => item.id)).toContain('thread-a-execution');
    expect(provisional?.thread).toMatchObject({ title: 'Updated title', state: 'running' });
    expect(provisional?.modelSelection).toEqual(updatedSelection);
  });

  it('skips an overflowed provisional snapshot but still publishes the full snapshot', async () => {
    const env = harness();
    const pendingInitial = deferred<ThreadInitialSnapshotResponse>();
    env.initialFetch.mockReturnValue(pendingInitial.promise);
    env.fullFetch.mockResolvedValue(snapshot('thread-a', { records: [record('thread-a', 1)] }));
    const load = env.coordinator.load('thread-a');
    for (let seq = 1; seq <= 1001; seq += 1) env.coordinator.capture({ type: 'record', record: record('thread-a', seq) });

    pendingInitial.resolve({ mode: 'initial', snapshot: { ...snapshot('thread-a'), contextUsage: null, projectionStatus: 'not_loaded' } });
    await load;

    expect(env.ready).toHaveBeenCalledTimes(1);
    expect(env.ready).toHaveBeenCalledWith(expect.objectContaining({ thread: expect.objectContaining({ id: 'thread-a' }), records: [expect.objectContaining({ seq: 1 })] }), false);
  });

  it('reports retry backoff, guards refresh at 600ms, and owns failure cleanup', async () => {
    vi.useFakeTimers();
    const env = harness();
    const recovered = deferred<ThreadInitialSnapshotResponse>();
    let calls = 0;
    env.initialFetch.mockImplementation(() => {
      calls += 1;
      if (calls === 1) return Promise.reject(new TypeError('temporary network failure'));
      if (calls === 2) return recovered.promise;
      return Promise.resolve({ mode: 'complete', snapshot: snapshot('thread-a') });
    });
    const request = env.coordinator.load('thread-a');
    await settle();
    expect(env.retry).toHaveBeenCalledWith({ threadId: 'thread-a', attempt: 1 });
    await vi.advanceTimersByTimeAsync(249);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);
    await vi.advanceTimersByTimeAsync(349);
    expect(env.refreshing).not.toHaveBeenCalledWith('thread-a');
    await vi.advanceTimersByTimeAsync(1);
    expect(env.refreshing).toHaveBeenCalledWith('thread-a');

    const permanent = Object.assign(new Error('request rejected'), { status: 404 });
    recovered.reject(permanent);
    await expect(request).rejects.toBe(permanent);
    expect(env.error).toHaveBeenLastCalledWith({ threadId: 'thread-a', message: 'request rejected' });
    expect(env.retry).toHaveBeenLastCalledWith(null);
    expect(env.refreshing).toHaveBeenLastCalledWith(null);
  });

  it('applies record, execution, Thread, and selection events only to the matching snapshot and clears on branch change', () => {
    const first = snapshot('thread-a');
    const env = harness(first);
    const otherRecord = record('thread-b', 1);
    env.coordinator.receiveRecord(otherRecord, false, false);
    expect(env.snapshot).toBe(first);

    const ownRecord = record('thread-a', 1);
    env.coordinator.receiveRecord(ownRecord, false, false);
    expect(env.snapshot?.records.map((item) => item.id)).toEqual([ownRecord.id]);
    const afterRecord = env.snapshot;
    env.coordinator.receiveExecution(execution('thread-b'));
    expect(env.snapshot).toBe(afterRecord);
    env.coordinator.receiveExecution(execution('thread-a'));
    expect(env.snapshot?.executions.map((item) => item.id)).toEqual(['thread-a-execution']);

    const afterExecution = env.snapshot;
    env.coordinator.receiveThread(thread('thread-b', { title: 'Wrong thread' }));
    expect(env.snapshot).toBe(afterExecution);
    env.coordinator.receiveThread(thread('thread-a', { title: 'Right thread' }));
    expect(env.snapshot?.thread.title).toBe('Right thread');
    const afterThread = env.snapshot;
    env.coordinator.receiveSelection('thread-b', selection('wrong-model'));
    expect(env.snapshot).toBe(afterThread);
    env.coordinator.receiveSelection('thread-a', selection('right-model'));
    expect(env.snapshot?.modelSelection.model).toBe('right-model');

    env.coordinator.receiveRecord(record('thread-a', 2), false, true);
    expect(env.snapshot).toBeNull();
  });
});
