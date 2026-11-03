import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Persistence } from "../../src/contracts/persistence.js";
import type { Revision, ThreadId } from "../../src/contracts/common.js";
import { openPersistence } from "../../src/persistence/index.js";
import { ContextService } from "../../src/context/service.js";

const dirs: string[] = [];
const dbs: Persistence[] = [];
function testPersistence(): Persistence {
  const dir = mkdtempSync(join(tmpdir(), "pico-context-"));
  dirs.push(dir);
  const db = openPersistence({ path: join(dir, "runtime.sqlite") });
  dbs.push(db);
  return db;
}
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("persistent context", () => {
  it("keeps messages, complete tool rounds and branch roots in the current state", () => {
    const service = new ContextService(testPersistence());
    const threadId = "thread-test" as ThreadId;
    const owner = {
      moduleId: "runtime",
      entityType: "message",
      entityId: "m1",
    };
    service.appendMessage({
      threadId,
      message: {
        messageId: "m1",
        acceptedSeq: "1" as never,
        text: "hello",
        source: {
          owner,
          itemId: "m1",
          digest: { algorithm: "sha256", value: "a".repeat(64) },
        },
      },
    });
    const toolOwner = {
      moduleId: "test",
      entityType: "tool",
      entityId: "echo",
    };
    const call = {
      executionId: "e1",
      invocationId: "i1",
      batchId: "b1",
      callId: "c1",
      actor: { principalId: "agent", kind: "agent" as const },
      threadId,
      tool: {
        toolId: "echo",
        owner: toolOwner,
        name: "echo",
        description: "echo",
        inputSchema: { type: "object" },
        schema: {
          owner: toolOwner,
          schemaId: "echo/v1",
          revision: "1" as Revision,
          dialect: "json-schema",
          digest: { algorithm: "sha256" as const, value: "b".repeat(64) },
        },
        source: "runtime" as const,
        target: { kind: "runtime" as const, handlerId: "echo" },
        resultMaxBytes: 100,
        runWithinMs: 1000,
      },
      actualArguments: { value: "x" },
      inputDigest: { algorithm: "sha256" as const, value: "c".repeat(64) },
    };
    service.openRound({
      threadId,
      round: {
        roundId: "i1",
        invocationId: "i1",
        assistant: { text: "calling" },
        sources: [
          {
            owner: {
              moduleId: "model",
              entityType: "source",
              entityId: "original",
            },
            itemId: "source-1",
            digest: { algorithm: "sha256", value: "e".repeat(64) },
          },
        ],
        slots: [{ call }],
        closed: false,
      },
    });
    const openRound = service.readView({ threadId }).units[1]!;
    expect(openRound.sourceRefs).toHaveLength(2);
    expect(openRound.sourceRefs[0]?.digest.value).toBe(openRound.digest);
    expect(() => service.closeRound({ threadId, roundId: "i1" })).toThrow(
      "context.round_incomplete",
    );
    expect(() =>
      service.forkBranch({
        threadId,
        branchId: "branch-open",
        expectedRevision: service.readView({ threadId }).contextRevision,
      }),
    ).toThrow("context.checkpoint_open_round");
    service.setResult({
      threadId,
      roundId: "i1",
      executionId: "e1",
      outcome: {
        status: "completed",
        result: { value: { echo: "x" } },
        effectCertainty: "observed",
      },
    });
    const withResult = service.readView({ threadId }).units[1]!;
    expect(withResult.digest).not.toBe(openRound.digest);
    expect(withResult.sourceRefs[0]?.digest.value).toBe(withResult.digest);
    service.closeRound({ threadId, roundId: "i1" });
    const before = service.readView({ threadId });
    expect(before.units.map((x) => x.kind)).toEqual(["message", "model_round"]);
    expect((before.units[1]!.body as any).slots[0].outcome.status).toBe(
      "completed",
    );
    expect(before.units[1]!.sourceRefs[0]?.digest.value).toBe(
      before.units[1]!.digest,
    );
    service.forkBranch({
      threadId,
      branchId: "branch-new",
      throughUnitId: "m1",
      expectedRevision: before.contextRevision,
    });
    const fork = service.readView({ threadId });
    expect(fork.branchId).toBe("branch-new");
    expect(fork.units.map((x) => x.unitId)).toEqual(["m1"]);
  });

  it("forks large histories by reference and rebases a compacted prefix over later messages", () => {
    const persistence = testPersistence();
    const service = new ContextService(persistence);
    const threadId = "thread-large" as ThreadId;
    const source = (id: string) => ({
      owner: { moduleId: "runtime", entityType: "message", entityId: id },
      itemId: id,
      digest: { algorithm: "sha256" as const, value: "d".repeat(64) },
    });
    for (let i = 0; i < 300; i++) {
      const id = `m${i}`;
      service.appendMessage({
        threadId,
        message: {
          messageId: id,
          acceptedSeq: String(i + 1) as never,
          text: `message ${i}`,
          source: source(id),
        },
      });
    }
    const before = service.readView({ threadId });
    const owner = persistence.owner("context");
    const refsBefore = owner.list(`ref/${before.branchId}/${threadId}/`).length;
    expect(refsBefore).toBe(300);
    service.forkBranch({
      threadId,
      branchId: "large-fork",
      throughUnitId: "m199",
      expectedRevision: before.contextRevision,
    });
    expect(owner.list(`ref/large-fork/${threadId}/`)).toHaveLength(0);
    const page = service.unitPage({
      threadId,
      branchId: "large-fork",
      limit: 10,
    });
    expect(page.units.map((unit) => unit.unitId)).toEqual(
      Array.from({ length: 10 }, (_, i) => `m${190 + i}`),
    );

    const captured = service.readView({
      threadId: "thread-large",
      branchId: "large-fork",
    });
    service.appendMessage({
      threadId,
      message: {
        messageId: "late",
        acceptedSeq: "301" as never,
        text: "late message",
        source: source("late"),
      },
    });
    const selected = captured.units.slice(0, 3);
    expect(() =>
      service.replaceRange({
        threadId,
        branchId: "large-fork",
        unitIds: selected.map((unit) => unit.unitId),
        expectedDigests: selected.map((unit) => unit.digest),
        summary: {
          text: "bad evidence",
          evidence: {
            directInputs: [],
            transitiveSources: [],
            sourceUpperBound: "300",
            producerInvocationId: "compact-bad",
            formatRef: "summary/v1",
          },
          source: source("bad-summary"),
        },
      }),
    ).toThrow("context.summary_evidence_invalid");
    service.replaceRange({
      threadId,
      branchId: "large-fork",
      unitIds: selected.map((unit) => unit.unitId),
      expectedDigests: selected.map((unit) => unit.digest),
      summary: {
        text: "first three",
        evidence: {
          directInputs: selected.flatMap((unit) => unit.sourceRefs),
          transitiveSources: selected.flatMap((unit) => unit.sourceRefs),
          sourceUpperBound: "300",
          producerInvocationId: "compact-1",
          formatRef: "summary/v1",
        },
        source: source("summary"),
      },
    });
    const rebased = service.readView({ threadId, branchId: "large-fork" });
    expect(rebased.units[0]?.kind).toBe("summary");
    expect(rebased.units.at(-1)?.unitId).toBe("late");
    expect(rebased.units.some((unit) => unit.unitId === "late")).toBe(true);
    expect(service.readView({ threadId }).units.at(-1)?.unitId).toBe("late");
    expect(refsBefore).toBe(
      owner.list(`ref/${before.branchId}/${threadId}/`).length,
    );
  });

  it("restores a compacted range on the selected branch without changing its parent", () => {
    const service = new ContextService(testPersistence());
    const threadId = "thread-restore" as ThreadId;
    const source = (id: string) => ({
      owner: { moduleId: "runtime", entityType: "message", entityId: id },
      itemId: id,
      digest: {
        algorithm: "sha256" as const,
        value: id.padEnd(64, "0").slice(0, 64),
      },
    });
    for (let i = 0; i < 4; i++) {
      const id = `m${i}`;
      service.appendMessage({
        threadId,
        message: {
          messageId: id,
          acceptedSeq: String(i + 1) as never,
          text: id,
          source: source(id),
        },
      });
    }
    const parent = service.readView({ threadId });
    const parentBranchId = parent.branchId;
    const compacted = parent.units.slice(0, 2);
    service.replaceRange({
      threadId,
      branchId: parentBranchId,
      unitIds: compacted.map((unit) => unit.unitId),
      expectedDigests: compacted.map((unit) => unit.digest),
      summary: {
        text: "m0 and m1",
        evidence: {
          directInputs: compacted.flatMap((unit) => unit.sourceRefs),
          transitiveSources: compacted.flatMap((unit) => unit.sourceRefs),
          sourceUpperBound: "4",
          producerInvocationId: "compact-restore",
          formatRef: "summary/v1",
        },
        source: source("summary"),
      },
    });
    const summary = service.readView({ threadId });
    const summaryUnitId = summary.units[0]!.unitId;
    const forkRevision = service.forkBranch({
      threadId,
      branchId: "restore-child",
      throughUnitId: "m3",
      expectedRevision: summary.contextRevision,
    });
    const child = service.readView({ threadId });
    expect(child.units[0]?.unitId).toBe(summaryUnitId);
    expect(() =>
      service.restoreRange({
        threadId,
        branchId: child.branchId,
        summaryUnitId: "other-summary",
        expectedRevision: forkRevision,
      }),
    ).toThrow("context.summary_not_active");
    expect(() =>
      service.restoreRange({
        threadId,
        branchId: child.branchId,
        summaryUnitId,
        expectedRevision: "stale" as Revision,
      }),
    ).toThrow("context.revision_conflict");
    service.restoreRange({
      threadId,
      branchId: child.branchId,
      summaryUnitId,
      expectedRevision: child.contextRevision,
    });
    expect(
      service.readView({ threadId }).units.map((unit) => unit.unitId),
    ).toEqual(["m0", "m1", "m2", "m3"]);
    expect(
      service
        .readView({ threadId, branchId: parentBranchId })
        .units.map((unit) => unit.unitId),
    ).toEqual([summaryUnitId, "m2", "m3"]);
  });

  it("reads a compacted current head without touching hidden raw unit refs", () => {
    const persistence = testPersistence();
    const service = new ContextService(persistence);
    const threadId = "thread-hidden-scale" as ThreadId;
    const source = (id: string) => ({
      owner: { moduleId: "runtime", entityType: "message", entityId: id },
      itemId: id,
      digest: { algorithm: "sha256" as const, value: "f".repeat(64) },
    });
    service.readView({ threadId });
    const repo = (service as any).repo;
    persistence.transaction(() => {
      const metaRow = repo.get(`meta/${threadId}/`);
      const branchRow = repo.get(
        `branch/${threadId}/${metaRow.value.activeBranchId}`,
      );
      const branch = structuredClone(branchRow.value);
      for (let i = 0; i < 10_000; i++) {
        const id = `hidden-${i}`;
        const body = {
          messageId: id,
          acceptedSeq: String(i + 1),
          text: `message ${i}`,
        };
        const unit = {
          unitId: id,
          kind: "message",
          body,
          digest: JSON.stringify(body),
          sourceRefs: [source(id)],
        };
        repo.put(`unit/${threadId}/${id}`, { unit }, null);
        repo.put(
          `ref/${branch.branchId}/${threadId}/${String(i).padStart(12, "0")}`,
          id,
          null,
        );
        repo.put(
          `represented/compact-all/${threadId}/hidden-${i}`,
          { unitId: id },
          null,
        );
      }
      const summary = {
        unitId: "compact-all",
        kind: "summary",
        body: { text: "all old messages summarized" },
        digest: "summary-digest",
        sourceRefs: [
          {
            owner: {
              moduleId: "plugin",
              entityType: "summary",
              entityId: "compact-all",
            },
            itemId: "compact-all",
            digest: { algorithm: "sha256", value: "a".repeat(64) },
          },
        ],
      };
      repo.put(`unit/${threadId}/compact-all`, { unit: summary }, null);
      repo.put(
        `visible-node/${threadId}/summary-node`,
        { nodeId: "summary-node", unitId: "compact-all" },
        null,
      );
      repo.put(
        `overlay/${branch.branchId}/${threadId}/000000000000`,
        {
          at: 0,
          count: 10_000,
          summaryUnitId: "compact-all",
        },
        null,
      );
      branch.visibleHead = "summary-node";
      branch.visibleCount = 1;
      branch.localCount = 10_000;
      branch.revision = "1";
      repo.put(
        `branch/${threadId}/${branch.branchId}`,
        branch,
        branchRow.revision,
      );
      const meta = {
        ...metaRow.value,
        revision: "1",
        inboxWatermark: "10000",
      };
      repo.put(`meta/${threadId}/`, meta, metaRow.revision);
    });
    const repository = (service as any).repo;
    const originalGet = repository.get.bind(repository);
    let reads = 0;
    repository.get = ((...args: Parameters<typeof repository.get>) => {
      reads++;
      return originalGet(...args);
    }) as typeof repository.get;

    const current = service.readView({ threadId });
    expect(current.units.map((unit) => unit.kind)).toEqual(["summary"]);
    expect(reads).toBeLessThan(30);
    expect(
      service.unitMembership({
        threadId,
        branchId: current.branchId,
        unitIds: ["hidden-0", "hidden-9999", "missing"],
      }),
    ).toEqual({ "hidden-0": true, "hidden-9999": true, missing: false });
  });

  it("forks the complete visible head after compaction while sharing raw history", () => {
    const persistence = testPersistence();
    const service = new ContextService(persistence);
    const threadId = "thread-fork-compacted-head" as ThreadId;
    const source = (id: string) => ({
      owner: { moduleId: "runtime", entityType: "message", entityId: id },
      itemId: id,
      digest: { algorithm: "sha256" as const, value: "e".repeat(64) },
    });
    for (const [index, id] of ["old-a", "old-b", "recent"].entries())
      service.appendMessage({
        threadId,
        message: {
          messageId: id,
          acceptedSeq: String(index + 1) as never,
          text: id,
          source: source(id),
        },
      });
    const before = service.readView({ threadId });
    service.replaceRange({
      threadId,
      branchId: before.branchId,
      unitIds: before.units.slice(0, 2).map((unit) => unit.unitId),
      expectedDigests: before.units.slice(0, 2).map((unit) => unit.digest),
      summary: {
        text: "older context",
        evidence: {
          directInputs: before.units
            .slice(0, 2)
            .flatMap((unit) => unit.sourceRefs),
          transitiveSources: before.units
            .slice(0, 2)
            .flatMap((unit) => unit.sourceRefs),
          sourceUpperBound: "3",
          producerInvocationId: "fork-compacted-summary",
          formatRef: "summary/v1",
        },
        source: source("summary"),
      },
    });
    const compacted = service.readView({ threadId });
    expect(compacted.units.map((unit) => unit.kind)).toEqual([
      "summary",
      "message",
    ]);

    service.forkBranch({
      threadId,
      branchId: "fork-full-head",
      expectedRevision: compacted.contextRevision,
    });

    expect(service.readView({ threadId }).branchId).toBe("fork-full-head");
    expect(
      service.readView({ threadId }).units.map((unit) => unit.unitId),
    ).toEqual(compacted.units.map((unit) => unit.unitId));
    expect(
      persistence.owner("context").list(`ref/fork-full-head/${threadId}/`),
    ).toHaveLength(0);
  });

  it("forks through a compacted historical message without carrying its future summary", () => {
    const service = new ContextService(testPersistence());
    const threadId = "thread-hidden-fork" as ThreadId;
    const source = (id: string) => ({
      owner: { moduleId: "runtime", entityType: "message", entityId: id },
      itemId: id,
      digest: { algorithm: "sha256" as const, value: "9".repeat(64) },
    });
    for (const [index, id] of ["old-1", "old-2", "future"].entries())
      service.appendMessage({
        threadId,
        message: {
          messageId: id,
          acceptedSeq: String(index + 1) as never,
          text: id,
          source: source(id),
        },
      });
    const before = service.readView({ threadId });
    service.replaceRange({
      threadId,
      branchId: before.branchId,
      unitIds: before.units.slice(0, 2).map((unit) => unit.unitId),
      expectedDigests: before.units.slice(0, 2).map((unit) => unit.digest),
      summary: {
        text: "old pair",
        evidence: {
          directInputs: before.units
            .slice(0, 2)
            .flatMap((unit) => unit.sourceRefs),
          transitiveSources: before.units
            .slice(0, 2)
            .flatMap((unit) => unit.sourceRefs),
          sourceUpperBound: "3",
          producerInvocationId: "compact-old-pair",
          formatRef: "summary/v1",
        },
        source: source("summary-old-pair"),
      },
    });
    const compacted = service.readView({ threadId });
    expect(
      service.resolveUnitBoundary({
        threadId,
        branchId: compacted.branchId,
        unitId: "old-2",
      }).representedBy,
    ).toBe(compacted.units[0]?.unitId);
    service.forkBranch({
      threadId,
      branchId: "fork-at-old-2",
      throughUnitId: "old-2",
      expectedRevision: compacted.contextRevision,
    });
    expect(
      service.readView({ threadId }).units.map((unit) => unit.unitId),
    ).toEqual(["old-1", "old-2"]);
    expect(
      service.branchViews(threadId).find((branch) => branch.active)
        ?.parentBranchId,
    ).toBe(compacted.branchId);
  });
});
