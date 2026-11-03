import type { Express } from "express";
import { expect, it } from "vitest";
import type { ApplicationApi } from "../../src/server/contracts.js";
import { registerBusinessRoutes } from "../../src/server/routes.js";
import {
  executionDTO,
  modelInputAttemptsDTO,
  recordDTO,
  threadDTO,
} from "../../src/server/compat.js";

it("projects runtime history records into the preserved UI payload semantics", () => {
  const message = recordDTO({
    recordId: "m1",
    threadId: "t1",
    seq: "1" as never,
    kind: "message",
    body: { messageId: "m1", acceptedSeq: "1", text: "hello" },
    createdAt: "now",
  });
  expect(message).toMatchObject({
    kind: "message",
    payload: {
      role: "user",
      content: "hello",
      source: "user",
      messageId: "m1",
    },
  });
  const assistant = recordDTO({
    recordId: "a1",
    threadId: "t1",
    seq: "2" as never,
    kind: "assistant",
    body: {
      invocationId: "inv1",
      primaryExecutionId: "exec1",
      text: "answer",
      toolCalls: [
        {
          callId: "c1",
          name: "lookup",
          arguments: { q: "x" },
          executionId: "tool-exec-1",
        },
      ],
      finish: "completed",
      usage: { inputTokens: 12, outputTokens: 4 },
      reasoningSummary: "short",
    },
    createdAt: "now",
  });
  expect(assistant).toMatchObject({
    kind: "assistant",
    payload: {
      content: "answer",
      executionId: "exec1",
      toolCalls: [
        {
          id: "c1",
          name: "lookup",
          arguments: { q: "x" },
          executionId: "tool-exec-1",
        },
      ],
      batchId: "batch-inv1",
      usage: { inputTokens: 12, outputTokens: 4 },
      reasoningSummary: "short",
      finishReason: "stop",
    },
  });
  const limited = recordDTO({
    recordId: "c1",
    threadId: "t1",
    seq: "3" as never,
    kind: "control",
    body: {
      kind: "model_output_limit",
      invocationId: "inv2",
      text: "partial",
      finish: "output_limit",
    },
    createdAt: "now",
  });
  expect(limited).toMatchObject({
    kind: "assistant",
    payload: { content: "partial", finishReason: "length" },
  });
  const failed = recordDTO({
    recordId: "r1",
    threadId: "t1",
    seq: "4" as never,
    kind: "tool_result",
    body: {
      executionId: "e1",
      invocationId: "inv1",
      callId: "c1",
      toolName: "lookup",
      outcome: {
        status: "failed",
        error: { code: "tool.failed", message: "failed" },
        effectCertainty: "none",
      },
    },
    createdAt: "now",
  });
  expect(failed).toMatchObject({
    kind: "tool_result",
    payload: {
      executionId: "e1",
      toolCallId: "c1",
      batchId: "batch-inv1",
      status: "failed",
      error: "failed",
    },
  });
});

it("preserves Core execution identity and projection facts in the UI DTO", () => {
  expect(
    executionDTO({
      executionId: "opaque-execution-id",
      threadId: "t1",
      invocationId: "opaque-invocation-id",
      kind: "model",
      state: "completed",
      projectionThrough: "17" as never,
      assistantSeq: "19" as never,
    }),
  ).toMatchObject({
    id: "opaque-execution-id",
    projectionThrough: 17,
    assistantSeq: 19,
  });
});

