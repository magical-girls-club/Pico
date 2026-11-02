import { useRef, useState } from 'react';
import type { ThreadSnapshot } from '../contracts/runtime.js';
import { ThreadSessionCoordinator, type ThreadSessionOptions } from './thread-session-coordinator.js';

/** One owner for the selected snapshot, request lifecycle and visible loading state. */
export function useThreadSession() {
  const [snapshot, setSnapshot] = useState<ThreadSnapshot | null>(null);
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const [snapshotError, setSnapshotError] = useState<{ threadId: string; message: string } | null>(null);
  const [snapshotRetry, setSnapshotRetry] = useState<{ threadId: string; attempt: number } | null>(null);
  const [snapshotRefreshingThreadId, setSnapshotRefreshingThreadId] = useState<string | null>(null);
  const options = useRef<ThreadSessionOptions | null>(null);
  const controller = useRef<ThreadSessionCoordinator | null>(null);
  if (!controller.current) controller.current = new ThreadSessionCoordinator(() => {
    if (!options.current) throw new Error('Thread session is not configured');
    return options.current;
  });
  return {
    snapshot, setSnapshot, snapshotRef, snapshotError, snapshotRetry, snapshotRefreshingThreadId,
    coordinator: controller.current,
    configure(value: Pick<ThreadSessionOptions, 'selectedThreadId' | 'fetchInitial' | 'fetchFull' | 'ready'>) {
      options.current = {
        ...value, getSnapshot: () => snapshotRef.current, updateSnapshot: setSnapshot,
        error: setSnapshotError, retry: setSnapshotRetry, refreshing: setSnapshotRefreshingThreadId,
        schedule: (callback, milliseconds) => {
          const timer = window.setTimeout(callback, milliseconds);
          return () => window.clearTimeout(timer);
        },
      };
    },
  };
}
