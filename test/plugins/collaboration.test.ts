import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { FixedToolCall } from "../../src/contracts/tool.js";
import type { PluginServices } from "../../src/plugins/contracts.js";
import { CollaborationPlugin } from "../../src/plugins/collaboration.js";
import { openPersistence } from "../../src/persistence/index.js";

describe("Collaboration tools", () => {
  it("sends normal messages only within the owned Project or Thread tree", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pico-collab-")),
      persistence = openPersistence({ path: join(dir, "runtime.sqlite") }),
      submit = vi.fn((_ctx: unknown, _input: unknown) => ({
        kind: "committed" as const,
        operation: {
          owner: {
            moduleId: "runtime",
            entityType: "thread",
            entityId: "thread-2",
          },
          operationId: "message",
        },
        value: { messageId: "m", acceptedSeq: "1", inboxRevision: "1" },
        duplicate: false,
      }));
    const relations = new Map([
      [
        "thread-1",
        {
          threadId: "thread-1",
          parentThreadId: null,
          rootThreadId: "thread-1",
          projectId: "project-1",
          ownerPrincipalId: "user-1",
        },
      ],
      [
        "thread-2",
        {
          threadId: "thread-2",
          parentThreadId: "thread-1",
          rootThreadId: "thread-1",
          projectId: "project-1",
          ownerPrincipalId: "user-1",
        },
      ],
      [
        "thread-3",
        {
          threadId: "thread-3",
          parentThreadId: null,
          rootThreadId: "thread-3",
          projectId: "project-2",
          ownerPrincipalId: "user-2",
        },
      ],
    ]);
    const view = (threadId: string) => ({
      threadId,
      title: threadId,
      revision: "1",
      branchId: "main",
      loopEpoch: "0",
      displayState: "idle",
      blockers: [],
      inboxWatermark: "0",
      modelSelection: {
        instanceId: "p",
        modelId: "m",
        adapterId: "a",
        parameters: {},
      },
      createdAt: new Date().toISOString(),
      archived: false,
    });
    const services = {
        persistence,
        relationships: {
          get: (id: string) => relations.get(id),
          children: () => [view("thread-2")],
        },
        threads: () => ({
          get: (id: string) => ({ kind: "found", value: view(id) }),
          submit,
        }),
        projects: { get: () => undefined, forThread: () => undefined },
      } as unknown as PluginServices,
      plugin = new CollaborationPlugin(services),
      actor = {
        kind: "agent",
        principalId: "agent:thread-1",
        originOwner: {
          moduleId: "runtime",
          entityType: "thread",
          entityId: "thread-1",
        },
      };
    const call = (target: string): FixedToolCall =>
      ({
        executionId: `exec-${target}`,
        invocationId: "inv",
        batchId: "batch",
        callId: "call",
        actor,
        threadId: "thread-1",
        tool: { toolId: "pico.collaboration.send_thread_message" },
        actualArguments: {
          thread_id: target,
          message: "Please review this change.",
        },
        inputDigest: { algorithm: "sha256", value: "a".repeat(64) },
      }) as unknown as FixedToolCall;
    try {
      const allowed = await plugin.runtime.toolHandlers!.send_thread_message!(
        call("thread-2"),
        new AbortController().signal,
      );
      expect(allowed.status).toBe("completed");
      expect(submit).toHaveBeenCalledTimes(1);
      expect(submit.mock.calls[0]?.[1]).toMatchObject({
        threadId: "thread-2",
        messageId: "collab:exec-thread-2",
        text: "Please review this change.",
      });
      const denied = await plugin.runtime.toolHandlers!.send_thread_message!(
        call("thread-3"),
        new AbortController().signal,
      );
      expect(denied.status).toBe("failed");
      expect(submit).toHaveBeenCalledTimes(1);
    } finally {
      persistence.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
