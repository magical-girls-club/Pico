import { expect, it, vi } from "vitest";
import {
  NodeProcessRunner,
  PodmanAdapter,
  ProcessHostSupervisor,
  type ProcessRunner,
} from "../../src/environment/lifecycle.js";
import {
  LeaseCoordinator,
  SqliteLeasePersistence,
} from "../../src/environment/lease.js";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EnvironmentOperationJournal } from "../../src/environment/operations.js";
import { LocalEnvironmentLifecycle } from "../../src/environment/lifecycle.js";
import { ExecutorAgent } from "../../src/executor/agent.js";
import { executionIntentDigest } from "../../src/executor/codec.js";
import type {
  ExecutionIdentity,
  SubmitRequest,
} from "../../src/executor/contracts.js";
import { ExecutorClient } from "../../src/executor/client.js";
const key: any = {
  environmentId: "env",
  leaseId: "l",
  owner: { moduleId: "test", entityType: "env", entityId: "env" },
  source: "viewer",
};
it("bounds child process output and enforces a finite command deadline", async () => {
  const runner = new NodeProcessRunner(8, 1000);
  const output = await runner.run(process.execPath, [
    "-e",
    "process.stdout.write('123456789'); process.stderr.write('abcdefgh')",
  ]);
  expect(
    Buffer.byteLength(output.stdout) + Buffer.byteLength(output.stderr),
  ).toBeLessThanOrEqual(8);
  const shortDeadline = new NodeProcessRunner(64, 30);
  const timed = await shortDeadline.run(process.execPath, [
    "-e",
    "setInterval(()=>{},1000)",
  ]);
  expect(timed.code).toBe(124);
  expect(timed.stderr).toContain("command timed out");
});
it("Podman adapter exposes executable apply, version, restart and rollback commands through an injectable runner", async () => {
  const run = vi.fn(async (_c: string, args: string[]) => ({
    code: 0,
    stdout:
      args[0] === "inspect"
        ? "true"
        : args.includes("--version")
          ? "1.2.3"
          : "ok",
    stderr: "",
  }));
  const p = new PodmanAdapter(
    { run } as ProcessRunner,
    ["agent-update"],
    ["agent", "--version"],
  );
  expect(await p.inspect("c")).toBe(true);
  await p.stop("c");
  expect(run.mock.calls[1]![1]).toEqual(["stop", "--time", "30", "c"]);
  const updater = p.updater("c");
  await updater.apply("op", "2.0");
  expect(run.mock.calls[2]![1]).toEqual(["exec", "c", "agent-update", "2.0"]);
  await updater.restart();
  expect(run.mock.calls[3]![1]).toEqual(["restart", "--time", "30", "c"]);
  await updater.rollback("op", "1.2.3");
  expect(run.mock.calls[4]![1]).toEqual(["exec", "c", "agent-update", "1.2.3"]);
  expect(await updater.currentVersion()).toBe("1.2.3");
});
it("lease generations prevent stale renew and release from reviving activity", () => {
  let now = 0;
  const c = new LeaseCoordinator(60, () => now);
  const first = c.acquire(key);
  now = 70;
  const second = c.acquire(key);
  expect(BigInt(second.revision.generation)).toBeGreaterThan(
    BigInt(first.revision.generation),
  );
  expect(() => c.renew(key, first.revision.generation, "2")).toThrow(
    "lease_expired",
  );
  expect(c.active("env")).toHaveLength(1);
});
it("persists viewer and plugin leases across coordinator restart in the Agent ledger", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pico-leases-"));
  const path = join(dir, "leases.sqlite");
  try {
    let db = new DatabaseSync(path);
    let repo = new SqliteLeasePersistence(db),
      first = new LeaseCoordinator(60000, Date.now, repo);
    const acquired = first.acquire(key);
    db.close();
    db = new DatabaseSync(path);
    repo = new SqliteLeasePersistence(db);
    const resumed = new LeaseCoordinator(60000, Date.now, repo);
    expect(resumed.observe(key)?.revision).toEqual(acquired.revision);
    expect(resumed.active("env")).toHaveLength(1);
    const plugin = {
      ...key,
      leaseId: "plugin-lease",
      source: "plugin" as const,
    };
    expect(resumed.acquire(plugin).state).toBe("held");
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
it("journals update operations and executes rollback when the new version cannot be observed", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pico-update-"));
  const journal = new EnvironmentOperationJournal(join(dir, "ops.sqlite"));
  let version = "1.0",
    draining = false;
  const adapter = {
    currentVersion: async () => version,
    apply: async (_op: string, target: string) => {
      version = target;
    },
    rollback: async (_op: string, previous: string) => {
      version = previous;
    },
    restart: async () => undefined,
    observedVersion: async () => version,
  };
  const client: any = {
    info: async () => ({}),
    lease: async (input: any) => {
      draining = input.action === "drain";
      return { draining };
    },
  };
  const ref = {
    environmentId: "env" as any,
    configurationRevision: "7" as any,
  };
  const lifecycle = new LocalEnvironmentLifecycle({
    kind: "host",
    clientFactory: () => client,
    journal,
    updater: adapter,
    updateReadyWithinMs: 10,
  });
  try {
    const done = await lifecycle.update("update-op", ref, "7", "2.0");
    expect(done.phase).toBe("succeeded");
    expect(version).toBe("2.0");
    expect(draining).toBe(false);
    let rollbackDone = false;
    const failureAdapter = {
      ...adapter,
      rollback: async (_op: string, previous: string) => {
        version = previous;
        rollbackDone = true;
      },
      observedVersion: async () => (rollbackDone ? version : "wrong"),
    };
    const failing = new LocalEnvironmentLifecycle({
      kind: "host",
      clientFactory: () => client,
      journal,
      updater: failureAdapter,
      updateReadyWithinMs: 10,
    });
    await expect(
      failing.update("update-rollback", ref, "7", "3.0"),
    ).rejects.toThrow("version_unverified");
    expect(journal.get("update-rollback")?.phase).toBe("rolled_back");
    expect(version).toBe("2.0");
  } finally {
    journal.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("resumes only a completed idle fence and accepts work through two stop/wake cycles", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pico-idle-cycle-"));
  const agent = new ExecutorAgent({
    ledgerPath: join(dir, "agent.sqlite"),
    workspaceRoot: dir,
    filesystemMode: "scoped",
  });
  const journal = new EnvironmentOperationJournal(
    join(dir, "operations.sqlite"),
  );
  const ref = {
    environmentId: "env" as any,
    configurationRevision: "1" as any,
  };
  let online = true;
  const client: any = {
    info: async () => {
      if (!online) throw new Error("offline");
      return agent.handshake();
    },
    shutdown: async () => {
      online = false;
      return { accepted: true };
    },
    lease: async (input: any) => {
      if (input.action === "drain")
        return agent.ledger.fenceManagement(input.operationId, input.reason);
      if (input.action === "resume")
        return agent.ledger.releaseManagement(input.operationId);
      return {
        draining: agent.ledger.isDraining(),
        managementOperationId: agent.ledger.managementOperationId(),
        managementReason: agent.ledger.managementReason(),
      };
    },
    submit: (request: SubmitRequest) => agent.submit(request),
  };
  const host: any = {
    client,
    observe: async () => online,
    start: async () => {
      online = true;
    },
    stop: async () => {
      online = false;
    },
  };
  const lifecycle = new LocalEnvironmentLifecycle({
    kind: "host",
    clientFactory: () => client,
    host,
    journal,
  });
  const runtimeAuthority = {
    installationId: "runtime-install",
    recoveryEpoch: "runtime-epoch",
  };
  try {
    await agent.ready;
    for (let cycle = 0; cycle < 2; cycle++) {
      const operationId = `idle-cycle-${cycle}`;
      journal.accept({ operationId, environment: ref, kind: "stop" });
      await lifecycle.stop(ref, { operationId, reason: "idle" });
      const access = await lifecycle.ensureAvailable({
        ...ref,
        configurationRevision: "2" as any,
      });
      expect(access.client).toBe(client);
      expect(agent.ledger.isDraining()).toBe(false);
      const binding = agent.ledger.openProducer(
        `producer-${cycle}`,
        runtimeAuthority,
      );
      const identity: ExecutionIdentity = {
        authority: agent.ledger.authority,
        producerSlot: binding.producerSlot,
        producerEpoch: binding.producerEpoch,
        submissionSeq: binding.nextSubmissionSeq,
      };
      const intent = {
        operationId: `work-${cycle}`,
        identity,
        executionId: `execution-${cycle}`,
        tool: "search_files",
        schemaId: "search_files.v1",
        workspace: {
          authority: agent.ledger.authority,
          workspaceId: "workspace",
          configurationRevision: "1",
          location: {
            pathFlavor:
              process.platform === "win32"
                ? ("windows" as const)
                : ("posix" as const),
            rootPath: dir,
          },
          filesystemMode: "scoped" as const,
          relativeWorkingDirectory: ".",
        },
        actualArguments: { pattern: "absent" },
        limits: {
          startWithinMs: 5000,
          runWithinMs: 5000,
          semanticResultMaxBytes: "65536",
          diagnosticOutputMaxBytes: "65536",
        },
      };
      const request: SubmitRequest = {
        ...intent,
        inputDigest: executionIntentDigest(intent),
      };
      await expect(access.client.submit(request)).resolves.toMatchObject({
        status: "pending",
      });
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const receipt = agent.ledger.query(identity)?.receipt;
        if (
          receipt &&
          receipt.status !== "pending" &&
          receipt.status !== "running"
        )
          break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(agent.ledger.query(identity)?.receipt.status).toBe("completed");
      await access.release();
    }
  } finally {
    await agent.close();
    journal.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("does not resume update fences or a stop whose journal is not terminal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pico-fence-safety-"));
  const journal = new EnvironmentOperationJournal(
    join(dir, "operations.sqlite"),
  );
  const ref = {
    environmentId: "env" as any,
    configurationRevision: "1" as any,
  };
  let reason = "update",
    operationId = "update-op",
    resumed = false;
  const client: any = {
    info: async () => ({ protocol: { name: "pico.executor", major: 1 } }),
    lease: async (input: any) =>
      input.action === "resume"
        ? ((resumed = true), { draining: false })
        : {
            draining: true,
            managementOperationId: operationId,
            managementReason: reason,
          },
  };
  const host: any = {
    observe: async () => false,
    start: async () => undefined,
    stop: async () => undefined,
  };
  const lifecycle = new LocalEnvironmentLifecycle({
    kind: "host",
    clientFactory: () => client,
    host,
    journal,
  });
  try {
    await expect(lifecycle.ensureAvailable(ref)).rejects.toThrow(
      "environment.management_busy",
    );
    expect(resumed).toBe(false);
    operationId = "stop-in-progress";
    reason = "idle";
    journal.accept({ operationId, environment: ref, kind: "stop" });
    journal.advance(operationId, "draining");
    await expect(lifecycle.ensureAvailable(ref)).rejects.toThrow(
      "environment.management_busy",
    );
    expect(resumed).toBe(false);
  } finally {
    journal.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("reports the live handshake during observation without starting a stopped host", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pico-observe-"));
  const journal = new EnvironmentOperationJournal(
    join(dir, "operations.sqlite"),
  );
  const ref = {
    environmentId: "env" as any,
    configurationRevision: "1" as any,
  };
  let starts = 0;
  const client: any = {
    info: async () => ({
      agentVersion: "0.3.0-rewrite+abc",
      protocol: { name: "pico.executor", major: 1 },
      authority: {},
      capabilities: [],
    }),
  };
  const host: any = {
    observe: async () => false,
    start: async () => {
      starts++;
    },
    stop: async () => undefined,
  };
  const lifecycle = new LocalEnvironmentLifecycle({
    kind: "host",
    clientFactory: () => client,
    host,
    journal,
    updater: {} as any,
  });
  try {
    await expect(lifecycle.observe(ref)).resolves.toMatchObject({
      availability: "available",
      agentVersion: "0.3.0-rewrite+abc",
      protocolCompatible: true,
      updateSupported: true,
    });
    expect(starts).toBe(0);
  } finally {
    journal.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("does not adopt a responding foreign service as the managed Host Agent", async () => {
  const fetcher = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          protocol: { name: "pico.executor", major: 1 },
          authority: { executorInstallationId: "foreign-agent" },
          agentVersion: "foreign",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
  );
  const client = new ExecutorClient(
    "http://127.0.0.1:8787",
    undefined,
    fetcher as any,
  );
  const supervisor = new ProcessHostSupervisor(
    client,
    process.execPath,
    [],
    process.cwd(),
    process.env,
    100,
    "expected-agent",
  );
  expect(await supervisor.observe()).toBe(false);
  expect(fetcher).toHaveBeenCalledTimes(1);
});
