import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  CommandContext,
  Revision,
  ThreadId,
} from "../../src/contracts/common.js";
import type { ModelCompletion, ModelPort } from "../../src/contracts/model.js";
import type { PluginServices } from "../../src/plugins/contracts.js";
import { PluginStateStore } from "../../src/plugins/state.js";
import { PermissionService } from "../../src/plugins/permissions.js";
import {
  ToolDispatcher,
  type ToolAdapterPort,
} from "../../src/plugins/tool-dispatcher.js";
import { PluginHost } from "../../src/plugins/host.js";
import { createBuiltinPlugins } from "../../src/plugins/index.js";
import { ThreadCoordinator } from "../../src/runtime/coordinator.js";
import { ContextService } from "../../src/context/service.js";
import { openPersistence } from "../../src/persistence/index.js";

const waitFor = async (fn: () => boolean) => {
  for (let i = 0; i < 200; i++) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("timed out waiting for Runtime");
};
describe("Runtime → ToolDispatcher → Goal plugin", () => {
  it("freezes the plugin handler, authorizes it, and persists goal_checkpoint output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pico-plugin-int-")),
      persistence = openPersistence({ path: join(dir, "runtime.sqlite") }),
      context = new ContextService(persistence);
    let coordinator: ThreadCoordinator, host: PluginHost;
    let count = 0;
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
        count++;
        return (
          count === 1
            ? {
                invocationId: request.invocationId,
                text: "Update goal",
                toolCalls: [
                  {
                    callId: "goal-call",
                    name: "goal_checkpoint",
                    arguments: {
                      action: "continue",
                      progress: "Implemented permissioned dispatcher",
                    },
                  },
                ],
                usage: {},
                finish: "completed",
              }
            : {
                invocationId: request.invocationId,
                text: "Goal progress saved.",
                toolCalls: [],
                usage: {},
                finish: "completed",
              }
        ) as ModelCompletion;
      },
    };
    const permissions = new PermissionService(persistence, {
        runtime: "allow",
      }),
      state = new PluginStateStore(persistence);
    const adapters: ToolAdapterPort = {
      runtime: (id, call, signal) => host.dispatchPluginTool(id, call, signal),
      executor: async () => {
        throw new Error("unexpected executor route");
      },
      mcp: async () => {
        throw new Error("unexpected MCP route");
      },
      hold: (call) => host.holdPluginTool(call),
      visible: (_thread, _actor, d) =>
        d.target.kind !== "runtime" ||
        !host.ownsToolHandler(d.target.handlerId) ||
        host.pluginToolEnabled(d.target.handlerId),
    };
    const dispatcher = new ToolDispatcher(persistence, permissions, adapters);
    const services: PluginServices = {
      persistence,
      state,
      models,
      auxModel: {
        invoke: async () => {
          throw new Error("unexpected auxiliary model call");
        },
      },
      dispatcher,
      permissions,
      repository: (id) => persistence.owner(`plugin.${id}`),
      context,
      threads: () => coordinator,
      projects: { get: () => undefined, forThread: () => undefined },
      secrets: {
        put: () => ({ ref: "unused", revision: "1" }),
        resolve: async () => undefined,
        remove: () => undefined,
      },
      leases: { renew: async () => undefined, release: async () => undefined },
    };
    host = new PluginHost(services);
    const builtins = createBuiltinPlugins(services, permissions);
    for (const runtime of builtins.runtimes) await host.register(runtime);
    coordinator = new ThreadCoordinator({
      persistence,
      ports: { context, models, dispatcher },
    });
    const ctx = (
      operationId: string,
      kind: "user" | "agent" = "user",
    ): CommandContext => ({
      operationId,
      actor: { kind, principalId: kind === "user" ? "user" : "assistant" },
      receiverAuthority: persistence.authority,
      requiredContract: { name: "thread", major: 1 },
    });
    try {
      const created = coordinator.create(ctx("create"), {
        title: "Goal integration",
        modelSelection: {
          instanceId: "provider",
          modelId: "model",
          adapterId: "chat-completions",
          parameters: {},
        },
      });
      expect(created.kind).toBe("committed");
      if (created.kind !== "committed")
        throw new Error("Thread creation failed");
      const threadId = created.value.threadId as ThreadId;
      await host.route("pico.goal", {
        method: "PUT",
        path: "/goal",
        actor: ctx("seed").actor,
        params: {},
        query: {},
        context: ctx("seed"),
        body: {
          threadId,
          text: "Finish dispatcher integration",
          constraints: "Use persistent state",
          completionCriteria: "A tool call updates progress",
        },
      });
      coordinator.submit(ctx("message"), {
        threadId,
        messageId: "message-1",
        text: "Continue the goal.",
        origin: { kind: "user" },
      });
      await waitFor(() =>
        coordinator
          .history(threadId, { limit: 20 })
          .some(
            (item) =>
              item.kind === "assistant" &&
              item.body.text === "Goal progress saved.",
          ),
      );
      const current = host.getState<{ text: string; recentProgress: string[] }>(
        "pico.goal",
        `thread/${threadId}`,
      );
      expect(current?.value.text).toBe("Finish dispatcher integration");
      expect(current?.value.recentProgress).toEqual([
        "Implemented permissioned dispatcher",
      ]);
      expect(count).toBe(2);
      const boundary = await builtins.continuation.boundary({
        threadId,
        closedInvocationId: "closed-1",
      });
      expect(boundary.required).toBe(true);
      expect(boundary.sources).toHaveLength(1);
      const repeated = await builtins.continuation.boundary({
        threadId,
        closedInvocationId: "closed-1",
      });
      expect(repeated).toEqual(boundary);
      const projected = await builtins
        .projection(host)
        .project({
          threadId,
          actor: ctx("projection", "agent").actor,
          context: context.readView({ threadId }),
        });
      expect(
        projected.contributions.some(
          (row) =>
            row.owner === "pico.goal" &&
            row.text.includes("Finish dispatcher integration"),
        ),
      ).toBe(true);
      expect(persistence.audit).toBeDefined();
    } finally {
      await coordinator.close();
      await host.close();
      persistence.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
