import { describe, expect, it } from 'vitest';
import type { Thread } from '../src/core/types.js';
import {
  applyThread,
  applyThreadActivity,
  emptyThreadLists,
  type ThreadLists,
} from '../src/web/use-thread-lists.js';

function thread(id: string, projectId: string | null = 'project-a', archivedAt: string | null = null): Thread {
  return { id, projectId, archivedAt, deletedAt: null } as Thread;
}

function lists(overrides: Partial<ThreadLists> = {}): ThreadLists {
  return {
    ...emptyThreadLists,
    threadsByProject: {},
    ...overrides,
  };
}

describe('thread list state', () => {
  it('updates an active Thread in all applicable lists and prepends new rows', () => {
    const other = thread('other');
    const updated = { ...thread('new'), title: 'Updated' };
    const current = lists({
      threads: [other],
      threadsByProject: { 'project-a': [other] },
    });

    const next = applyThread(current, updated, 'project-a');

    expect(next.threads).toEqual([updated, other]);
    expect(next.threadsByProject['project-a']).toEqual([updated, other]);
    expect(next.archivedThreads).toEqual([]);
  });

  it('preserves activity metadata when an event omits lastUserMessageAt', () => {
    const existing = { ...thread('same'), lastUserMessageAt: '2026-11-01T12:00:00Z' };
    const current = lists({
      threads: [existing],
      threadsByProject: { 'project-a': [existing] },
    });

    const next = applyThread(current, { ...thread('same'), state: 'running' }, 'project-a');

    expect(next.threads[0]?.lastUserMessageAt).toBe(existing.lastUserMessageAt);
    expect(next.threadsByProject['project-a']?.[0]?.lastUserMessageAt).toBe(existing.lastUserMessageAt);
  });

  it('moves archived Threads out of active lists and prepends them to archives', () => {
    const archived = { ...thread('a'), archivedAt: '2026-11-02T10:00:00Z' };
    const other = thread('b');
    const current = lists({
      threads: [thread('a'), other],
      threadsByProject: { 'project-a': [thread('a'), other] },
      archivedThreads: [thread('old', 'project-b', '2026-10-01T00:00:00Z')],
    });

    const next = applyThread(current, archived, 'project-a');

    expect(next.threads).toEqual([other]);
    expect(next.threadsByProject['project-a']).toEqual([other]);
    expect(next.archivedThreads).toEqual([archived, current.archivedThreads[0]]);
  });

  it('removes deleted Threads from active and archived lists', () => {
    const deleted = { ...thread('a'), deletedAt: '2026-11-02T10:00:00Z' };
    const current = lists({
      threads: [thread('a')],
      threadsByProject: { 'project-a': [thread('a')] },
      archivedThreads: [thread('a', 'project-a', '2026-10-01T00:00:00Z')],
    });

    const next = applyThread(current, deleted, 'project-a');

    expect(next.threads).toEqual([]);
    expect(next.threadsByProject['project-a']).toEqual([]);
    expect(next.archivedThreads).toEqual([]);
  });

  it('moves a Thread between selected and independent lists without reordering survivors', () => {
    const moving = thread('moving');
    const survivor = thread('survivor');
    const standalone = thread('standalone', null);
    const current = lists({
      threads: [moving, survivor],
      threadsByProject: { 'project-a': [moving, survivor] },
      independentThreads: [standalone],
    });

    const becameIndependent = applyThread(current, thread('moving', null), 'project-a');
    expect(becameIndependent.threads).toEqual([survivor]);
    expect(becameIndependent.independentThreads.map((item) => item.id)).toEqual(['moving', 'standalone']);
    expect(becameIndependent.threadsByProject['project-a']?.map((item) => item.id)).toEqual(['moving', 'survivor']);

    const becameProjectThread = applyThread(becameIndependent, thread('standalone', 'project-b'), null);
    expect(becameProjectThread.independentThreads.map((item) => item.id)).toEqual(['moving']);
    expect(becameProjectThread.threadsByProject['project-b']?.map((item) => item.id)).toEqual(['standalone']);
  });

  it('keeps activity timestamps monotonic across active list projections', () => {
    const active = { ...thread('a'), lastUserMessageAt: '2026-11-02T12:00:00Z' };
    const current = lists({
      threads: [active],
      threadsByProject: { 'project-a': [active] },
      independentThreads: [active],
    });

    const stale = applyThreadActivity(current, 'a', '2026-11-02T11:00:00Z');
    const newer = applyThreadActivity(stale, 'a', '2026-11-02T13:00:00Z');

    for (const value of [stale, newer]) {
      expect(value.threads[0]?.lastUserMessageAt).toBe(value === stale ? '2026-11-02T12:00:00Z' : '2026-11-02T13:00:00Z');
      expect(value.threadsByProject['project-a']?.[0]?.lastUserMessageAt).toBe(value.threads[0]?.lastUserMessageAt);
      expect(value.independentThreads[0]?.lastUserMessageAt).toBe(value.threads[0]?.lastUserMessageAt);
    }
  });
});
