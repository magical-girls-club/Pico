import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Persistence } from "../../src/contracts/persistence.js";
import type {
  CommandContext,
  Revision,
  ThreadId,
} from "../../src/contracts/common.js";
import type { ModelCompletion, ModelPort } from "../../src/contracts/model.js";
import type { ToolDescriptor } from "../../src/contracts/tool.js";
import { ContextService } from "../../src/context/service.js";
import { ThreadCoordinator } from "../../src/runtime/coordinator.js";
import { openPersistence } from "../../src/persistence/index.js";

const dirs: string[] = [];
let activeAuthority = { installationId: "test", recoveryEpoch: "test" };
function testPersistence(): Persistence {
  const dir = mkdtempSync(join(tmpdir(), "pico-runtime-"));
  dirs.push(dir);
  const persistence = openPersistence({ path: join(dir, "runtime.sqlite") });
  activeAuthority = persistence.authority;
  return persistence;
}
const context = (operationId: string): CommandContext => ({
  operationId,
  actor: { principalId: "user", kind: "user" },
  receiverAuthority: activeAuthority,
  requiredContract: { name: "thread", major: 1 },
});
const source = (id: string) => ({
  owner: { moduleId: "test", entityType: "message", entityId: id },
  itemId: id,
  digest: { algorithm: "sha256" as const, value: id },
});
const selection = {
  instanceId: "provider",
  modelId: "model",
  adapterId: "chat-completions",
  parameters: {},
};
const toolOwner = { moduleId: "test", entityType: "tool", entityId: "echo" };
const descriptor: ToolDescriptor = {
  toolId: "echo",
  owner: toolOwner,
  name: "echo",
  description: "echo input",
  inputSchema: { type: "object" },
  schema: {
    owner: toolOwner,
    schemaId: "echo/v1",
    revision: "1" as Revision,
    dialect: "json-schema",
    digest: { algorithm: "sha256", value: "a".repeat(64) },
  },
  source: "runtime",
  target: { kind: "runtime", handlerId: "echo" },
  resultMaxBytes: 1000,
  runWithinMs: 1000,
};
const waitFor = async (fn: () => boolean) => {
  for (let i = 0; i < 100; i++) {
    if (fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw Error("timed out waiting for runtime");
};

describe("ThreadCoordinator", () => {
  it("auto-compacts the captured prompt once and keeps a concurrently appended inbox unit", async () => {
    const persistence = testPersistence();
    const contexts = new ContextService(persistence);
    const calls: string[] = [];
    let threadId!: ThreadId;
    const models: ModelPort = {
      resolve: () => ({
        instance: {
          id: "provider",
          typeId: "openai-compatible",
          label: "provider",
          revision: "1" as Revision,
          baseUrl: "http://localhost",
          protocol: "chat-completions",
          models: ["model"],
          credentialConfigured: false,
        },
        model: {
          id: "model",
          name: "model",
          label: "model",
          protocol: "chat-completions",
          supportsImages: false,
          parameterSchema: { type: "object" },
        },
      }),
      freeze: (id) => `target/${id}`,
      complete: async (request) => {
        calls.push(request.purpose);
        if (request.purpose === "runtime_compact") {
          contexts.appendMessage({
            threadId,
            message: {
              messageId: "arrived-during-compact",
              acceptedSeq: "90" as never,
              text: "keep this new message",
              source: source("arrived-during-compact"),
            },
          });
          return {
            invocationId: request.invocationId,
            text: "summary of the older units",
            toolCalls: [],
            usage: { inputTokens: 40, outputTokens: 5 },
            finish: "completed",
          };
        }
        return {
          invocationId: request.invocationId,
          text: "primary answer",
          toolCalls: [],
          usage: { inputTokens: 20, outputTokens: 4 },
          finish: "completed",
        };
      },
    };
    const coordinator = new ThreadCoordinator({
      persistence,
      ports: {
        context: contexts,
        models,
        dispatcher: { freezeTools: () => [], dispatch: async () => [] },
        contextBudget: () => ({
          windowTokens: 100,
          autoCompactThreshold: 1,
          keepRecentTokens: 0,
          minimumCompleteCalls: 2,
        }),
      },
      autoStart: false,
    });
    const created = coordinator.create(context("auto-compact-create"), {
      title: "Auto compact",
      modelSelection: selection,
    });
    if (created.kind !== "committed") throw Error("thread create failed");
    threadId = created.value.threadId;
    contexts.appendMessage({
      threadId,
      message: {
        messageId: "old-message-1",
        acceptedSeq: "1" as never,
        text: "older content one",
        source: source("old-message-1"),
      },
    });
    contexts.openRound({
      threadId,
      round: {
        roundId: "old-round-1",
        invocationId: "old-round-1",
        assistant: { text: "old response one" },
        slots: [],
        closed: true,
      },
    });
    contexts.appendMessage({
      threadId,
      message: {
        messageId: "old-message-2",
        acceptedSeq: "2" as never,
        text: "older content two",
        source: source("old-message-2"),
      },
    });
    contexts.openRound({
      threadId,
      round: {
        roundId: "old-round-2",
        invocationId: "old-round-2",
        assistant: { text: "old response two" },
        slots: [],
        closed: true,
      },
    });
    contexts.appendMessage({
      threadId,
      message: {
        messageId: "recent-message",
        acceptedSeq: "3" as never,
        text: "recent content",
        source: source("recent-message"),
      },
    });
    coordinator.submit(context("auto-compact-submit"), {
      threadId,
      messageId: "trigger-message",
      text: "trigger model run",
      origin: { kind: "user" },
    });
    coordinator.start();
    coordinator.continue(context("auto-compact-continue"), threadId);
    await waitFor(
      () =>
        coordinator.get(threadId).kind === "found" &&
        ["idle", "model_error"].includes(
          (coordinator.get(threadId) as any).value.displayState,
        ),
    );
    expect(
      calls,
      JSON.stringify({
        view: coordinator.get(threadId),
        persisted: persistence.owner("runtime").get<any>(`thread/${threadId}`)
          ?.value,
      }),
    ).toEqual(["runtime_compact", "primary"]);
    const units = contexts.readView({ threadId }).units;
    expect(
      units.some(
        (unit) =>
          unit.kind === "summary" &&
          (unit.body as any).text === "summary of the older units",
      ),
    ).toBe(true);
    expect(units.some((unit) => unit.unitId === "recent-message")).toBe(true);
    expect(units.some((unit) => unit.unitId === "arrived-during-compact")).toBe(
      true,
    );
    await coordinator.close();
    persistence.close();
  });

  it("keeps pending inbox rows outside thread state and records durable execution views", async () => {
    const persistence = testPersistence();
    const contexts = new ContextService(persistence);
    let prepared = false;
    const models: ModelPort = {
      resolve: () => ({
        instance: {
          id: "provider",
          typeId: "openai-compatible",
          label: "provider",
          revision: "1" as Revision,
          baseUrl: "http://localhost",
          protocol: "chat-completions",
          models: ["model"],
          credentialConfigured: false,
        },
        model: {
          id: "model",
          name: "model",
          label: "model",
          protocol: "chat-completions",
          supportsImages: false,
          parameterSchema: { type: "object" },
        },
      }),
      freeze: (id) => `target/${id}`,
      complete: async (request) => ({
        invocationId: request.invocationId,
        text: "received",
        toolCalls: [],
        usage: {},
        finish: "completed",
      }),
    };
    const coordinator = new ThreadCoordinator({
      persistence,
      ports: {
        context: contexts,
        models,
        dispatcher: { freezeTools: () => [], dispatch: async () => [] },
        beforePrimaryModel: (input) => {
          prepared = true;
          expect(input.actor.kind).toBe("user");
          expect(input.selection).toEqual(selection);
          expect(
            contexts
              .readView({ threadId: input.threadId })
              .units.map((unit) => unit.unitId),
          ).toContain("queued-message");
        },
      },
      maxModelConcurrency: 1,
    });
    const created = coordinator.create(context("inbox-create"), {
      title: "Inbox",
      modelSelection: selection,
    });
    if (created.kind !== "committed") throw Error("create failed");
    const threadId = created.value.threadId;
    coordinator.pause(context("inbox-pause"), threadId);
    coordinator.submit(context("inbox-submit"), {
      threadId,
      messageId: "queued-message",
      text: "queued",
      origin: { kind: "user" },
    });
    expect(coordinator.inboxPendingIds(threadId)).toEqual(["queued-message"]);
    const stored = persistence
      .owner("runtime")
      .get<any>(`thread/${threadId}`)?.value;
    expect(stored).not.toHaveProperty("inbox");
    const accepted = coordinator
      .history(threadId)
      .find((item) => item.kind === "message");
    expect(accepted?.contextBranchId).toBe(created.value.branchId);
    expect(accepted?.contextUnitId).toBe("queued-message");
    expect(coordinator.historyForUnit(threadId, "queued-message")).toEqual(
      accepted,
    );
    coordinator.continue(context("inbox-continue"), threadId);
    await waitFor(
      () =>
        coordinator.inboxPendingIds(threadId).length === 0 &&
        coordinator.get(threadId).kind === "found" &&
        (coordinator.get(threadId) as any).value.displayState === "idle",
    );
    expect(
      contexts.readView({ threadId }).units.map((unit) => unit.unitId),
    ).toContain("queued-message");
    const executions = coordinator.executionViews(threadId);
    expect(executions).toHaveLength(1);
    expect(executions[0]?.state).toBe("completed");
    expect(executions[0]?.primaryModelSelection).toEqual(selection);
    expect(prepared).toBe(true);
    await coordinator.close();
    persistence.close();
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  it("pages append-only history while a large pending inbox stays outside the thread row", async () => {
    const persistence = testPersistence();
    const contexts = new ContextService(persistence);
    const models: ModelPort = {
      resolve: () => ({
        instance: {
          id: "provider",
          typeId: "openai-compatible",
          label: "provider",
          revision: "1" as Revision,
          baseUrl: "http://localhost",
          protocol: "chat-completions",
          models: ["model"],
          credentialConfigured: false,
        },
        model: {
          id: "model",
          name: "model",
          label: "model",
          protocol: "chat-completions",
          supportsImages: false,
          parameterSchema: { type: "object" },
        },
      }),
      freeze: (id) => `target/${id}`,
      complete: async (request) => ({
        invocationId: request.invocationId,
        text: "unused",
        toolCalls: [],
        usage: {},
        finish: "completed",
      }),
    };
    const coordinator = new ThreadCoordinator({
      persistence,
      ports: {
        context: contexts,
        models,
        dispatcher: { freezeTools: () => [], dispatch: async () => [] },
      },
    });
    const created = coordinator.create(context("large-inbox-create"), {
      title: "Large inbox",
      modelSelection: selection,
    });
    if (created.kind !== "committed") throw Error("create failed");
    const threadId = created.value.threadId;
    coordinator.pause(context("large-inbox-pause"), threadId);
    for (let i = 0; i < 200; i++)
      coordinator.submit(context(`large-inbox-${i}`), {
        threadId,
        messageId: `queued-${i}`,
        text: `message ${i}`,
        origin: { kind: "user" },
      });
    expect(coordinator.inboxPendingIds(threadId)).toHaveLength(200);
    const row = persistence
      .owner("runtime")
      .get<any>(`thread/${threadId}`)?.value;
    expect(row).not.toHaveProperty("inbox");
    const page = coordinator.history(threadId, { limit: 5 });
    expect(page).toHaveLength(5);
    expect((page.at(-1)?.body as any).messageId).toBe("queued-199");
    expect(
      coordinator.history(threadId, { beforeSeq: page[0]!.seq, limit: 2 }),
    ).toHaveLength(2);
    await coordinator.close();
    persistence.close();
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  it("defers recovery and inbox work until the application calls start", async () => {
    const persistence = testPersistence();
    const contexts = new ContextService(persistence);
    let calls = 0;
    const models: ModelPort = {
      resolve: () => ({
        instance: {
          id: "provider",
          typeId: "openai-compatible",
          label: "provider",
          revision: "1" as Revision,
          baseUrl: "http://localhost",
          protocol: "chat-completions",
          models: ["model"],
          credentialConfigured: false,
        },
        model: {
          id: "model",
          name: "model",
          label: "model",
          protocol: "chat-completions",
          supportsImages: false,
          parameterSchema: { type: "object" },
        },
      }),
      freeze: (id) => `target/${id}`,
      complete: async (request) => {
        calls++;
        return {
          invocationId: request.invocationId,
          text: "started",
          toolCalls: [],
          usage: {},
          finish: "completed",
        };
      },
    };
    const coordinator = new ThreadCoordinator({
      persistence,
      ports: {
        context: contexts,
        models,
        dispatcher: { freezeTools: () => [], dispatch: async () => [] },
      },
      autoStart: false,
    });
    const created = coordinator.create(context("deferred-create"), {
      title: "Deferred",
      modelSelection: selection,
    });
    if (created.kind !== "committed") throw Error("create failed");
    const threadId = created.value.threadId;
    coordinator.submit(context("deferred-submit"), {
      threadId,
      messageId: "deferred-message",
      text: "pending",
      origin: { kind: "user" },
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).toBe(0);
    coordinator.start();
    coordinator.recover();
    await waitFor(
      () =>
        calls === 1 &&
        coordinator.get(threadId).kind === "found" &&
        (coordinator.get(threadId) as any).value.displayState === "idle",
    );
    expect(calls).toBe(1);
    await coordinator.close();
    expect(() => coordinator.start()).toThrow("Runtime is closed");
    persistence.close();
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  it("does not redispatch an unknown external tool effect after SQLite recovery", async () => {
    const persistence = testPersistence();
    const contexts = new ContextService(persistence);
    let dispatches = 0;
    const models: ModelPort = {
      resolve: () => ({
        instance: {
          id: "provider",
          typeId: "openai-compatible",
          label: "provider",
          revision: "1" as Revision,
          baseUrl: "http://localhost",
          protocol: "chat-completions",
          models: ["model"],
          credentialConfigured: false,
        },
        model: {
          id: "model",
          name: "model",
          label: "model",
          protocol: "chat-completions",
          supportsImages: false,
          parameterSchema: { type: "object" },
        },
      }),
      freeze: (id) => `target/${id}`,
      complete: async (request) => ({
        invocationId: request.invocationId,
        text: "calling tool",
        toolCalls: [
          {
            callId: "unknown-call",
            name: "echo",
            arguments: { value: "once" },
          },
        ],
        usage: {},
        finish: "completed",
      }),
    };
    const dispatcher: import("../../src/runtime/contracts.js").ToolDispatchPort =
      {
        freezeTools: (frozenThreadId, actor) => {
          expect(actor.kind).toBe("agent");
          expect(actor.principalId).toBe(`agent:${frozenThreadId}`);
          expect(actor.originOwner).toEqual({
            moduleId: "runtime",
            entityType: "thread",
            entityId: frozenThreadId,
          });
          return [
            {
              modelTool: {
                name: "echo",
                description: "echo",
                inputSchema: { type: "object" },
                definitionDigest: {
                  algorithm: "sha256" as const,
                  value: "e".repeat(64),
                },
              },
              descriptor,
            },
          ];
        },
        dispatch: async (calls, options) => {
          dispatches++;
          expect(calls[0]?.actor.kind).toBe("agent");
          expect(calls[0]?.actor.originOwner).toEqual({
            moduleId: "runtime",
            entityType: "thread",
            entityId: options.threadId,
          });
          expect(
            options.sources?.some(
              (source) => source.owner.entityType === "message",
            ),
          ).toBe(true);
          expect(
            options.sources?.some(
              (source) =>
                source.owner.moduleId === "qq" &&
                source.owner.entityId === "qq-conversation",
            ),
          ).toBe(true);
          return [];
        },
      };
    const first = new ThreadCoordinator({
      persistence,
      ports: { context: contexts, models, dispatcher },
    });
    const created = first.create(context("unknown-create"), {
      title: "Unknown",
      modelSelection: selection,
    });
    if (created.kind !== "committed") throw Error("create failed");
    const threadId = created.value.threadId;
    first.submit(
      {
        ...context("unknown-submit"),
        actor: {
          principalId: "qq-user",
          kind: "integration",
          originOwner: {
            moduleId: "qq",
            entityType: "conversation",
            entityId: "qq-conversation",
          },
        },
      },
      {
        threadId,
        messageId: "unknown-message",
        text: "run tool",
        origin: { kind: "integration" },
      },
    );
    await waitFor(() => {
      const state = first.get(threadId);
      return (
        dispatches === 1 &&
        state.kind === "found" &&
        state.value.displayState === "waiting"
      );
    });
    const modelExecution = first
      .executionViews(threadId)
      .find((execution) => execution.kind === "model")!;
    const toolExecution = first
      .executionViews(threadId)
      .find((execution) => execution.kind === "tool")!;
    const messageRecord = first
      .history(threadId)
      .find((record) => record.kind === "message")!;
    const assistantRecord = first
      .history(threadId)
      .find((record) => record.kind === "assistant")!;
    expect(assistantRecord.recordId).not.toBe(
      `${modelExecution.executionId}:assistant`,
    );
    expect(assistantRecord.body.primaryExecutionId).toBe(
      modelExecution.executionId,
    );
    expect(
      (assistantRecord.body.toolCalls as Array<Record<string, unknown>>)[0]
        ?.executionId,
    ).toBe(toolExecution.executionId);
    expect(
      first.executionById(threadId, modelExecution.executionId),
    ).toMatchObject({
      projectionThrough: messageRecord.seq,
      assistantSeq: assistantRecord.seq,
    });
    expect(
      first
        .executionViews(threadId)
        .find((execution) => execution.kind === "tool")?.state,
    ).toBe("unknown");
    await first.close();
    const restarted = new ThreadCoordinator({
      persistence,
      ports: { context: contexts, models, dispatcher },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(dispatches).toBe(1);
    expect(
      restarted
        .executionViews(threadId)
        .find((execution) => execution.kind === "tool")?.state,
    ).toBe("unknown");
    expect(restarted.continue(context("unknown-continue"), threadId).kind).toBe(
      "committed",
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(dispatches).toBe(1);
    await restarted.close();
    persistence.close();
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  it("bounds models across threads while pause controls remain available at the gate", async () => {
    const persistence = testPersistence();
    const contexts = new ContextService(persistence);
    let calls = 0,
      active = 0,
      maximumActive = 0,
      releaseFirst!: () => void,
      announceFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      announceFirst = resolve;
    });
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const models: ModelPort = {
      resolve: () => ({
        instance: {
          id: "provider",
          typeId: "openai-compatible",
          label: "provider",
          revision: "1" as Revision,
          baseUrl: "http://localhost",
          protocol: "chat-completions",
          models: ["model"],
          credentialConfigured: false,
        },
        model: {
          id: "model",
          name: "model",
          label: "model",
          protocol: "chat-completions",
          supportsImages: false,
          parameterSchema: { type: "object" },
        },
      }),
      freeze: (id) => `target/${id}`,
      complete: async (request) => {
        calls++;
        active++;
        maximumActive = Math.max(maximumActive, active);
        if (calls === 1) {
          announceFirst();
          await firstGate;
        }
        active--;
        return {
          invocationId: request.invocationId,
          text: "done",
          toolCalls: [],
          usage: {},
          finish: "completed",
        };
      },
    };
    const coordinator = new ThreadCoordinator({
      persistence,
      ports: {
        context: contexts,
        models,
        dispatcher: { freezeTools: () => [], dispatch: async () => [] },
      },
      maxModelConcurrency: 1,
    });
    const first = coordinator.create(context("gate-create-1"), {
      title: "First",
      modelSelection: selection,
    });
    const second = coordinator.create(context("gate-create-2"), {
      title: "Second",
      modelSelection: selection,
    });
    if (first.kind !== "committed" || second.kind !== "committed")
      throw Error("create failed");
    coordinator.submit(context("gate-submit-1"), {
      threadId: first.value.threadId,
      messageId: "gate-one",
      text: "one",
      origin: { kind: "user" },
    });
    await firstStarted;
    coordinator.submit(context("gate-submit-2"), {
      threadId: second.value.threadId,
      messageId: "gate-two",
      text: "two",
      origin: { kind: "user" },
    });
    await waitFor(() =>
      coordinator
        .executionViews(second.value.threadId)
        .some((view) => view.state === "running"),
    );
    const paused = coordinator.pause(
      context("gate-pause"),
      second.value.threadId,
    );
    expect(paused.kind).toBe("committed");
    releaseFirst();
    await waitFor(
      () =>
        calls === 2 &&
        coordinator.get(second.value.threadId).kind === "found" &&
        (coordinator.get(second.value.threadId) as any).value.displayState ===
          "paused",
    );
    expect(maximumActive).toBe(1);
    await coordinator.close();
    persistence.close();
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  it("does not expose user-only tools to a model agent created by a user-owned thread", async () => {
    const persistence = testPersistence();
    const contexts = new ContextService(persistence);
    let sideEffects = 0;
    const models: ModelPort = {
      resolve: () => ({
        instance: {
          id: "provider",
          typeId: "openai-compatible",
          label: "provider",
          revision: "1" as Revision,
          baseUrl: "http://localhost",
          protocol: "chat-completions",
          models: ["model"],
          credentialConfigured: false,
        },
        model: {
          id: "model",
          name: "model",
          label: "model",
          protocol: "chat-completions",
          supportsImages: false,
          parameterSchema: { type: "object" },
        },
      }),
      freeze: (id) => `target/${id}`,
      complete: async (request) => ({
        invocationId: request.invocationId,
        text: "try user tool",
        toolCalls: [
          { callId: "forbidden-call", name: "user-only", arguments: {} },
        ],
        usage: {},
        finish: "completed",
      }),
    };
    const userOnly = { ...descriptor, toolId: "user-only", name: "user-only" };
    const coordinator = new ThreadCoordinator({
      persistence,
      ports: {
        context: contexts,
        models,
        dispatcher: {
          freezeTools: (_threadId, actor) =>
            actor.kind === "user"
              ? [
                  {
                    modelTool: {
                      name: "user-only",
                      description: "user action",
                      inputSchema: { type: "object" },
                      definitionDigest: {
                        algorithm: "sha256",
                        value: "f".repeat(64),
                      },
                    },
                    descriptor: userOnly,
                  },
                ]
              : [],
          dispatch: async () => {
            sideEffects++;
            return [];
          },
        },
      },
    });
    const created = coordinator.create(context("user-tool-create"), {
      title: "User owner",
      modelSelection: selection,
    });
    if (created.kind !== "committed") throw Error("create failed");
    const threadId = created.value.threadId;
    coordinator.submit(context("user-tool-submit"), {
      threadId,
      messageId: "user-tool-message",
      text: "do nothing",
      origin: { kind: "user" },
    });
    await waitFor(() =>
      coordinator
        .executionViews(threadId)
        .some((execution) => execution.state === "failed"),
    );
    expect(sideEffects).toBe(0);
    expect(
      coordinator
        .executionViews(threadId)
        .some((execution) => execution.state === "failed"),
    ).toBe(true);
    await coordinator.close();
    persistence.close();
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  it("keeps a message appended during compact outside the replaced range", async () => {
    const persistence = testPersistence();
    const contexts = new ContextService(persistence);
    let coordinator!: ThreadCoordinator,
      modelCalls = 0,
      lateSubmitted = false;
    const models: ModelPort = {
      resolve: () => ({
        instance: {
          id: "provider",
          typeId: "openai-compatible",
          label: "provider",
          revision: "1" as Revision,
          baseUrl: "http://localhost",
          protocol: "chat-completions",
          models: ["model"],
          credentialConfigured: false,
        },
        model: {
          id: "model",
          name: "model",
          label: "model",
          protocol: "chat-completions",
          supportsImages: false,
          parameterSchema: { type: "object" },
        },
      }),
      freeze: (id) => `target/${id}`,
      complete: async (request) => {
        if (request.purpose === "runtime_compact") {
          if (!lateSubmitted) {
            lateSubmitted = true;
            coordinator.submit(context("compact-late-submit"), {
              threadId: request.applicationOwner.entityId as ThreadId,
              messageId: "compact-late",
              text: "late tail",
              origin: { kind: "user" },
            });
          }
          return {
            invocationId: request.invocationId,
            text: "faithful summary",
            toolCalls: [],
            usage: {},
            finish: "completed",
          };
        }
        modelCalls++;
        return {
          invocationId: request.invocationId,
          text: "ack",
          toolCalls: [],
          usage: {},
          finish: "completed",
        };
      },
    };
    coordinator = new ThreadCoordinator({
      persistence,
      ports: {
        context: contexts,
        models,
        dispatcher: { freezeTools: () => [], dispatch: async () => [] },
      },
    });
    const created = coordinator.create(context("compact-create"), {
      title: "Compact",
      modelSelection: selection,
    });
    if (created.kind !== "committed") throw Error("create failed");
    const threadId = created.value.threadId;
    coordinator.pause(context("compact-pause-1"), threadId);
    for (let i = 0; i < 3; i++)
      coordinator.submit(context(`compact-message-${i}`), {
        threadId,
        messageId: `compact-message-${i}`,
        text: `message ${i}`,
        origin: { kind: "user" },
      });
    coordinator.continue(context("compact-continue-1"), threadId);
    await waitFor(
      () =>
        modelCalls === 1 &&
        coordinator.get(threadId).kind === "found" &&
        (coordinator.get(threadId) as any).value.displayState === "idle",
    );
    coordinator.pause(context("compact-pause-2"), threadId);
    const compacted = await coordinator.compact(context("compact-command"), {
      threadId,
    });
    expect(compacted.kind).toBe("committed");
    expect(coordinator.inboxPendingIds(threadId)).toEqual(["compact-late"]);
    coordinator.continue(context("compact-continue-2"), threadId);
    await waitFor(
      () =>
        modelCalls === 2 &&
        coordinator.get(threadId).kind === "found" &&
        (coordinator.get(threadId) as any).value.displayState === "idle",
    );
    const units = contexts.readView({ threadId }).units;
    expect(
      units.some(
        (unit) =>
          unit.kind === "summary" &&
          (unit.body as any).text === "faithful summary",
      ),
    ).toBe(true);
    expect(units.some((unit) => (unit.body as any).text === "message 2")).toBe(
      true,
    );
    expect(units.some((unit) => (unit.body as any).text === "late tail")).toBe(
      true,
    );
    await coordinator.close();
    persistence.close();
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  it("records a failed model execution and retries only through the explicit retry command", async () => {
    const persistence = testPersistence();
    const contexts = new ContextService(persistence);
    let calls = 0;
    const models: ModelPort = {
      resolve: () => ({
        instance: {
          id: "provider",
          typeId: "openai-compatible",
          label: "provider",
          revision: "1" as Revision,
          baseUrl: "http://localhost",
          protocol: "chat-completions",
          models: ["model"],
          credentialConfigured: false,
        },
        model: {
          id: "model",
          name: "model",
          label: "model",
          protocol: "chat-completions",
          supportsImages: false,
          parameterSchema: { type: "object" },
        },
      }),
      freeze: (id) => `target/${id}`,
      complete: async (request) => {
        calls++;
        if (calls === 1) throw Error("provider unavailable");
        return {
          invocationId: request.invocationId,
          text: "recovered",
          toolCalls: [],
          usage: {},
          finish: "completed",
        };
      },
    };
    const coordinator = new ThreadCoordinator({
      persistence,
      ports: {
        context: contexts,
        models,
        dispatcher: { freezeTools: () => [], dispatch: async () => [] },
      },
    });
    const created = coordinator.create(context("retry-create"), {
      title: "Retry",
      modelSelection: selection,
    });
    if (created.kind !== "committed") throw Error("create failed");
    const threadId = created.value.threadId;
    coordinator.submit(context("retry-submit"), {
      threadId,
      messageId: "retry-message",
      text: "start",
      origin: { kind: "user" },
    });
    await waitFor(() =>
      coordinator
        .executionViews(threadId)
        .some((execution) => execution.state === "failed"),
    );
    const failed = coordinator
      .executionViews(threadId)
      .find((execution) => execution.state === "failed")!;
    expect(
      coordinator.retry(context("retry-command"), {
        threadId,
        failedInvocationId: failed.invocationId,
      }).kind,
    ).toBe("committed");
    await waitFor(() =>
      coordinator
        .executionViews(threadId)
        .some((execution) => execution.state === "completed"),
    );
    const all = coordinator.executionViews(threadId, { limit: 10 });
    expect(
      all.some(
        (execution) =>
          execution.invocationId === failed.invocationId &&
          execution.state === "failed",
      ),
    ).toBe(true);
    expect(all.some((execution) => execution.state === "completed")).toBe(true);
    expect(calls).toBe(2);
    await coordinator.close();
    persistence.close();
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  it("recovers a known terminal after an unknown dispatch without resubmitting it", async () => {
    const persistence = testPersistence();
    const contexts = new ContextService(persistence);
    let modelCalls = 0;
    let dispatches = 0;
    let recoveries = 0;
    let recovery:
      | { executionId: string; certainty: "unknown" | "known"; outcome?: any }
      | undefined;
    const models: ModelPort = {
      resolve: () => ({
        instance: {
          id: "provider",
          typeId: "openai-compatible",
          label: "provider",
          revision: "1" as Revision,
          baseUrl: "http://localhost",
          protocol: "chat-completions",
          models: ["model"],
          credentialConfigured: false,
        },
        model: {
          id: "model",
          name: "model",
          label: "model",
          protocol: "chat-completions",
          supportsImages: false,
          parameterSchema: { type: "object" },
        },
      }),
      freeze: (id) => `target/${id}`,
      complete: async (request) => {
        modelCalls++;
        return {
          invocationId: request.invocationId,
          text: modelCalls === 1 ? "tool" : "done",
          toolCalls:
            modelCalls === 1
              ? [
                  {
                    callId: "recover-call",
                    name: "echo",
                    arguments: { value: "once" },
                  },
                ]
              : [],
          usage: {},
          finish: "completed",
        };
      },
    };
    const surface = [
      {
        modelTool: {
          name: "echo",
          description: "echo",
          inputSchema: { type: "object" },
          definitionDigest: {
            algorithm: "sha256" as const,
            value: "f".repeat(64),
          },
        },
        descriptor,
      },
    ];
    const dispatcher: import("../../src/runtime/contracts.js").ToolDispatchPort =
      {
        freezeTools: () => surface,
        dispatch: async (calls) => {
          dispatches++;
          return [
            {
              executionId: calls[0]!.executionId,
              outcome: {
                status: "interrupted",
                reason: "result unobserved",
                effectCertainty: "unknown",
              },
              certainty: "unknown",
            },
          ];
        },
        recover: async (calls) => {
          recoveries++;
          return [
            {
              ...(recovery ?? { certainty: "unknown" as const }),
              executionId: calls[0]!.executionId,
            },
          ];
        },
      };
    const coordinator = new ThreadCoordinator({
      persistence,
      ports: { context: contexts, models, dispatcher },
    });
    const created = coordinator.create(context("reconcile-create"), {
      title: "Reconcile",
      modelSelection: selection,
    });
    if (created.kind !== "committed") throw Error("create failed");
    const threadId = created.value.threadId;
    coordinator.submit(context("reconcile-submit"), {
      threadId,
      messageId: "reconcile-message",
      text: "start",
      origin: { kind: "user" },
    });
    await waitFor(() =>
      coordinator
        .executionViews(threadId)
        .some((view) => view.state === "unknown"),
    );
    await coordinator.reconcileUncertain();
    expect(dispatches).toBe(1);
    expect(
      coordinator
        .executionViews(threadId)
        .some((view) => view.state === "unknown"),
    ).toBe(true);
    const call = coordinator
      .executionViews(threadId)
      .find((view) => view.kind === "tool")!;
    recovery = {
      executionId: call.executionId,
      certainty: "known",
      outcome: {
        status: "completed",
        result: { value: "ok" },
        effectCertainty: "unknown",
      },
    };
    await coordinator.reconcileUncertain();
    await waitFor(() =>
      coordinator
        .executionViews(threadId)
        .some(
          (view) =>
            view.kind === "model" &&
            view.state === "completed" &&
            view.result === "done",
        ),
    );
    expect(dispatches).toBe(1);
    expect(recoveries).toBe(2);
    await coordinator.close();
    persistence.close();
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  it("finishes a paused tool batch and stops at the next model boundary", async () => {
    const persistence = testPersistence();
    const contexts = new ContextService(persistence);
    let modelCalls = 0;
    let started!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const models: ModelPort = {
      resolve: () => ({
        instance: {
          id: "provider",
          typeId: "openai-compatible",
          label: "provider",
          revision: "1" as Revision,
          baseUrl: "http://localhost",
          protocol: "chat-completions",
          models: ["model"],
          credentialConfigured: false,
        },
        model: {
          id: "model",
          name: "model",
          label: "model",
          protocol: "chat-completions",
          supportsImages: false,
          parameterSchema: { type: "object" },
        },
      }),
      freeze: (id) => `target/${id}`,
      complete: async (request) => {
        modelCalls++;
        return {
          invocationId: request.invocationId,
          text: modelCalls === 1 ? "tool" : "done",
          toolCalls:
            modelCalls === 1
              ? [{ callId: "pause-call", name: "echo", arguments: {} }]
              : [],
          usage: {},
          finish: "completed",
        };
      },
    };
    const dispatcher: import("../../src/runtime/contracts.js").ToolDispatchPort =
      {
        freezeTools: () => [
          {
            modelTool: {
              name: "echo",
              description: "echo",
              inputSchema: { type: "object" },
              definitionDigest: { algorithm: "sha256", value: "a".repeat(64) },
            },
            descriptor,
          },
        ],
        dispatch: async (calls) => {
          started();
          await gate;
          return [
            {
              executionId: calls[0]!.executionId,
              outcome: {
                status: "completed",
                result: { value: "ok" },
                effectCertainty: "observed",
              },
              certainty: "known",
            },
          ];
        },
      };
    const coordinator = new ThreadCoordinator({
      persistence,
      ports: { context: contexts, models, dispatcher },
    });
    const created = coordinator.create(context("pause-batch-create"), {
      title: "Pause batch",
      modelSelection: selection,
    });
    if (created.kind !== "committed") throw Error("create failed");
    const threadId = created.value.threadId;
    coordinator.submit(context("pause-batch-submit"), {
      threadId,
      messageId: "pause-batch-message",
      text: "start",
      origin: { kind: "user" },
    });
    await entered;
    coordinator.pause(context("pause-batch-command"), threadId);
    release();
    await waitFor(
      () =>
        coordinator.get(threadId).kind === "found" &&
        (coordinator.get(threadId) as any).value.displayState === "paused" &&
        coordinator
          .executionViews(threadId)
          .some((view) => view.kind === "tool" && view.state === "completed"),
    );
    expect(modelCalls).toBe(1);
    coordinator.continue(context("pause-batch-continue"), threadId);
    await waitFor(
      () =>
        modelCalls === 2 &&
        coordinator.get(threadId).kind === "found" &&
        (coordinator.get(threadId) as any).value.displayState === "idle",
    );
    await coordinator.close();
    persistence.close();
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  it("detaches an active batch and recovers it once on restart without treating close as user pause", async () => {
    const persistence = testPersistence();
    const contexts = new ContextService(persistence);
    let dispatches = 0;
    let recoveries = 0;
    let modelCalls = 0;
    let started!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const models: ModelPort = {
      resolve: () => ({
        instance: {
          id: "provider",
          typeId: "openai-compatible",
          label: "provider",
          revision: "1" as Revision,
          baseUrl: "http://localhost",
          protocol: "chat-completions",
          models: ["model"],
          credentialConfigured: false,
        },
        model: {
          id: "model",
          name: "model",
          label: "model",
          protocol: "chat-completions",
          supportsImages: false,
          parameterSchema: { type: "object" },
        },
      }),
      freeze: (id) => `target/${id}`,
      complete: async (request) => {
        modelCalls++;
        return {
          invocationId: request.invocationId,
          text: modelCalls === 1 ? "tool" : "done",
          toolCalls:
            modelCalls === 1
              ? [{ callId: "detach-call", name: "echo", arguments: {} }]
              : [],
          usage: {},
          finish: "completed",
        };
      },
    };
    const surface = [
      {
        modelTool: {
          name: "echo",
          description: "echo",
          inputSchema: { type: "object" },
          definitionDigest: {
            algorithm: "sha256" as const,
            value: "b".repeat(64),
          },
        },
        descriptor,
      },
    ];
    const dispatcher: import("../../src/runtime/contracts.js").ToolDispatchPort =
      {
        freezeTools: () => surface,
        dispatch: async (calls, options) => {
          dispatches++;
          started();
          await new Promise<void>((resolve) =>
            options.signal.addEventListener("abort", () => resolve(), {
              once: true,
            }),
          );
          return [
            {
              executionId: calls[0]!.executionId,
              outcome: {
                status: "interrupted",
                reason: "detached observation",
                effectCertainty: "unknown",
              },
              certainty: "unknown",
            },
          ];
        },
        recover: async (calls) => {
          recoveries++;
          return [
            {
              executionId: calls[0]!.executionId,
              certainty: "known",
              outcome: {
                status: "completed",
                result: { value: "ok" },
                effectCertainty: "unknown",
              },
            },
          ];
        },
      };
    const first = new ThreadCoordinator({
      persistence,
      ports: { context: contexts, models, dispatcher },
    });
    const created = first.create(context("detach-create"), {
      title: "Detach",
      modelSelection: selection,
    });
    if (created.kind !== "committed") throw Error("create failed");
    const threadId = created.value.threadId;
    first.submit(context("detach-submit"), {
      threadId,
      messageId: "detach-message",
      text: "start",
      origin: { kind: "user" },
    });
    await entered;
    await first.close();
    const afterClose = persistence
      .owner("runtime")
      .get<any>(`thread/${threadId}`)!.value;
    expect(afterClose.paused).toBe(false);
    expect(afterClose.batch.status).toBe("unknown");
    expect(dispatches).toBe(1);
    const restarted = new ThreadCoordinator({
      persistence,
      ports: { context: contexts, models, dispatcher },
    });
    await waitFor(
      () =>
        modelCalls === 2 &&
        restarted.get(threadId).kind === "found" &&
        (restarted.get(threadId) as any).value.displayState === "idle",
    );
    expect(dispatches).toBe(1);
    expect(recoveries).toBe(1);
    await restarted.close();
    persistence.close();
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  it("interrupts the active model step and settles its execution as interrupted", async () => {
    const persistence = testPersistence();
    const contexts = new ContextService(persistence);
    let started!: () => void,
      calls = 0;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const models: ModelPort = {
      resolve: () => ({
        instance: {
          id: "provider",
          typeId: "openai-compatible",
          label: "provider",
          revision: "1" as Revision,
          baseUrl: "http://localhost",
          protocol: "chat-completions",
          models: ["model"],
          credentialConfigured: false,
        },
        model: {
          id: "model",
          name: "model",
          label: "model",
          protocol: "chat-completions",
          supportsImages: false,
          parameterSchema: { type: "object" },
        },
      }),
      freeze: (id) => `target/${id}`,
      complete: async (request, control) => {
        calls++;
        started();
        return await new Promise<ModelCompletion>((_, reject) => {
          if (control.signal.aborted)
            reject(new DOMException("Aborted", "AbortError"));
          else
            control.signal.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
        });
      },
    };
    const coordinator = new ThreadCoordinator({
      persistence,
      ports: {
        context: contexts,
        models,
        dispatcher: { freezeTools: () => [], dispatch: async () => [] },
      },
    });
    const created = coordinator.create(context("interrupt-create"), {
      title: "Interrupt",
      modelSelection: selection,
    });
    if (created.kind !== "committed") throw Error("create failed");
    const threadId = created.value.threadId;
    coordinator.submit(context("interrupt-submit"), {
      threadId,
      messageId: "interrupt-message",
      text: "wait",
      origin: { kind: "user" },
    });
    await entered;
    expect(
      coordinator.interrupt(context("interrupt-command"), threadId).kind,
    ).toBe("committed");
    await waitFor(() =>
      coordinator
        .executionViews(threadId)
        .some((execution) => execution.state === "interrupted"),
    );
    expect(calls).toBe(1);
    expect(coordinator.get(threadId)).toMatchObject({
      kind: "found",
      value: { displayState: "paused" },
    });
    expect(
      coordinator.history(threadId).some((item) => item.kind === "assistant"),
    ).toBe(false);
    await coordinator.close();
    persistence.close();
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  it("requires rewind revision and inbox boundary, and restores an archived thread without losing its branch", async () => {
    const persistence = testPersistence();
    const contexts = new ContextService(persistence);
    const models: ModelPort = {
      resolve: () => ({
        instance: {
          id: "provider",
          typeId: "openai-compatible",
          label: "provider",
          revision: "1" as Revision,
          baseUrl: "http://localhost",
          protocol: "chat-completions",
          models: ["model"],
          credentialConfigured: false,
        },
        model: {
          id: "model",
          name: "model",
          label: "model",
          protocol: "chat-completions",
          supportsImages: false,
          parameterSchema: { type: "object" },
        },
      }),
      freeze: (id) => `target/${id}`,
      complete: async (request) => ({
        invocationId: request.invocationId,
        text: "done",
        toolCalls: [],
        usage: {},
        finish: "completed",
      }),
    };
    const coordinator = new ThreadCoordinator({
      persistence,
      ports: {
        context: contexts,
        models,
        dispatcher: { freezeTools: () => [], dispatch: async () => [] },
      },
    });
    const created = coordinator.create(context("rewind-create"), {
      title: "Rewind",
      modelSelection: selection,
    });
    if (created.kind !== "committed") throw Error("create failed");
    const threadId = created.value.threadId;
    coordinator.submit(context("rewind-submit"), {
      threadId,
      messageId: "rewind-message",
      text: "keep this",
      origin: { kind: "user" },
    });
    await waitFor(() =>
      coordinator.history(threadId).some((item) => item.kind === "assistant"),
    );
    coordinator.pause(context("rewind-pause"), threadId);
    const snapshot = coordinator.get(threadId);
    if (snapshot.kind !== "found") throw Error("thread missing");
    const stale = coordinator.rewind(context("rewind-stale"), {
      threadId,
      throughUnitId: "rewind-message",
      expectedRevision: "0" as Revision,
      confirmedInboxWatermark: snapshot.value.inboxWatermark,
    });
    const wrongWatermark = coordinator.rewind(context("rewind-watermark"), {
      threadId,
      throughUnitId: "rewind-message",
      expectedRevision: snapshot.value.revision,
      confirmedInboxWatermark: "0" as never,
    });
    expect(stale.kind).toBe("rejected");
    expect(wrongWatermark.kind).toBe("rejected");
    const rewound = coordinator.rewind(context("rewind-valid"), {
      threadId,
      throughUnitId: "rewind-message",
      expectedRevision: snapshot.value.revision,
      confirmedInboxWatermark: snapshot.value.inboxWatermark,
    });
    expect(rewound.kind).toBe("committed");
    if (rewound.kind !== "committed") throw Error("rewind failed");
    expect(
      contexts
        .readView({ threadId, branchId: rewound.value.branchId })
        .units.map((unit) => unit.unitId),
    ).toEqual(["rewind-message"]);
    expect(coordinator.archive(context("rewind-archive"), threadId).kind).toBe(
      "committed",
    );
    const restored = coordinator.restore(context("rewind-restore"), threadId);
    expect(restored.kind).toBe("committed");
    expect(coordinator.get(threadId)).toMatchObject({
      kind: "found",
      value: { archived: false, branchId: rewound.value.branchId },
    });
    await coordinator.close();
    persistence.close();
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  it("serializes one model step, a fixed tool batch, and the follow-up step", async () => {
    const persistence = testPersistence(),
      contexts = new ContextService(persistence);
    let calls = 0,
      active = 0,
      maxActive = 0;
    const prompts: any[] = [];
    const models: ModelPort = {
      resolve: () => ({
        instance: {
          id: "provider",
          typeId: "openai-compatible",
          label: "provider",
          revision: "1" as Revision,
          baseUrl: "http://localhost",
          protocol: "chat-completions",
          models: ["model"],
          credentialConfigured: false,
        },
        model: {
          id: "model",
          name: "model",
          label: "model",
          protocol: "chat-completions",
          supportsImages: false,
          parameterSchema: { type: "object" },
        },
      }),
      freeze: (id) => `target/${id}`,
      complete: async (request) => {
        calls++;
        active++;
        maxActive = Math.max(maxActive, active);
        prompts.push(request.prompt);
        await new Promise((resolve) => setTimeout(resolve, 1));
        active--;
        return (
          calls === 1
            ? {
                invocationId: request.invocationId,
                text: "Use echo",
                toolCalls: [
                  { callId: "call1", name: "echo", arguments: { value: "ok" } },
                ],
                usage: {},
                finish: "completed",
              }
            : {
                invocationId: request.invocationId,
                text: "Done",
                toolCalls: [],
                usage: {},
                finish: "completed",
              }
        ) as ModelCompletion;
      },
    };
    const coordinator = new ThreadCoordinator({
      persistence,
      ports: {
        context: contexts,
        models,
        dispatcher: {
          freezeTools: () => [
            {
              modelTool: {
                name: "echo",
                description: "echo",
                inputSchema: { type: "object" },
                definitionDigest: {
                  algorithm: "sha256",
                  value: "b".repeat(64),
                },
              },
              descriptor,
            },
          ],
          dispatch: async (fixed) =>
            fixed.map((call) => ({
              executionId: call.executionId,
              outcome: {
                status: "completed" as const,
                result: { value: { echo: String(call.actualArguments.value) } },
                effectCertainty: "observed" as const,
              },
            })),
        },
      },
    });
    const created = coordinator.create(context("create"), {
      title: "Test",
      modelSelection: selection,
    });
    expect(created.kind).toBe("committed");
    if (created.kind !== "committed") throw Error("create failed");
    const threadId = created.value.threadId;
    coordinator.submit(context("submit"), {
      threadId,
      messageId: "message-1",
      text: "hello",
      origin: { kind: "user" },
    });
    try {
      await waitFor(() => {
        const state = coordinator.get(threadId);
        return (
          state.kind === "found" &&
          state.value.displayState === "idle" &&
          calls === 2
        );
      });
    } catch {
      throw Error(
        JSON.stringify({
          state: coordinator.get(threadId),
          calls,
          history: coordinator.history(threadId),
        }),
      );
    }
    expect(maxActive).toBe(1);
    expect(prompts[1].turns.map((turn: any) => turn.kind)).toEqual([
      "message",
      "assistant_calls",
      "tool_result",
    ]);
    expect(coordinator.history(threadId).map((item) => item.kind)).toEqual([
      "message",
      "assistant",
      "tool_result",
      "assistant",
    ]);
    expect(
      coordinator.executionViews(threadId).filter((x) => x.kind === "tool")[0]
        ?.state,
    ).toBe("completed");
    await coordinator.close();
    persistence.close();
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });
  it("recovers a frozen active model invocation from persistent SQLite state", async () => {
    const persistence = testPersistence(),
      contexts = new ContextService(persistence);
    let recovered = 0;
    const models: ModelPort = {
      resolve: () => ({
        instance: {
          id: "provider",
          typeId: "openai-compatible",
          label: "provider",
          revision: "1" as Revision,
          baseUrl: "http://localhost",
          protocol: "chat-completions",
          models: ["model"],
          credentialConfigured: false,
        },
        model: {
          id: "model",
          name: "model",
          label: "model",
          protocol: "chat-completions",
          supportsImages: false,
          parameterSchema: { type: "object" },
        },
      }),
      freeze: (id) => `target/${id}`,
      complete: async (invocation) => {
        recovered++;
        return {
          invocationId: invocation.invocationId,
          text: "Recovered",
          toolCalls: [],
          usage: {},
          finish: "completed",
        };
      },
    };
    const first = new ThreadCoordinator({
      persistence,
      ports: {
        context: contexts,
        models,
        dispatcher: { freezeTools: () => [], dispatch: async () => [] },
      },
    });
    const created = first.create(context("recovery-create"), {
      title: "Recovery",
      modelSelection: selection,
    });
    if (created.kind !== "committed") throw Error("create failed");
    const threadId = created.value.threadId;
    await first.close();
    const repo = persistence.owner("runtime"),
      key = `thread/${threadId}`,
      row = repo.get<any>(key)!;
    const invocationId = "recovery-invocation";
    const invocation = {
      invocationId,
      operationId: "recovery-operation",
      purpose: "primary",
      selection,
      targetRef: `target/${invocationId}`,
      prompt: {
        systemText: "frozen system",
        turns: [],
        tools: [],
        parameters: {},
      },
      inputDigest: { algorithm: "sha256", value: "c".repeat(64) },
      sources: [],
      applicationOwner: {
        moduleId: "runtime",
        entityType: "thread",
        entityId: threadId,
      },
      primaryExecutionId: "recovery-execution",
    };
    const state = row.value;
    state.active = {
      id: "recovery-step",
      invocationId,
      primaryExecutionId: "recovery-execution",
      projectionThrough: "0",
      invocation,
      toolSnapshot: [],
    };
    state.displayState = "running";
    state.loopEpoch = "1";
    repo.put(key, state, row.revision);
    const restarted = new ThreadCoordinator({
      persistence,
      ports: {
        context: contexts,
        models,
        dispatcher: { freezeTools: () => [], dispatch: async () => [] },
      },
    });
    await waitFor(() => {
      const current = restarted.get(threadId);
      return (
        current.kind === "found" &&
        current.value.displayState === "idle" &&
        recovered === 1
      );
    }).catch(() => {
      throw new Error(
        JSON.stringify({ recovered, current: restarted.get(threadId) }),
      );
    });
    expect(restarted.history(threadId).map((item) => item.kind)).toEqual([
      "assistant",
    ]);
    expect(restarted.history(threadId)[0]?.body.text).toBe("Recovered");
    await restarted.close();
    persistence.close();
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  it("bounds model admission and releases a frozen target when the queue is full", async () => {
    const persistence = testPersistence();
    const contexts = new ContextService(persistence);
    let completeCalls = 0;
    let releasedTargets = 0;
    let firstStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const models: ModelPort = {
      resolve: () => ({
        instance: {
          id: "provider",
          typeId: "openai-compatible",
          label: "provider",
          revision: "1" as Revision,
          baseUrl: "http://localhost",
          protocol: "chat-completions",
          models: ["model"],
          credentialConfigured: false,
        },
        model: {
          id: "model",
          name: "model",
          label: "model",
          protocol: "chat-completions",
          supportsImages: false,
          parameterSchema: { type: "object" },
        },
      }),
      freeze: (id) => `target/${id}`,
      releaseFrozenTarget: () => {
        releasedTargets++;
      },
      complete: async (_request, control) => {
        completeCalls++;
        firstStarted();
        return await new Promise<never>((_resolve, reject) => {
          if (control.signal.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
          }
          control.signal.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      },
    };
    const coordinator = new ThreadCoordinator({
      persistence,
      ports: {
        context: contexts,
        models,
        dispatcher: { freezeTools: () => [], dispatch: async () => [] },
      },
      maxModelConcurrency: 1,
    });

    try {
      for (let index = 0; index < 130; index++) {
        const created = coordinator.create(context(`queue-create-${index}`), {
          title: `Queue ${index}`,
          modelSelection: selection,
        });
        if (created.kind !== "committed") throw Error("thread create failed");
        coordinator.submit(context(`queue-submit-${index}`), {
          threadId: created.value.threadId,
          messageId: `queue-message-${index}`,
          text: "start",
          origin: { kind: "user" },
        });
        if (index === 0) await started;
      }

      await waitFor(() => releasedTargets === 1);
      expect(completeCalls).toBe(1);
      expect(releasedTargets).toBe(1);
    } finally {
      await coordinator.close();
      persistence.close();
      for (const dir of dirs.splice(0))
        rmSync(dir, { recursive: true, force: true });
    }
  });
  it("bounds paused inbox bytes and count without losing accepted identities or blocking control", async () => {
    const persistence = testPersistence();
    const models: ModelPort = {
      resolve: () => ({
        instance: {
          id: "p",
          typeId: "openai-compatible",
          label: "P",
          revision: "1",
          baseUrl: "http://localhost",
          protocol: "chat-completions",
          models: ["m"],
          credentialConfigured: false,
        },
        model: {
          id: "m",
          name: "M",
          label: "M",
          protocol: "chat-completions",
          supportsImages: false,
          parameterSchema: {},
        },
      }),
      freeze: (id) => id,
      complete: async () => {
        throw new Error("Paused inbox must not invoke model");
      },
    };
    const coordinator = new ThreadCoordinator({
      persistence,
      autoStart: false,
      maxPendingMessages: 2,
      maxPendingBytes: 6,
      maxMessageBytes: 4,
      ports: {
        context: new ContextService(persistence),
        models,
        dispatcher: { freezeTools: () => [], dispatch: async () => [] },
      },
    });
    try {
      expect(
        coordinator.create(context("inbox-create"), {
          threadId: "bounded",
          title: "Bounded",
          modelSelection: selection,
        }).kind,
      ).toBe("committed");
      coordinator.pause(context("inbox-pause"), "bounded");
      const submit = (operationId: string, messageId: string, text: string) =>
        coordinator.submit(context(operationId), {
          threadId: "bounded",
          messageId,
          text,
          origin: { kind: "user" },
        });
      expect(submit("first", "one", "abc").kind).toBe("committed");
      expect(submit("bytes", "bad-bytes", "defg")).toMatchObject({
        kind: "rejected",
        error: { code: "runtime.inbox_full" },
      });
      expect(submit("second", "two", "def").kind).toBe("committed");
      expect(submit("count", "three", "x")).toMatchObject({
        kind: "rejected",
        error: { code: "runtime.inbox_full" },
      });
      expect(submit("retry-first", "one", "abc").kind).toBe("committed");
      expect(submit("oversize", "four", "12345")).toMatchObject({
        kind: "rejected",
        error: { code: "runtime.message_bytes" },
      });
      expect(submit("empty", "empty", "")).toMatchObject({
        kind: "rejected",
        error: { code: "runtime.message_invalid" },
      });
      expect(coordinator.inboxPendingIds("bounded")).toEqual(["one", "two"]);
      expect(
        coordinator.interrupt(context("inbox-interrupt"), "bounded").kind,
      ).toBe("committed");
    } finally {
      await coordinator.close();
      persistence.close();
      for (const dir of dirs.splice(0))
        rmSync(dir, { recursive: true, force: true });
    }
  });
});
