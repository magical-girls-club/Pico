import type { CanonicalRecord, Execution, Thread, ThreadModelSelection } from '../compat/web-dto.js';
import type { ThreadSnapshot } from '../compat/runtime-dto.js';
import { appendSnapshotExecution, appendSnapshotRecord, mergeLatestSnapshot } from './history-pages.js';
import { updateThreadSnapshot } from './thread-state.js';

export interface ThreadSessionOptions {
  selectedThreadId(): string | null;
  getSnapshot(): ThreadSnapshot | null;
  updateSnapshot(update: (current: ThreadSnapshot | null) => ThreadSnapshot | null): void;
  fetchFull(threadId: string): Promise<ThreadSnapshot>;
  ready(snapshot: ThreadSnapshot): void;
  error(value: { threadId: string; message: string } | null): void;
  retry(value: { threadId: string; attempt: number } | null): void;
  refreshing(threadId: string | null): void;
  schedule(callback: () => void, milliseconds: number): () => void;
}

/** Session owner: one generation gates every snapshot response for the selected Thread. */
export class ThreadSessionCoordinator {
  private generation = 0;
  private inFlight: { threadId: string; generation: number; promise: Promise<void> } | null = null;
  constructor(private readonly options: () => ThreadSessionOptions) {}

  invalidate(): number { return ++this.generation; }

  load = (threadId: string): Promise<void> => {
    const options = this.options();
    if (options.selectedThreadId() !== threadId) return Promise.resolve();
    if (this.inFlight?.threadId === threadId && this.inFlight.generation === this.generation) return this.inFlight.promise;
    const generation = ++this.generation;
    const current = (): boolean => generation === this.generation && this.options().selectedThreadId() === threadId;
    const run = async (): Promise<void> => {
      options.error(null); options.retry(null);
      const cancelRefresh = options.schedule(() => { if (current()) options.refreshing(threadId); }, 600);
      try {
        const value = await options.fetchFull(threadId);
        if (!current()) return;
        options.retry(null);
        options.ready(value);
        options.updateSnapshot((previous) => mergeLatestSnapshot(previous, value));
      } catch (caught) {
        if (current()) options.error({ threadId, message: caught instanceof Error ? caught.message : String(caught) });
      } finally {
        cancelRefresh();
        if (current()) options.refreshing(null);
      }
    };
    const promise = run().finally(() => { if (this.inFlight?.generation === generation) this.inFlight = null; });
    this.inFlight = { threadId, generation, promise };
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