it("adapts model invocation diagnostics without exposing command or credential fields", () => {
  const result = modelInputAttemptsDTO({
    invocationId: "inv1",
    primaryExecutionId: "exec1",
    status: "settled",
    createdAt: "date",
    inputState: "available",
    request: {
      operationId: "private-operation",
      targetRef: "private-target",
      applicationOwner: {
        moduleId: "application",
        entityType: "thread",
        entityId: "t1",
      },
      selection: { instanceId: "provider1", modelId: "model1" },
      sources: [],
      prompt: {
        systemText: "system",
        turns: [{ kind: "message", role: "user", text: "hello" }],
        tools: [],
        parameters: { temperature: 0.4 },
      },
    },
    attempts: [{ attemptId: "attempt1", status: "completed" }],
    result: {
      text: "answer",
      toolCalls: [],
      finish: "completed",
      usage: {
        inputTokens: 2,
        outputTokens: 1,
        authorization: "Bearer leaked",
      },
      headers: { authorization: "Bearer leaked" },
    },
  });
  expect(result.attempts).toHaveLength(1);
  expect(result.attempts[0]).toMatchObject({
    id: "attempt1",
    status: "completed",
    promptSummary: {
      model: "provider1/model1",
      temperature: 0.4,
      systemCharacters: 6,
      turns: [{ kind: "message", role: "user", characters: 5 }],
      toolCount: 0,
    },
    result: {
      textCharacters: 6,
      finishReason: "completed",
      usage: { inputTokens: 2, outputTokens: 1 },
    },
  });
  expect(JSON.stringify(result)).not.toContain("private-operation");
  expect(JSON.stringify(result)).not.toContain("private-target");
  expect(JSON.stringify(result)).not.toContain("Bearer leaked");
  expect(result.attempts[0]!.result?.usage).toEqual({
    inputTokens: 2,
    outputTokens: 1,
  });
});

it("preserves multiple invocation attempts and maps settled invocation state", () => {
  const input = (invocationId: string, status: string) => ({
    invocationId,
    status,
    createdAt: "date",
    request: {
      selection: { instanceId: "provider", modelId: "model" },
      sources: [],
      prompt: { systemText: "", turns: [], tools: [], parameters: {} },
    },
    attempts: [],
  });
  const adapted = modelInputAttemptsDTO([
    input("inv-1", "settled"),
    input("inv-2", "interrupted"),
  ]);
  expect(adapted.attempts).toHaveLength(2);
  expect(adapted.attempts.map(({ id, status }) => ({ id, status }))).toEqual([
    { id: "inv-1", status: "completed" },
    { id: "inv-2", status: "interrupted" },
  ]);
});

it("rejects history sequences that cannot be represented by the legacy UI", () => {
  expect(() =>
    recordDTO({
      recordId: "too-large",
      threadId: "thread",
      seq: "9007199254740992" as never,
      kind: "message",
      body: { text: "content" },
      createdAt: "date",
    }),
  ).toThrowError(/sequence is too large/);
});

it("maps the preserved project list DTO", () => {
  const handlers = new Map<string, (req: any, res: any) => void>();
  const app = {
    get: (path: string, handler: any) => handlers.set(`GET ${path}`, handler),
    post: () => undefined,
    put: () => undefined,
    patch: () => undefined,
    delete: () => undefined,
    use: () => undefined,
  } as unknown as Express;
  const api = {
    state: {
      projects: {
        list: () => [
          {
            id: "p1",
            name: "Project",
            workspacePath: "/work",
            createdAt: "date",
            revision: "1",
          },
        ],
      },
    },
  } as unknown as ApplicationApi;
  registerBusinessRoutes(app, api);
  const handler = handlers.get("GET /api/projects");
  expect(handler).toBeTypeOf("function");
  let result: unknown;
  handler!(
    {},
    {
      json: (value: unknown) => {
        result = value;
        return value;
      },
    },
  );
  expect(result).toEqual([
    { id: "p1", name: "Project", workspacePath: "/work", createdAt: "date" },
  ]);
});

it("projects read-only executor observations without ensuring or waking an environment", async () => {
  const handlers = new Map<string, (req: any, res: any) => unknown>();
  const app = {
    get: (path: string, handler: any) => handlers.set(`GET ${path}`, handler),
    post: () => undefined,
    put: () => undefined,
    patch: () => undefined,
    delete: () => undefined,
    use: () => undefined,
  } as unknown as Express;
  let probed = 0;
  let ensured = 0;
  const api = {
    runtime: {
      get: () => ({
        kind: "found",
        value: {
          threadId: "t1",
          title: "T",
          blockers: [],
          createdAt: "date",
          archived: false,
          displayState: "idle",
        },
      }),
    },
    state: {
      threadMetadata: {
        get: () => ({
          threadId: "t1",
          projectId: null,
          workspacePath: "/work",
          bindingRef: "b1",
        }),
      },
      bindings: {
        get: () => ({
          id: "b1",
          kind: "remote-host",
          label: "Remote",
          workspacePath: "/work",
        }),
      },
      get: (key: string) =>
        key === "executor-target-version" ? "2.0.0" : undefined,
    },
    environments: {
      probe: async () => {
        probed++;
        return {
          availability: "available",
          agentVersion: "1.0.0",
          protocolCompatible: true,
          updateSupported: true,
          capabilities: [],
        };
      },
      lifecycle: {
        ensureAvailable: async () => {
          ensured++;
        },
      },
    },
  } as unknown as ApplicationApi;
  registerBusinessRoutes(app, api);
  let result: any;
  await handlers.get("GET /api/threads/:id/executor")!(
    { params: { id: "t1" } },
    {
      json: (value: unknown) => {
        result = value;
      },
    },
  );
  expect(result).toEqual({
    connected: true,
    executorVersion: "1.0.0",
    targetVersion: "2.0.0",
    updateAvailable: true,
    updateSupported: true,
    compatible: true,
  });
  expect(probed).toBe(1);
  expect(ensured).toBe(0);
});

