import type { CanonicalRecord, Execution, Thread, ThreadModelSelection } from '../core/types.js';
import type { ThreadInitialSnapshotResponse, ThreadSnapshot } from '../contracts/runtime.js';
import { appendSnapshotExecution, appendSnapshotRecord, mergeLatestSnapshot } from './history-pages.js';
import { reconcileInitialSnapshot, type InitialSnapshotEvent } from './initial-snapshot-events.js';
import { fetchStableSnapshot } from './snapshot-consistency.js';
import { updateThreadSnapshot } from './thread-state.js';

export interface ThreadSessionOptions {
  selectedThreadId(): string | null;
  getSnapshot(): ThreadSnapshot | null;
  updateSnapshot(update: (current: ThreadSnapshot | null) => ThreadSnapshot | null): void;
  fetchInitial(threadId: string): Promise<ThreadInitialSnapshotResponse>;
  fetchFull(threadId: string): Promise<ThreadSnapshot>;
  ready(snapshot: ThreadSnapshot, initial: boolean): void;
  error(value: { threadId: string; message: string } | null): void;
  retry(value: { threadId: string; attempt: number } | null): void;
  refreshing(threadId: string | null): void;
  schedule(callback: () => void, milliseconds: number): () => void;
}

/** Request ownership and reconciliation are independent of React and transport. */
export class ThreadSessionCoordinator {
  private request = 0;
  private inFlight: { threadId: string; request: number; promise: Promise<void> } | null = null;
  private readonly versions = new Map<string, number>();
  private initial: { threadId: string; request: number; events: InitialSnapshotEvent[]; overflow: boolean } | null = null;
  constructor(private readonly options: () => ThreadSessionOptions) {}
  invalidate(): void { this.request += 1; }
  noteChange(threadId: string): void { this.versions.set(threadId, (this.versions.get(threadId) ?? 0) + 1); }
  capture(event: InitialSnapshotEvent, threadId?: string): void {
    const pending = this.initial;
    if (!pending || pending.request !== this.request || (threadId !== undefined && threadId !== pending.threadId)) return;
    const relevant = event.type === 'record' ? event.record.threadId === pending.threadId
      : event.type === 'execution' ? event.execution.threadId === pending.threadId
      : event.type === 'thread' ? event.thread.id === pending.threadId || event.thread.parentThreadId === pending.threadId : true;
    if (!relevant) return;
    if (pending.events.length < 1000) pending.events.push(event);
    else pending.overflow = true;
  }
  load = (threadId: string): Promise<void> => {
    const options = this.options();
    if (options.selectedThreadId() !== threadId) return Promise.resolve();
    if (this.inFlight?.threadId === threadId && this.inFlight.request === this.request) return this.inFlight.promise;
    const request = ++this.request;
    const current = (): boolean => request === this.request && this.options().selectedThreadId() === threadId;
    const run = async (): Promise<void> => {
      options.error(null); options.retry(null);
      const cancelRefresh = options.schedule(() => { if (current()) options.refreshing(threadId); }, 600);
      let value: ThreadSnapshot | null;
      try {
        if (options.getSnapshot()?.thread.id !== threadId) {
          const pending = { threadId, request, events: [] as InitialSnapshotEvent[], overflow: false };
          this.initial = pending;
          const initial = await fetchStableSnapshot(() => options.fetchInitial(threadId), () => 0, current,
            { onRetry: ({ attempt }) => options.retry({ threadId, attempt }) });
          if (this.initial === pending) this.initial = null;
          if (initial && current()) {
            const ready = pending.overflow ? null : reconcileInitialSnapshot(initial.snapshot, pending.events);
            if (ready) {
              options.ready(ready, true); options.retry(null);
              options.updateSnapshot((previous) => mergeLatestSnapshot(previous, ready));
            }
          }
        }
        value = await fetchStableSnapshot(() => options.fetchFull(threadId), () => this.versions.get(threadId) ?? 0, current,
          { onRetry: ({ attempt }) => options.retry({ threadId, attempt }) });
      } catch (caught) {
        if (current()) {
          options.retry(null);
          options.error({ threadId, message: caught instanceof Error ? caught.message : String(caught) });
        }
        throw caught;
      } finally {
        if (this.initial?.request === request) this.initial = null;
        cancelRefresh();
        if (current()) options.refreshing(null);
      }
      if (value && current()) {
        options.retry(null); options.ready(value, false);
        options.updateSnapshot((previous) => mergeLatestSnapshot(previous, value));
      }
    };
    const promise = run().finally(() => { if (this.inFlight?.request === request) this.inFlight = null; });
    this.inFlight = { threadId, request, promise };
    return promise;
  };
  receiveRecord(record: CanonicalRecord, preserveHistory: boolean, branchChanged: boolean): void {
    this.options().updateSnapshot((current) => {
      if (branchChanged && current?.thread.id === record.threadId) return null;
      if (!current || current.thread.id !== record.threadId || current.records.some((item) => item.id === record.id)) return current;
      return appendSnapshotRecord(current, record, preserveHistory);
    });
  }
  receiveExecution(execution: Execution): void {
    this.options().updateSnapshot((current) => current?.thread.id === execution.threadId ? appendSnapshotExecution(current, execution) : current);
  }
  receiveThread(thread: Thread): void { this.options().updateSnapshot((current) => updateThreadSnapshot(current, thread)); }
  receiveSelection(threadId: string, selection: ThreadModelSelection): void {
    this.options().updateSnapshot((current) => current?.thread.id === threadId ? { ...current, modelSelection: selection } : current);
  }
}
