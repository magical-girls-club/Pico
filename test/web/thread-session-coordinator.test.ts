import { describe, expect, it } from "vitest";
import type { ThreadSnapshot } from "../../src/compat/runtime-dto.js";
import {
  ThreadSessionCoordinator,
  type ThreadSessionOptions,
} from "../../src/web/thread-session-coordinator.js";
function snapshot(id: string): ThreadSnapshot {
  return {
    thread: {
      id,
      projectId: null,
      executorId: "e",
      executorKind: "host",
      executorRemote: false,
      executorLabel: "Host",
      workspacePath: "/workspace",
      title: id,
      parentThreadId: null,
      createdByAgent: false,
      pauseRequested: false,
      pauseReason: null,
      createdAt: "2026-01-01",
      state: "idle",
    },
    modelSelection: { modelId: "", adapterId: "", parameters: { options: {} } },
    contextUsage: null,
    records: [],
    executions: [],
    children: [],
    hasEarlierRecords: false,
    historyPageSize: 20,
    eventCursor: { journalId: "j", sequence: "0" },
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
describe("ThreadSessionCoordinator generations", () => {
  it("ignores a late snapshot after selection and generation change", async () => {
    let selected: string | null = "a";
    const pending = new Map<
      string,
      ReturnType<typeof deferred<ThreadSnapshot>>
    >();
    const state: { current: ThreadSnapshot | null } = { current: null };
    const installed: string[] = [];
    const options: ThreadSessionOptions = {
      selectedThreadId: () => selected,
      getSnapshot: () => state.current,
      updateSnapshot: (update) => {
        state.current = update(state.current);
      },
      fetchFull: (id) => {
        const item = deferred<ThreadSnapshot>();
        pending.set(id, item);
        return item.promise;
      },
      ready: (value) => installed.push(value.thread.id),
      error: () => {},
      retry: () => {},
      refreshing: () => {},
      schedule: () => () => {},
    };
    const coordinator = new ThreadSessionCoordinator(() => options);
    const first = coordinator.load("a");
    selected = "b";
    coordinator.invalidate();
    const second = coordinator.load("b");
    pending.get("a")!.resolve(snapshot("a"));
    pending.get("b")!.resolve(snapshot("b"));
    await Promise.all([first, second]);
    expect(installed).toEqual(["b"]);
    expect(state.current?.thread.id).toBe("b");
  });
});
