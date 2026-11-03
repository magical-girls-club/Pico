import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApplication } from "../../src/application/index.js";
import type { CommandContext } from "../../src/contracts/common.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe("builtin companion plugins", () => {
  it("registers workspace, help, and notes through the real application host", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pico-companions-"));
    directories.push(directory);
    const app = await createApplication({ dataDirectory: directory });
    try {
      const runtimes = app.builtins.runtimes;
      const workspace = runtimes.find(
        (item) => item.manifest.pluginId === "pico.workspace",
      );
      const help = runtimes.find(
        (item) => item.manifest.pluginId === "pico.commands",
      );
      const notes = runtimes.find(
        (item) => item.manifest.pluginId === "pico.example-notes",
      );
      expect(
        workspace?.manifest.tools?.map((tool) => tool.descriptor.name),
      ).toContain("workspace_info");
      expect(help?.manifest.commands?.map((item) => item.name)).toContain(
        "help",
      );
      expect(
        notes?.manifest.tools?.find(
          (tool) => tool.descriptor.name === "save_thread_note",
        )?.modelVisibleByDefault,
      ).toBe(false);
      expect(
        notes?.contributions?.ui?.some(
          (entry) => entry.slot === "thread.toolbar" && entry.label === "Notes",
        ),
      ).toBe(true);

      const context: CommandContext = {
        operationId: "companions-help-test",
        actor: { kind: "user", principalId: "test-user" },
        receiverAuthority: app.services.persistence.authority,
        requiredContract: { name: "pico.application", major: 1 },
      };
      const result = await app.plugins.execute({
        name: "help",
        arguments: "",
        commandContext: context,
        actor: context.actor,
      });
      expect(result.text).toContain("/help");
      expect(result.text).toContain("/workspace");
      expect(result.text).toContain("/notes");
    } finally {
      await app.close();
    }
  });
});
