import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandContext } from "../../src/contracts/common.js";
import type {
  PluginRuntime,
  PluginServices,
} from "../../src/plugins/contracts.js";
import { PluginHost } from "../../src/plugins/host.js";
import { openPersistence } from "../../src/persistence/index.js";

let cleanup: (() => void) | undefined;
afterEach(() => {
  cleanup?.();
  cleanup = undefined;
});

it("keeps opaque refs from disabled plugin runtimes in the host sweep set", async () => {
  const directory = mkdtempSync(join(tmpdir(), "pico-plugin-secret-refs-"));
  const persistence = openPersistence({
    path: join(directory, "runtime.sqlite"),
  });
  const host = new PluginHost({ persistence } as unknown as PluginServices);
  cleanup = () => {
    void host.close();
    persistence.close();
    rmSync(directory, { recursive: true, force: true });
  };
  let references = ["secret:provider", "secret:oauth"];
  const runtime: PluginRuntime = {
    manifest: {
      pluginId: "pico.secret-test",
      pluginVersion: "1.0.0",
      hostApi: { name: "pico.plugin-host", major: 1 },
      entrypoints: {},
      capabilities: [],
      stateSchemas: [],
      enabledByDefault: false,
    },
    secretReferences: () => references,
  };
  await host.register(runtime);
  expect(host.secretReferences()).toEqual(["secret:oauth", "secret:provider"]);

  const context: CommandContext = {
    operationId: "disable-secret-test",
    actor: { kind: "user", principalId: "test-user" },
    receiverAuthority: persistence.authority,
    requiredContract: { name: "pico.plugin-host", major: 1 },
  };
  expect(host.setEnabled(context, "pico.secret-test", false).kind).toBe(
    "committed",
  );
  references = ["secret:oauth"];
  expect(host.secretReferences()).toEqual(["secret:oauth"]);
});
