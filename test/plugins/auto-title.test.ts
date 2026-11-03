import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { PluginServices } from "../../src/plugins/contracts.js";
import { AutoTitlePlugin } from "../../src/plugins/auto-title.js";
import { openPersistence } from "../../src/persistence/index.js";

describe("AutoTitle commit hook", () => {
  it("claims a first-response title durably and applies it once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pico-auto-title-")),
      persistence = openPersistence({ path: join(dir, "runtime.sqlite") }),
      invoke = vi.fn(async () => ({
        invocationId: "aux",
        text: "  Authenticated plugin tools  ",
        toolCalls: [],
        usage: {},
        finish: "completed" as const,
      })),
      rename = vi.fn((_ctx: unknown, _input: unknown) => ({
        kind: "committed" as const,
        operation: {
          owner: { moduleId: "runtime", entityType: "thread", entityId: "t1" },
          operationId: "rename",
        },
        value: {},
        duplicate: false,
      }));
    const thread = {
      threadId: "t1",
      title: "New Thread",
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
    };
    const services = {
      persistence,
      repository: (id: string) => persistence.owner(`plugin.${id}`),
      auxModel: { invoke },
      threads: () => ({
        get: () => ({ kind: "found" as const, value: thread }),
        rename,
      }),
    } as unknown as PluginServices;
    const plugin = new AutoTitlePlugin(services);
    try {
      const event = {
        threadId: "t1",
        invocationId: "first-assistant",
        firstUserMessage: "Help me finish the tool dispatcher",
        text: "The permissioned dispatcher is now working.",
      };
      await plugin.onAssistantCommitted(event);
      await plugin.onAssistantCommitted(event);
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(rename).toHaveBeenCalledTimes(1);
      expect(rename.mock.calls[0]?.[1]).toMatchObject({
        threadId: "t1",
        title: "Authenticated plugin tools",
      });
    } finally {
      persistence.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
