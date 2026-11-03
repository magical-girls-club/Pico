import { expect, it, vi } from "vitest";
import { SQLitePersistence } from "../../src/persistence/index.js";
import { digestJson, sha256 } from "../../src/codec/digest.js";
import { ExecutorToolTransport } from "../../src/executor/transport.js";
import type {
  ExecutionReceipt,
  ProducerBinding,
  SubmitRequest,
} from "../../src/executor/contracts.js";
import type { FixedToolCall } from "../../src/contracts/tool.js";
import { RUNTIME_DETACH } from "../../src/contracts/tool.js";

it("commits raw terminal receipt and strong output evidence before ACK, then replays it after restart", async () => {
  const persistence = new SQLitePersistence(":memory:");
  const authority = {
    executorInstallationId: "agent-1",
    recoveryEpoch: "epoch-1",
  };
  const bytes = new TextEncoder().encode("raw");
  const call: FixedToolCall = {
    executionId: "execution-1",
    invocationId: "invocation-1",
    batchId: "batch-1",
    callId: "call-1",
    actor: { principalId: "user", kind: "user" },
    threadId: "thread-1" as any,
    tool: {
      toolId: "executor.shell",
      owner: { moduleId: "runtime", entityType: "tool", entityId: "shell" },
      name: "read_image",
      description: "read image",
      inputSchema: {},
      schema: {
        owner: { moduleId: "runtime", entityType: "tool", entityId: "shell" },
        schemaId: "read_image.v1",
        revision: "1" as any,
        dialect: "draft07",
        digest: digestJson({}),
      },
      source: "executor",
      target: { kind: "executor", name: "read_image" },
      resultMaxBytes: 10000,
      runWithinMs: 5000,
    },
    actualArguments: { command: "printf raw" },
    inputDigest: digestJson({ command: "printf raw" }),
  };
  const receipt: ExecutionReceipt = {
    identity: {
      authority,
      producerSlot: "slot-1",
      producerEpoch: "1",
      submissionSeq: "0",
    },
    executionId: call.executionId,
    inputDigest: digestJson({ immutable: true }),
    receiptRevision: "3",
    status: "completed",
    effectCertainty: "observed",
    result: {
      kind: "available",
      outcome: {
        status: "completed",
        result: {
          value: {
            kind: "pico.multimodal-tool-result",
            version: 1,
            text: "Image: sample.png",
            images: [
              {
                type: "image",
                mimeType: "image/png",
                name: "sample.png",
                data: Buffer.from("raw").toString("base64"),
              },
            ],
          },
        },
        effectCertainty: "observed",
      },
    },
    outputStreams: [
      {
        streamId: "stdout",
        channel: "stdout",
        unit: "byte",
        durableEnd: "3",
        complete: true,
      },
    ],
    ackState: "unacknowledged",
    terminal: { terminalRevision: "3", terminalDigest: digestJson({}) },
  };
  const binding: ProducerBinding = {
    authority,
    producerSlot: "slot-1",
    producerEpoch: "1",
    nextSubmissionSeq: "0",
    state: "open",
    runtimeAuthority: {
      installationId: "runtime-1",
      recoveryEpoch: "root-epoch",
    },
  };
  let request: SubmitRequest | undefined,
    ackCount = 0;
  const fake: any = {
    info: async () => ({ authority }),
    register: async () => binding,
    submit: async (value: SubmitRequest) => {
      request = value;
      return {
        ...receipt,
        inputDigest: value.inputDigest,
        identity: value.identity,
      };
    },
    query: async () => {
      const observed = {
        ...receipt,
        inputDigest: request!.inputDigest,
        identity: request!.identity,
      };
      observed.terminal = {
        terminalRevision: "3",
        terminalDigest: digestJson({
          identity: observed.identity,
          executionId: observed.executionId,
          status: observed.status,
          effectCertainty: observed.effectCertainty,
          result: observed.result,
        }),
      };
      return { kind: "found", value: { receipt: observed } };
    },
    output: async () => ({
      streamId: "stdout",
      offset: "0",
      end: "3",
      chunks: [
        {
          offset: "0",
          data: Buffer.from(bytes).toString("base64"),
          digest: sha256(bytes),
        },
      ],
    }),
    acknowledge: async () => {
      expect(activeScopes).toBe(1);
      ackCount++;
      const stored = persistence
        .owner("executor.transport")
        .get<any>("intent:execution-1")?.value;
      expect(stored?.outcome.status).toBe("completed");
      expect(stored?.remoteReceipt.terminal.terminalRevision).toBe("3");
      expect(stored?.remoteReceipt.terminal.terminalDigest.value).toBe(
        digestJson({
          identity: stored.remoteReceipt.identity,
          executionId: stored.remoteReceipt.executionId,
          status: stored.remoteReceipt.status,
          effectCertainty: stored.remoteReceipt.effectCertainty,
          result: stored.remoteReceipt.result,
        }).value,
      );
      expect(stored?.remoteEvidence.outputStreams[0].content).toBeDefined();
      expect(stored?.remoteEvidence.semanticContent).toBeDefined();
      expect(stored?.outcome.result.value.kind).toBe(
        "pico.multimodal-tool-result",
      );
      expect(stored?.outcome.result.value.images[0].content).toBeDefined();
      expect(stored?.outcome.result.value.images[0].data).toBeUndefined();
      expect(
        Buffer.from(
          persistence.content.read(stored.remoteEvidence.semanticContent, {
            moduleId: "runtime",
            entityType: "thread",
            entityId: call.threadId,
          }),
        ).toString(),
      ).toBe("raw");
      expect(
        Buffer.from(
          persistence.content.read(
            stored.remoteEvidence.outputStreams[0].content,
            {
              moduleId: "executor",
              entityType: "transport",
              entityId: "remote-executions",
            },
          ),
        ).toString(),
      ).toBe("raw");
      if (ackCount === 1) throw new Error("temporary ack disconnect");
      return { ackState: "acknowledged" };
    },
    cancel: vi.fn(),
  };
  let activeScopes = 0;
  const scopeCalls: string[] = [];
  let clientCalls = 0;
  const transport = new ExecutorToolTransport({
    clientFor: () => {
      clientCalls++;
      return fake;
    },
    withClient: async (_call, purpose, action) => {
      scopeCalls.push(purpose);
      activeScopes++;
      try {
        return await action(fake);
      } finally {
        activeScopes--;
      }
    },
    workspace: {
      resolve: async () => ({
        authority,
        workspaceId: "workspace",
        configurationRevision: "1",
        location: { pathFlavor: "posix", rootPath: "/tmp" },
        filesystemMode: "host",
        relativeWorkingDirectory: ".",
      }),
    },
    persistence,
    runtimeAuthority: {
      installationId: "runtime-1",
      recoveryEpoch: "root-epoch",
    },
    pollIntervalMs: 1,
  });
  try {
    const detachedBeforeWake = new AbortController();
    detachedBeforeWake.abort(RUNTIME_DETACH);
    const detachedOutcome = await transport.execute(
      call,
      detachedBeforeWake.signal,
    );
    expect(detachedOutcome.effectCertainty).toBe("unknown");
    expect(clientCalls).toBe(0);
    const outcome = await transport.execute(call, new AbortController().signal);
    expect(outcome.status).toBe("completed");
    expect(activeScopes).toBe(0);
    expect(scopeCalls).toEqual(["execute"]);
    expect(
      persistence.owner("executor.transport").get<any>("intent:execution-1")
        ?.value.ackPending,
    ).toBe(true);
    expect(await transport.retryPendingAcks()).toBe(1);
    expect(scopeCalls).toEqual(["execute", "ack"]);
    expect(
      persistence.owner("executor.transport").get<any>("intent:execution-1")
        ?.value.ackPending,
    ).toBe(false);
    expect(
      (await transport.recover(call, new AbortController().signal)).certainty,
    ).toBe("known");
  } finally {
    transport.close();
    persistence.close();
  }
});

