import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";
import type {
  CommandContext,
  JsonObject,
  Revision,
  SourceRef,
} from "../../src/contracts/common.js";
import type { ModelCompletion, ModelPort } from "../../src/contracts/model.js";
import type { PluginServices } from "../../src/plugins/contracts.js";
import { ContextService } from "../../src/context/service.js";
import { openPersistence } from "../../src/persistence/index.js";
import { PluginStateStore } from "../../src/plugins/state.js";
import { PermissionService } from "../../src/plugins/permissions.js";
import {
  ToolDispatcher,
  type ToolAdapterPort,
} from "../../src/plugins/tool-dispatcher.js";
import { PluginHost } from "../../src/plugins/host.js";
import { RollingContextPlugin } from "../../src/plugins/rolling-context.js";
const ctx = (
  p: ReturnType<typeof openPersistence>,
  operationId: string,
  kind: "user" | "agent" = "user",
): CommandContext => ({
  operationId,
  actor: {
    kind,
    principalId: kind === "user" ? "owner" : "agent:thread-1",
    ...(kind === "agent"
      ? {
          originOwner: {
            moduleId: "runtime",
            entityType: "thread",
            entityId: "thread-1",
          },
        }
      : {}),
  },
  receiverAuthority: p.authority,
  requiredContract: { name: "pico.plugin-host", major: 1 },
});
describe("Rolling Context", () => {
  it("summarizes at the next primary boundary, warms by cost gate, and pins via branch-local restore", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pico-rolling-")),
      p = openPersistence({ path: join(dir, "runtime.sqlite") }),
      context = new ContextService(p),
      selection = {
        instanceId: "provider-1",
        modelId: "model-1",
        adapterId: "chat-completions",
        parameters: {},
      };
    const model: ModelPort = {
      resolve: () => ({
        instance: {
          id: "provider-1",
          typeId: "openai-compatible",
          label: "Provider",
          revision: "1" as Revision,
          baseUrl: "http://localhost",
          protocol: "chat-completions",
          models: ["model-1"],
          credentialConfigured: false,
        },
        model: {
          id: "model-1",
          name: "model-1",
          label: "Model",
          protocol: "chat-completions",
          supportsImages: false,
          parameterSchema: { type: "object", additionalProperties: true },
        },
      }),
      freeze: (id) => id,
      complete: async (request) =>
        ({
          invocationId: request.invocationId,
          text: "short supported summary",
          toolCalls: [],
          usage: { inputTokens: 2, outputTokens: 4 },
          finish: "completed",
        }) as ModelCompletion,
    };
    const thread = {
      threadId: "thread-1",
      title: "Rolling test",
      revision: "1" as Revision,
      branchId: "main",
      loopEpoch: "0" as never,
      displayState: "idle" as const,
      blockers: [],
      inboxWatermark: "1" as never,
      modelSelection: selection,
      createdAt: new Date().toISOString(),
      archived: false,
    };
    const threads = {
      get: () => ({ kind: "found" as const, value: thread }),
      list: () => [thread],
      executionViews: () => [],
    };
    const relation = {
      threadId: "thread-1",
      parentThreadId: null,
      rootThreadId: "thread-1",
      projectId: null,
      ownerPrincipalId: "owner",
    };
    const leases = {
      renew: vi.fn(async () => {}),
      release: vi.fn(async () => {}),
    };
    const permission = new PermissionService(p, { runtime: "allow" });
    let host: PluginHost;
    const adapters: ToolAdapterPort = {
      runtime: (id, c, s) => host.dispatchPluginTool(id, c, s),
      executor: async () => ({
        status: "failed",
        error: {
          category: "unavailable",
          code: "not-used",
          message: "not used",
        },
        effectCertainty: "none",
      }),
      mcp: async () => ({
        status: "failed",
        error: {
          category: "unavailable",
          code: "not-used",
          message: "not used",
        },
        effectCertainty: "none",
      }),
      hold: (c) => host.holdPluginTool(c),
    };
    const dispatcher = new ToolDispatcher(p, permission, adapters);
    const services = {
      persistence: p,
      state: new PluginStateStore(p),
      models: model,
      auxModel: {
        invoke: vi.fn(async () => ({
          invocationId: "aux",
          text: "short supported summary",
          toolCalls: [],
          usage: { inputTokens: 2, outputTokens: 4 },
          finish: "completed",
        })),
      },
      dispatcher,
      permissions: permission,
      repository: (id: string) => p.owner(`plugin.${id}`),
      context,
      threads: () => threads,
      relationships: { get: () => relation, children: () => [] },
      projects: { get: () => undefined, forThread: () => undefined },
      secrets: {
        put: () => ({ ref: "unused", revision: "1" }),
        resolve: async () => undefined,
        remove: () => {},
      },
      leases,
      modelsInvocations: { forExecution: () => [] },
    } as unknown as PluginServices;
    host = new PluginHost(services);
    const plugin = new RollingContextPlugin(services);
    await host.register(plugin.runtime);
    const source: SourceRef = {
      owner: {
        moduleId: "runtime",
        entityType: "conversation",
        entityId: "thread-1",
      },
      itemId: "thread-1:1",
      digest: "a".repeat(64) as unknown as SourceRef["digest"],
    };
    context.appendMessage({
      threadId: "thread-1" as never,
      message: {
        messageId: "message-1",
        acceptedSeq: "1" as never,
        text: "Large user message ".repeat(80),
        source,
      },
    });
    context.openRound({
      threadId: "thread-1" as never,
      round: {
        roundId: "round-1",
        invocationId: "round-1",
        assistant: {
          text: "Completed tool results and findings. ".repeat(120),
        },
        slots: [],
        closed: true,
      },
    });
    try {
      const request = (
        operationId: string,
        body: Record<string, unknown> = {},
        query: Record<string, string> = { threadId: "thread-1" },
      ) =>
        ({
          method: "PUT",
          path: "/economics",
          actor: ctx(p, operationId).actor,
          params: {},
          query,
          body,
          context: ctx(p, operationId),
        }) as import("../../src/plugins/contracts.js").PluginHttpRequest;
      const saved = await host.route(
        "pico.rolling-context",
        request("economics", {
          threadId: "thread-1",
          provider: "provider-1",
          model: "model-1",
          inputPerMillion: 0,
          cachedInputPerMillion: 100,
          cacheWritePerMillion: 0,
          expectedFutureCalls: 10,
        }),
      );
      expect(saved).toMatchObject({ kind: "committed" });
      await plugin.beforePrimaryModel({
        threadId: "thread-1",
        actor: ctx(p, "primary", "agent").actor,
        selection,
      });
      const listed = (await host.route("pico.rolling-context", {
        ...request("segments"),
        method: "GET",
        path: "/segments",
        query: { threadId: "thread-1" },
      })) as {
        segments: Array<{
          id: string;
          summaryStatus: string;
          summary?: string;
          tier: string;
        }>;
      };
      expect(listed.segments[0]).toMatchObject({
        id: "round-1",
        summaryStatus: "completed",
        summary: "short supported summary",
        tier: "hot",
      });
      const warm = await host.route("pico.rolling-context", {
        ...request("warm", {
          threadId: "thread-1",
          action: "warm",
          segmentId: "round-1",
        }),
        method: "POST",
        path: "/action",
      });
      expect(warm).toMatchObject({ segment: { tier: "warm" } });
      expect(
        context
          .readView({ threadId: "thread-1" as never })
          .units.some((u) => u.kind === "summary"),
      ).toBe(true);
      const pin = await host.route("pico.rolling-context", {
        ...request("pin", {
          threadId: "thread-1",
          action: "pin",
          segmentId: "round-1",
        }),
        method: "POST",
        path: "/action",
      });
      expect(pin).toMatchObject({ segment: { tier: "hot" } });
      expect(
        context
          .readView({ threadId: "thread-1" as never })
          .units.some((u) => u.kind === "model_round"),
      ).toBe(true);
      expect(leases.renew).toHaveBeenCalled();
    } finally {
      await host.close();
      p.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