it("accepts the UI message body and returns the legacy accepted response", () => {
  const handlers = new Map<string, (req: any, res: any) => void>();
  const app = {
    get: () => undefined,
    post: (path: string, handler: any) => handlers.set(`POST ${path}`, handler),
    put: () => undefined,
    patch: () => undefined,
    delete: () => undefined,
    use: () => undefined,
  } as unknown as Express;
  let received: any;
  const api = {
    state: { threadMetadata: { get: () => undefined } },
    commandContext: () => ({
      operationId: "msg-1",
      actor: { principalId: "web", kind: "user" },
      receiverAuthority: { installationId: "i", recoveryEpoch: "0" },
      requiredContract: { name: "pico.web.notifications", major: 1 },
    }),
    runtime: {
      submit: (_ctx: any, input: any) => {
        received = input;
        return {
          kind: "committed",
          operation: {
            owner: {
              moduleId: "runtime",
              entityType: "message",
              entityId: "msg-1",
            },
            operationId: "msg-1",
          },
          duplicate: false,
          value: { messageId: "msg-1", acceptedSeq: "1", inboxRevision: "1" },
        };
      },
    },
  } as unknown as ApplicationApi;
  registerBusinessRoutes(app, api);
  let result: unknown;
  handlers.get("POST /api/threads/:id/messages")!(
    {
      params: { id: "thread-1" },
      body: { id: "msg-1", content: "hello" },
      get: () => undefined,
    },
    {
      json: (value: unknown) => {
        result = value;
        return value;
      },
    },
  );
  expect(received).toMatchObject({
    threadId: "thread-1",
    messageId: "msg-1",
    text: "hello",
  });
  expect(result).toEqual({ accepted: true, duplicate: false });
});

it("distinguishes uncertain effects from permission waits and pause-after-step state", () => {
  const base: import("../../src/runtime/contracts.js").ThreadView = {
    threadId: "t",
    title: "T",
    revision: "1",
    branchId: "b",
    loopEpoch: "0" as never,
    inboxWatermark: "0" as never,
    modelSelection: {
      instanceId: "p",
      modelId: "m",
      adapterId: "a",
      parameters: {},
    },
    createdAt: "now",
    archived: false,
    displayState: "waiting",
    blockers: [
      { owner: "dispatcher", reasonCode: "tool.result_unknown", since: "now" },
    ],
  };
  const metadata = {
    threadId: "t",
    projectId: null,
    workspacePath: "",
    bindingRef: "r",
    revision: "1",
  };
  const binding = {
    id: "r",
    kind: "runtime" as const,
    label: "Chat",
    workspacePath: "",
    revision: "1",
  };
  expect(threadDTO(base, metadata, binding)).toMatchObject({
    state: "paused",
    pauseReason: expect.stringContaining("without submitting it again"),
  });
  expect(
    threadDTO(
      {
        ...base,
        blockers: [
          {
            owner: "permissions",
            reasonCode: "permission.pending",
            since: "now",
          },
        ],
      },
      metadata,
      binding,
    ).state,
  ).toBe("waiting_permission");
  expect(
    threadDTO(
      {
        ...base,
        displayState: "running",
        blockers: [
          { owner: "user", reasonCode: "thread.paused", since: "now" },
        ],
      },
      metadata,
      binding,
    ),
  ).toMatchObject({ state: "pausing", pauseRequested: true });
});