it("detaches an observation without cancelling the executor and reconciles the same terminal once", async () => {
  const persistence = new SQLitePersistence(":memory:");
  const authority = {
    executorInstallationId: "agent-detach",
    recoveryEpoch: "epoch-detach",
  };
  const call: FixedToolCall = {
    executionId: "detach-execution",
    invocationId: "detach-invocation",
    batchId: "detach-batch",
    callId: "detach-call",
    actor: { principalId: "agent", kind: "agent" },
    threadId: "thread-detach" as any,
    tool: {
      toolId: "executor.shell",
      owner: { moduleId: "runtime", entityType: "tool", entityId: "shell" },
      name: "shell",
      description: "shell",
      inputSchema: {},
      schema: {
        owner: { moduleId: "runtime", entityType: "tool", entityId: "shell" },
        schemaId: "shell.v1",
        revision: "1" as any,
        dialect: "draft07",
        digest: digestJson({}),
      },
      source: "executor",
      target: { kind: "executor", name: "shell" },
      resultMaxBytes: 1000,
      runWithinMs: 5000,
    },
    actualArguments: { command: "true" },
    inputDigest: digestJson({ command: "true" }),
  };
  const binding: ProducerBinding = {
    authority,
    producerSlot: "slot-detach",
    producerEpoch: "1",
    nextSubmissionSeq: "0",
    state: "open",
    runtimeAuthority: {
      installationId: "runtime-detach",
      recoveryEpoch: "root",
    },
  };
  let request: SubmitRequest | undefined;
  let queryCount = 0;
  let detachScopeCount = 0;
  const never = new Promise<unknown>(() => {});
  const fake: any = {
    info: async () => ({ authority }),
    register: async () => binding,
    submit: async (value: SubmitRequest) => {
      request = value;
      return { accepted: true };
    },
    query: async () => {
      queryCount++;
      if (queryCount === 1) return never;
      const outcome = {
        status: "completed",
        result: { value: "done" },
        effectCertainty: "observed",
      };
      const result = { kind: "available", outcome };
      const receipt: any = {
        identity: request!.identity,
        executionId: call.executionId,
        inputDigest: request!.inputDigest,
        receiptRevision: "2",
        status: "completed",
        effectCertainty: "observed",
        result,
        outputStreams: [],
        ackState: "unacknowledged",
      };
      receipt.terminal = {
        terminalRevision: "2",
        terminalDigest: digestJson({
          identity: receipt.identity,
          executionId: receipt.executionId,
          status: receipt.status,
          effectCertainty: receipt.effectCertainty,
          result: receipt.result,
        }),
      };
      return { kind: "found", value: { receipt } };
    },
    output: async () => ({ chunks: [] }),
    acknowledge: async () => ({ ackState: "acknowledged" }),
    cancel: vi.fn(),
  };
  const transport = new ExecutorToolTransport({
    clientFor: () => fake,
    withClient: async (_call, _purpose, action) => {
      detachScopeCount++;
      try {
        return await action(fake);
      } finally {
        detachScopeCount--;
      }
    },
    workspace: {
      resolve: async () => ({
        authority,
        workspaceId: "w",
        configurationRevision: "1",
        location: { pathFlavor: "posix", rootPath: "/tmp" },
        filesystemMode: "host",
        relativeWorkingDirectory: ".",
      }),
    },
    persistence,
    runtimeAuthority: {
      installationId: "runtime-detach",
      recoveryEpoch: "root",
    },
    queryTimeoutMs: 500,
    pollWithinMs: 1000,
    pollIntervalMs: 1,
  });
  try {
    const controller = new AbortController();
    const executing = transport.execute(call, controller.signal);
    for (let i = 0; i < 100 && queryCount === 0; i++)
      await new Promise((resolve) => setTimeout(resolve, 1));
    expect(queryCount).toBe(1);
    controller.abort(RUNTIME_DETACH);
    const detached = await executing;
    expect(detached.status).toBe("interrupted");
    expect(detached.effectCertainty).toBe("unknown");
    expect(detachScopeCount).toBe(0);
    expect(fake.cancel).not.toHaveBeenCalled();
    expect(transport.admissionObservation(call.executionId).certainty).toBe(
      "unknown",
    );
    const recovered = await transport.recover(
      call,
      new AbortController().signal,
    );
    expect(recovered.certainty).toBe("known");
    expect(recovered.outcome?.status).toBe("completed");
    expect(transport.admissionObservation(call.executionId).certainty).toBe(
      "known",
    );
    expect(queryCount).toBe(2);
  } finally {
    transport.close();
    persistence.close();
  }
});

