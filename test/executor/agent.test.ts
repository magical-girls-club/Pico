import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ExecutorAgent } from "../../src/executor/agent.js";
import { ExecutorLedger } from "../../src/executor/ledger.js";
import { executionIntentDigest } from "../../src/executor/codec.js";
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((x) => rm(x, { recursive: true, force: true })),
  );
});
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), "pico-agent-"));
  dirs.push(dir);
  const agent = new ExecutorAgent({
    ledgerPath: join(dir, "agent.sqlite"),
    workspaceRoot: dir,
    filesystemMode: "host",
  });
  const authority = {
    installationId: "runtime-install",
    recoveryEpoch: "epoch-a",
  };
  const binding = agent.ledger.openProducer("op-register", authority);
  return { dir, agent, binding };
}
it("holds an exclusive owner lock for a durable ledger", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pico-agent-owner-lock-"));
  dirs.push(dir);
  const options = {
    ledgerPath: join(dir, "agent.sqlite"),
    workspaceRoot: dir,
    filesystemMode: "host" as const,
  };
  const first = new ExecutorAgent(options);
  await first.ready;
  expect(() => new ExecutorAgent(options)).toThrow(/owns this state directory/);
  await first.close();

  const reopened = new ExecutorAgent(options);
  await reopened.ready;
  await reopened.close();
});
it("releases the ledger owner lock when database construction fails", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pico-agent-owner-lock-failure-"));
  dirs.push(dir);
  expect(() => new ExecutorLedger(dir)).toThrow();
  expect(existsSync(`${dir}.owner.lock`)).toBe(false);
});
it("durably accepts once, runs, exposes byte output and keeps terminal fixed across ACK", async () => {
  const { agent, binding } = await setup();
  const info = agent.handshake();
  const identity = {
    authority: info.authority,
    producerSlot: binding.producerSlot,
    producerEpoch: binding.producerEpoch,
    submissionSeq: "0",
  };
  const workspace = {
    authority: info.authority,
    workspaceId: "w",
    configurationRevision: "1",
    location: { pathFlavor: "posix" as const, rootPath: process.cwd() },
    filesystemMode: "host" as const,
    relativeWorkingDirectory: ".",
  };
  const intent = {
    operationId: "op-1",
    identity,
    executionId: "e-1",
    tool: "shell",
    schemaId: "shell.v1",
    workspace,
    actualArguments: { command: "printf hello" },
    limits: {
      startWithinMs: 5000,
      runWithinMs: 5000,
      semanticResultMaxBytes: "100000",
      diagnosticOutputMaxBytes: "10000",
    },
  };
  const req = { ...intent, inputDigest: executionIntentDigest(intent) };
  const accepted = await agent.submit(req);
  expect(accepted.status).toBe("pending");
  expect(agent.query(identity)?.receipt.status).toBe("running");
  let view: any;
  for (let n = 0; n < 50; n++) {
    view = agent.query(identity);
    if (view.receipt.terminal) break;
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(view.receipt.status, JSON.stringify(view)).toBe("completed");
  const page = agent.ledger.readOutput(identity, "stdout", 0, 100);
  expect(Buffer.from(page.chunks[0]!.data, "base64").toString()).toBe("hello");
  const executionKey = agent.ledger.key(identity);
  const storedReceipt = agent.ledger.db
    .prepare("SELECT receipt FROM executions WHERE key=?")
    .get(executionKey) as { receipt: string };
  const distinctStream = JSON.parse(storedReceipt.receipt);
  distinctStream.outputStreams[0].streamId = "process-stdout";
  agent.ledger.db
    .prepare("UPDATE executions SET receipt=? WHERE key=?")
    .run(JSON.stringify(distinctStream), executionKey);
  const distinctPage = agent.ledger.readOutput(
    identity,
    "process-stdout",
    0,
    100,
  );
  expect(distinctPage.streamId).toBe("process-stdout");
  expect(Buffer.from(distinctPage.chunks[0]!.data, "base64").toString()).toBe(
    "hello",
  );
  expect(
    agent.ledger.readOutput(identity, "stdout", 0, 100).gap?.reasonCode,
  ).toBe("executor.output_not_found");
  const terminal = view.receipt.terminal;
  agent.ledger.acknowledge(identity, terminal);
  view = agent.query(identity);
  expect(view.receipt.terminal).toEqual(terminal);
  expect(view.receipt.ackState).toBe("acknowledged");
  const expired = agent.ledger.readOutput(identity, "process-stdout", 0, 100);
  expect(expired.gap?.reasonCode).toBe("executor.output_expired");
  const duplicate = await agent.submit(req);
  expect(duplicate.ackState).toBe("acknowledged");
  await agent.close();
});
it("rejects gaps and does not let observation start pending work", async () => {
  const { agent, binding } = await setup();
  const info = agent.handshake(),
    identity = {
      authority: info.authority,
      producerSlot: binding.producerSlot,
      producerEpoch: binding.producerEpoch,
      submissionSeq: "1",
    };
  const workspace = {
    authority: info.authority,
    workspaceId: "w",
    configurationRevision: "1",
    location: { pathFlavor: "posix" as const, rootPath: process.cwd() },
    filesystemMode: "host" as const,
    relativeWorkingDirectory: ".",
  };
  const intent: any = {
    operationId: "op-gap",
    identity,
    executionId: "e",
    tool: "shell",
    schemaId: "shell.v1",
    workspace,
    actualArguments: { command: "true" },
    limits: {
      startWithinMs: 5000,
      runWithinMs: 5000,
      semanticResultMaxBytes: "1000",
      diagnosticOutputMaxBytes: "1000",
    },
  };
  const req = { ...intent, inputDigest: executionIntentDigest(intent) };
  await expect(agent.submit(req)).rejects.toThrow("sequence_gap");
  await agent.close();
});
it("unaccepted cancellation fills its sequence and prevents later submission", async () => {
  const { agent, binding } = await setup();
  const info = agent.handshake(),
    identity = {
      authority: info.authority,
      producerSlot: binding.producerSlot,
      producerEpoch: binding.producerEpoch,
      submissionSeq: "0",
    };
  const workspace = {
    authority: info.authority,
    workspaceId: "w",
    configurationRevision: "1",
    location: { pathFlavor: "posix" as const, rootPath: process.cwd() },
    filesystemMode: "host" as const,
    relativeWorkingDirectory: ".",
  };
  const intent = {
    operationId: "op-cancelled",
    identity,
    executionId: "cancelled-execution",
    tool: "shell",
    schemaId: "shell.v1",
    workspace,
    actualArguments: { command: "touch should-not-run" },
    limits: {
      startWithinMs: 5000,
      runWithinMs: 5000,
      semanticResultMaxBytes: "1000",
      diagnosticOutputMaxBytes: "1000",
    },
  };
  const inputDigest = executionIntentDigest(intent);
  const cancelled = agent.cancel(
    identity,
    inputDigest.value,
    "caller_cancelled",
  );
  expect(cancelled?.status).toBe("interrupted");
  const submitted = await agent.submit({ ...intent, inputDigest });
  expect(submitted.status).toBe("interrupted");
  expect(submitted.terminal).toBeDefined();
  await agent.close();
});
it("keeps authority across ordinary restart and fails an unclaimed pending item without rescheduling", async () => {
  const { dir, agent, binding } = await setup();
  const info = agent.handshake(),
    identity = {
      authority: info.authority,
      producerSlot: binding.producerSlot,
      producerEpoch: binding.producerEpoch,
      submissionSeq: "0",
    };
  const workspace = {
    authority: info.authority,
    workspaceId: "w",
    configurationRevision: "1",
    location: { pathFlavor: "posix" as const, rootPath: process.cwd() },
    filesystemMode: "host" as const,
    relativeWorkingDirectory: ".",
  };
  const intent = {
    operationId: "op-pending",
    identity,
    executionId: "never-started",
    tool: "shell",
    schemaId: "shell.v1",
    workspace,
    actualArguments: { command: "touch should-not-run" },
    limits: {
      startWithinMs: 5000,
      runWithinMs: 5000,
      semanticResultMaxBytes: "1000",
      diagnosticOutputMaxBytes: "1000",
    },
  };
  agent.ledger.submit({
    ...intent,
    inputDigest: executionIntentDigest(intent),
  });
  expect(agent.query(identity)?.receipt.status).toBe("pending");
  await agent.close();
  const restarted = new ExecutorAgent({
    ledgerPath: join(dir, "agent.sqlite"),
    workspaceRoot: dir,
    filesystemMode: "host",
  });
  expect(restarted.handshake().authority).toEqual(info.authority);
  expect(restarted.query(identity)?.receipt.error?.code).toBe(
    "executor.start_window_unverifiable",
  );
  expect(restarted.query(identity)?.receipt.status).toBe("failed");
  await restarted.close();
});
it.skipIf(process.platform !== "linux")(
  "verifies and kills the original process tree after a ledger crash, then resolves the receipt as unknown",
  async () => {
    const { dir, agent, binding } = await setup();
    const info = agent.handshake(),
      identity = {
        authority: info.authority,
        producerSlot: binding.producerSlot,
        producerEpoch: binding.producerEpoch,
        submissionSeq: "0",
      };
    const workspace = {
      authority: info.authority,
      workspaceId: "w",
      configurationRevision: "1",
      location: { pathFlavor: "posix" as const, rootPath: dir },
      filesystemMode: "host" as const,
      relativeWorkingDirectory: ".",
    };
    const intent = {
      operationId: "op-crash",
      identity,
      executionId: "crashed-process",
      tool: "shell",
      schemaId: "shell.v1",
      workspace,
      actualArguments: { command: "sleep 30" },
      limits: {
        startWithinMs: 5000,
        runWithinMs: 60000,
        semanticResultMaxBytes: "1000",
        diagnosticOutputMaxBytes: "1000",
      },
    };
    await agent.submit({
      ...intent,
      inputDigest: executionIntentDigest(intent),
    });
    let proof;
    for (let i = 0; i < 100; i++) {
      proof = agent.ledger.processProof(identity);
      if (proof) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(proof).toBeDefined();
    clearInterval((agent as any).leaseTimer);
    (agent as any).closed = true;
    agent.ledger.close();
    const restarted = new ExecutorAgent({
      ledgerPath: join(dir, "agent.sqlite"),
      workspaceRoot: dir,
      filesystemMode: "host",
    });
    try {
      await restarted.ready;
      const receipt = restarted.query(identity)?.receipt;
      expect(restarted.handshake().recoveryRequired).toBe(false);
      expect(receipt?.status).toBe("interrupted");
      expect(receipt?.effectCertainty).toBe("unknown");
      expect(receipt?.terminal?.terminalDigest.value).toBeTruthy();
    } finally {
      await restarted.close();
    }
  },
);
it("fences a producer idempotently and only opens a recovery identity with that fence receipt", async () => {
  const { agent, binding } = await setup();
  const next = { installationId: "runtime-install", recoveryEpoch: "epoch-b" };
  await expect(
    Promise.resolve().then(() =>
      agent.ledger.openProducer("register-epoch-b", next),
    ),
  ).rejects.toThrow("producer_already_open");
  const fenced = agent.ledger.fenceProducer(
    "fence-op",
    binding.producerSlot,
    binding.producerEpoch,
    next,
    "database_restore",
  );
  expect(
    agent.ledger.fenceProducer(
      "fence-op",
      binding.producerSlot,
      binding.producerEpoch,
      next,
      "database_restore",
    ),
  ).toEqual(fenced);
  const reopened = agent.ledger.openProducer(
    "register-epoch-b",
    next,
    fenced.fenceReceipt,
  );
  expect(reopened.runtimeAuthority).toEqual(next);
  expect(reopened.state).toBe("open");
  await agent.close();
});
it("reuses a producer slot only after its current epoch has no outstanding receipts", async () => {
  const { agent, binding } = await setup();
  const retired = agent.ledger.retireProducer(
    "retire-op",
    binding.producerSlot,
    binding.producerEpoch,
  );
  expect(retired.producerSlot).toBe(binding.producerSlot);
  expect(BigInt(retired.producerEpoch)).toBe(
    BigInt(binding.producerEpoch) + 1n,
  );
  expect(retired.nextSubmissionSeq).toBe("0");
  await agent.close();
});
it("holds an exclusive durable management fence for one operation at a time", async () => {
  const { agent } = await setup();
  expect(agent.ledger.fenceManagement("update-a")).toEqual({
    draining: true,
    operationId: "update-a",
    reason: "management",
  });
  expect(agent.ledger.fenceManagement("update-a")).toEqual({
    draining: true,
    operationId: "update-a",
    reason: "management",
  });
  expect(() => agent.ledger.fenceManagement("update-b")).toThrow(
    "management_fence_conflict",
  );
  expect(() => agent.ledger.releaseManagement("update-b")).toThrow(
    "management_fence_conflict",
  );
  expect(agent.ledger.releaseManagement("update-a")).toEqual({
    draining: false,
    operationId: "update-a",
  });
  await agent.close();
});
it("accepts self-shutdown only for the active terminal management fence", async () => {
  const { agent } = await setup();
  await expect(agent.requestShutdown("missing-fence")).rejects.toThrow(
    "shutdown_requires_management_fence",
  );
  agent.ledger.fenceManagement("shutdown-op", "stop");
  await expect(agent.requestShutdown("other-op")).rejects.toThrow(
    "shutdown_requires_management_fence",
  );
  await expect(agent.requestShutdown("shutdown-op")).resolves.toMatchObject({
    accepted: true,
    operationId: "shutdown-op",
    reason: "stop",
  });
  await agent.close();
});
it("allows explicit management with viewer leases but requires zero leases for idle drain", async () => {
  const { agent } = await setup();
  agent.ledger.db
    .prepare(
      "INSERT INTO leases(environmentId,leaseId,owner,source,generation,renewalSeq,expiresAt,state) VALUES(?,?,?,?,?,?,?,?)",
    )
    .run(
      "env",
      "viewer",
      JSON.stringify({ moduleId: "test", entityType: "env", entityId: "env" }),
      "viewer",
      "1",
      "0",
      Date.now() + 60000,
      "held",
    );
  expect(() => agent.ledger.fenceManagement("idle-op", "idle")).toThrow(
    "drain_leases_busy",
  );
  expect(agent.ledger.fenceManagement("explicit-op", "update").reason).toBe(
    "update",
  );
  expect(agent.ledger.releaseManagement("explicit-op").draining).toBe(false);
  agent.ledger.db.prepare("DELETE FROM leases WHERE leaseId=?").run("viewer");
  expect(agent.ledger.fenceManagement("idle-op", "idle").reason).toBe("idle");
  await agent.ledger.releaseManagement("idle-op");
  await agent.close();
});
it("downloads only regular files whose real path remains inside the requested workspace", async () => {
  const { dir, agent } = await setup();
  const workspace = join(dir, "workspace");
  await (await import("node:fs/promises")).mkdir(workspace);
  await (
    await import("node:fs/promises")
  ).writeFile(join(workspace, "note.txt"), "private bytes");
  await (
    await import("node:fs/promises")
  ).symlink(join(dir, "outside.txt"), join(workspace, "escape.txt"));
  await (
    await import("node:fs/promises")
  ).writeFile(join(dir, "outside.txt"), "outside secret");
  const target = {
    authority: agent.handshake().authority,
    workspaceId: "w",
    configurationRevision: "1",
    location: { pathFlavor: "posix" as const, rootPath: workspace },
    filesystemMode: "host" as const,
    relativeWorkingDirectory: ".",
  };
  try {
    const result = await agent.readWorkspaceFile(target, "note.txt");
    expect(Buffer.from(result.base64, "base64").toString()).toBe(
      "private bytes",
    );
    expect(result.mimeType).toBe("text/plain");
    await expect(
      agent.readWorkspaceFile(target, "../outside.txt"),
    ).rejects.toThrow("workspace_path_escape");
    await expect(agent.readWorkspaceFile(target, "escape.txt")).rejects.toThrow(
      "workspace_path_escape",
    );
    const audit = agent.ledger.db
      .prepare(
        "SELECT payload FROM audit WHERE eventType='workspace.file_read'",
      )
      .get() as any;
    expect(audit.payload).not.toContain("private bytes");
  } finally {
    await agent.close();
  }
});
