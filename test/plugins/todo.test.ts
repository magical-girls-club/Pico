import { describe, expect, it } from "vitest";
import { openPersistence } from "../../src/persistence/index.js";
import { PluginStateStore } from "../../src/plugins/state.js";
import { TodoPlugin } from "../../src/plugins/todo.js";
import type { PluginServices } from "../../src/plugins/contracts.js";
import type { CommandContext } from "../../src/contracts/common.js";
import { DomainError } from "../../src/codec/errors.js";

describe("Todo owner", () => {
  it("applies revisioned batches and preserves tasks when deleting a phase", () => {
    const persistence = openPersistence({ path: ":memory:" }),
      state = new PluginStateStore(persistence),
      context = {
        operationId: "edit-1",
        actor: { kind: "user" as const, principalId: "user" },
        receiverAuthority: persistence.authority,
        requiredContract: { name: "thread", major: 1 },
      },
      services = {
        persistence,
        state,
        models: {} as PluginServices["models"],
        auxModel: {} as PluginServices["auxModel"],
        dispatcher: {} as PluginServices["dispatcher"],
        permissions: {} as PluginServices["permissions"],
        repository: (id: string) => persistence.owner(`plugin.${id}`),
        context: {} as PluginServices["context"],
        threads: () => undefined as never,
        projects: { get: () => undefined, forThread: () => undefined },
        secrets: {
          put: () => ({ ref: "x", revision: "1" }),
          resolve: async () => undefined,
          remove: () => undefined,
        },
        leases: {
          renew: async () => undefined,
          release: async () => undefined,
        },
      } satisfies PluginServices;
    try {
      const plugin = new TodoPlugin(services);
      state.register(plugin.runtime.manifest);
      const created = plugin.edit(
        "thread-a" as never,
        "0" as never,
        [
          { op: "add_phase", client_ref: "phase-1", title: "Build" },
          {
            op: "add",
            phase_id: "phase-1",
            client_ref: "task-1",
            title: "Implement",
          },
          { op: "add", title: "Independent follow-up" },
        ],
        context as CommandContext,
      );
      expect(created.revision).toBe("1");
      expect(created.phases[0]?.tasks).toHaveLength(1);
      expect(created.tasks).toHaveLength(1);
      expect(() =>
        plugin.edit(
          "thread-a" as never,
          "0" as never,
          [{ op: "set_status", id: "task-1", status: "done" }],
          { ...context, operationId: "stale" },
        ),
      ).toThrow(DomainError);
      const phaseId = created.phases[0]!.id,
        afterDelete = plugin.edit(
          "thread-a" as never,
          created.revision,
          [{ op: "delete", id: phaseId }],
          { ...context, operationId: "edit-2" },
        );
      expect(afterDelete.phases).toHaveLength(0);
      expect(afterDelete.tasks.map((t) => t.title)).toContain("Implement");
      expect(afterDelete.tasks.map((t) => t.title)).toContain(
        "Independent follow-up",
      );
      expect(() =>
        plugin.edit(
          "thread-a" as never,
          afterDelete.revision,
          [{ op: "add", title: "Blocked without reason", status: "blocked" }],
          { ...context, operationId: "edit-3" },
        ),
      ).toThrow(/blocker/);
      expect(plugin.list("thread-a", true).tasks).toHaveLength(2);
    } finally {
      persistence.close();
    }
  });
});