it("returns an explicit unknown at the observation deadline instead of waiting forever", async () => {
  const persistence = new SQLitePersistence(":memory:");
  const authority = {
    executorInstallationId: "agent-timeout",
    recoveryEpoch: "epoch-timeout",
  };
  const call: FixedToolCall = {
    executionId: "timeout-execution",
    invocationId: "timeout-invocation",
    batchId: "timeout-batch",
    callId: "timeout-call",
    actor: { principalId: "agent", kind: "agent" },
    threadId: "thread-timeout" as any,
    tool: {
      toolId: "executor.shell",
      owner: { moduleId: "runtime", entityType: "tool", entityId: "shell" },
      name: "shell",
      description: "shell",
      inputSchema: {},
      schema: {
        owner: { moduleId: "runtime", entityType: "tool", entityId: "shell" },
        schemaId: "shell.v1",
        revision: "1" as any,
        dialect: "draft07",
        digest: digestJson({}),
      },
      source: "executor",
      target: { kind: "executor", name: "shell" },
      resultMaxBytes: 1000,
      runWithinMs: 5000,
    },
    actualArguments: { command: "true" },
    inputDigest: digestJson({ command: "true" }),
  };
  const binding: ProducerBinding = {
    authority,
    producerSlot: "slot-timeout",
    producerEpoch: "1",
    nextSubmissionSeq: "0",
    state: "open",
    runtimeAuthority: {
      installationId: "runtime-timeout",
      recoveryEpoch: "root",
    },
  };
  const fake: any = {
    info: async () => ({ authority }),
    register: async () => binding,
    submit: async () => ({ accepted: true }),
    query: async () => ({ kind: "not_found" }),
    cancel: vi.fn(),
  };
  const transport = new ExecutorToolTransport({
    clientFor: () => fake,
    workspace: {
      resolve: async () => ({
        authority,
        workspaceId: "w",
        configurationRevision: "1",
        location: { pathFlavor: "posix", rootPath: "/tmp" },
        filesystemMode: "host",
        relativeWorkingDirectory: ".",
      }),
    },
    persistence,
    runtimeAuthority: {
      installationId: "runtime-timeout",
      recoveryEpoch: "root",
    },
    queryTimeoutMs: 100,
    pollWithinMs: 25,
    pollIntervalMs: 2,
  });
  try {
    const started = Date.now();
    const outcome = await transport.execute(call, new AbortController().signal);
    expect(Date.now() - started).toBeLessThan(500);
    expect(outcome.status).toBe("interrupted");
    expect(outcome.effectCertainty).toBe("unknown");
    expect(transport.admissionObservation(call.executionId).certainty).toBe(
      "unknown",
    );
  } finally {
    transport.close();
    persistence.close();
  }
});
