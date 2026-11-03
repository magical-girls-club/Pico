import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ContextReadView } from "../../src/context/contracts.js";
import type { FixedToolCall } from "../../src/contracts/tool.js";
import type { PluginServices } from "../../src/plugins/contracts.js";
import { ProjectContextPlugin } from "../../src/plugins/project-context.js";
import { openPersistence } from "../../src/persistence/index.js";

describe("Project Context memory", () => {
  it("records project facts only with evidence from the calling Thread and projects them back", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pico-project-context-")),
      persistence = openPersistence({ path: join(dir, "runtime.sqlite") }),
      source = {
        owner: {
          moduleId: "runtime",
          entityType: "thread",
          entityId: "thread-1",
        },
        itemId: "message-1",
        digest: { algorithm: "sha256", value: "a".repeat(64) },
      };
    const services = {
        persistence,
        repository: (id: string) => persistence.owner(`plugin.${id}`),
        projects: {
          get: (id: string) =>
            id === "project-1"
              ? { id, name: "Project One", context: "Use TypeScript." }
              : undefined,
          forThread: (id: string) =>
            id === "thread-1"
              ? {
                  id: "project-1",
                  name: "Project One",
                  context: "Use TypeScript.",
                }
              : undefined,
        },
        context: {
          readView: () => ({
            viewId: "view",
            threadId: "thread-1",
            branchId: "main",
            contextRevision: "1",
            inboxWatermark: "1",
            units: [],
            sources: [source],
          }),
        },
      } as unknown as PluginServices,
      plugin = new ProjectContextPlugin(services),
      call = {
        executionId: "exec-1",
        invocationId: "inv-1",
        batchId: "batch",
        callId: "call-1",
        actor: {
          kind: "agent",
          principalId: "agent:thread-1",
          originOwner: {
            moduleId: "runtime",
            entityType: "thread",
            entityId: "thread-1",
          },
        },
        threadId: "thread-1",
        tool: { toolId: "pico.project-context.project_memory_record" },
        actualArguments: {
          text: "The package owner is Platform.",
          category: "fact",
          source_items: ["message-1"],
        },
        inputDigest: { algorithm: "sha256", value: "b".repeat(64) },
      } as unknown as FixedToolCall;
    try {
      const result = await plugin.runtime.toolHandlers!.project_memory_record!(
        call,
        new AbortController().signal,
      );
      if (result.status !== "completed")
        throw new Error(JSON.stringify(result));
      const projection = await plugin.runtime.project!({
        threadId: "thread-1",
        actor: call.actor,
        context: {
          viewId: "view",
          threadId: "thread-1",
          branchId: "main",
          contextRevision: "1",
          inboxWatermark: "1",
          units: [],
          sources: [source],
        } as ContextReadView,
      });
      expect(projection[0]?.text).toContain("The package owner is Platform.");
      expect(projection[0]?.sources).toHaveLength(2);
    } finally {
      persistence.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
