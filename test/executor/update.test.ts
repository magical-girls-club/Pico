import { expect, it } from "vitest";
import { ExecutorLedger } from "../../src/executor/ledger.js";
import { AgentUpdateCoordinator } from "../../src/executor/update.js";

it("persists update intent, verifies the new version, and releases its admission fence", async () => {
  const ledger = new ExecutorLedger(":memory:");
  let version = "1.0";
  const adapter = {
    currentVersion: async () => version,
    apply: async (_op: string, next: string) => {
      version = next;
    },
    rollback: async (_op: string, old: string) => {
      version = old;
    },
    restart: async () => undefined,
    observedVersion: async () => version,
  };
  const update = new AgentUpdateCoordinator(ledger.db, adapter, {
    acquire: (id) => ledger.fenceManagement(id),
    release: (id) => ledger.releaseManagement(id),
  });
  try {
    const result = await update.execute("update-1", "2.0", "config-1");
    expect(result.phase).toBe("succeeded");
    expect(version).toBe("2.0");
    expect(ledger.isDraining()).toBe(false);
    expect(update.get("update-1")).toEqual(result);
  } finally {
    ledger.close();
  }
});

it("rolls back and retains a recovery fence when the target version fails verification", async () => {
  const ledger = new ExecutorLedger(":memory:");
  let version = "1.0",
    rollbackDone = false;
  const adapter = {
    currentVersion: async () => version,
    apply: async (_op: string, next: string) => {
      version = next;
    },
    rollback: async (_op: string, old: string) => {
      version = old;
      rollbackDone = true;
    },
    restart: async () => undefined,
    observedVersion: async () => (rollbackDone ? version : "unexpected"),
  };
  const update = new AgentUpdateCoordinator(ledger.db, adapter, {
    acquire: (id) => ledger.fenceManagement(id),
    release: (id) => ledger.releaseManagement(id),
  });
  try {
    const result = await update.execute("update-2", "2.0", "config-1");
    expect(result.phase).toBe("rolled_back");
    expect(version).toBe("1.0");
    expect(ledger.isDraining()).toBe(false);
  } finally {
    ledger.close();
  }
});
