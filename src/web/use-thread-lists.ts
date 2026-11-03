import { useCallback, useState, type Dispatch, type SetStateAction } from 'react';
import type { Thread } from '../compat/web-dto.js';
import { upsertProjectThread } from './project-threads.js';
import { updateProjectThreadList, updateThreadList } from './thread-state.js';

export interface ThreadLists {
  threads: Thread[];
  threadsByProject: Record<string, Thread[]>;
  independentThreads: Thread[];
  archivedThreads: Thread[];
}

export const emptyThreadLists: ThreadLists = {
  threads: [],
  threadsByProject: {},
  independentThreads: [],
  archivedThreads: [],
};

/** Apply one Thread event to each list while preserving the existing projection rules. */
export function applyThread(
  current: ThreadLists,
  updated: Thread,
  selectedProjectId: string | null,
): ThreadLists {
  const isArchived = Boolean(updated.archivedAt) && !updated.deletedAt;
  return {
    threadsByProject: updateProjectThreadList(current.threadsByProject, updated),
    threads: updateThreadList(current.threads, updated, selectedProjectId),
    independentThreads: updated.projectId === null
      ? updateThreadList(current.independentThreads, updated, null)
      : current.independentThreads.filter((thread) => thread.id !== updated.id),
    archivedThreads: isArchived
      ? upsertProjectThread(current.archivedThreads, updated, updated.projectId)
      : current.archivedThreads.filter((thread) => thread.id !== updated.id),
  };
}

/** Record user activity in active lists without allowing an older event to move time backwards. */
export function applyThreadActivity(
  current: ThreadLists,
  threadId: string,
  createdAt: string,
): ThreadLists {
  const update = (threads: Thread[]): Thread[] => threads.map((thread) =>
    thread.id === threadId
      ? {
          ...thread,
          lastUserMessageAt: thread.lastUserMessageAt && thread.lastUserMessageAt > createdAt
            ? thread.lastUserMessageAt
            : createdAt,
        }
      : thread,
  );
  return {
    ...current,
    threads: update(current.threads),
    threadsByProject: Object.fromEntries(
      Object.entries(current.threadsByProject).map(([id, threads]) => [id, update(threads)]),
    ),
    independentThreads: update(current.independentThreads),
  };
}

function applyPart<T>(
  current: ThreadLists,
  key: keyof ThreadLists,
  action: SetStateAction<T>,
): ThreadLists {
  const previous = current[key] as T;
  const value = typeof action === 'function'
    ? (action as (previous: T) => T)(previous)
    : action;
  return { ...current, [key]: value };
}

export function useThreadLists() {
  const [lists, setLists] = useState<ThreadLists>(() => ({
    ...emptyThreadLists,
    threadsByProject: {},
  }));
  const setThreadsByProject = useCallback<Dispatch<SetStateAction<Record<string, Thread[]>>>>(
    (action) => setLists((current) => applyPart(current, 'threadsByProject', action)),
    [],
  );
  const setThreads = useCallback<Dispatch<SetStateAction<Thread[]>>>(
    (action) => setLists((current) => applyPart(current, 'threads', action)),
    [],
  );
  const setIndependentThreads = useCallback<Dispatch<SetStateAction<Thread[]>>>(
    (action) => setLists((current) => applyPart(current, 'independentThreads', action)),
    [],
  );
  const setArchivedThreads = useCallback<Dispatch<SetStateAction<Thread[]>>>(
    (action) => setLists((current) => applyPart(current, 'archivedThreads', action)),
    [],
  );
  const apply = useCallback((updated: Thread, selectedProjectId: string | null) => {
    setLists((current) => applyThread(current, updated, selectedProjectId));
  }, []);
  const recordActivity = useCallback((threadId: string, createdAt: string) => {
    setLists((current) => applyThreadActivity(current, threadId, createdAt));
  }, []);
  return {
    ...lists,
    setThreads,
    setThreadsByProject,
    setIndependentThreads,
    setArchivedThreads,
    applyThread: apply,
    recordActivity,
  };
}
