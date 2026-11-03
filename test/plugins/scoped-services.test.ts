import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandContext } from "../../src/contracts/common.js";
import type {
  PluginManifest,
  PluginServices,
} from "../../src/plugins/contracts.js";
import { scopePluginServices } from "../../src/plugins/scoped-services.js";
import { PluginStateStore } from "../../src/plugins/state.js";
import { openPersistence } from "../../src/persistence/index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

const manifest = (pluginId: string): PluginManifest => ({
  pluginId,
  pluginVersion: "1.0.0",
  hostApi: { name: "pico.plugin-host", major: 1 },
  entrypoints: {},
  capabilities: [],
  stateSchemas: [
    {
      schemaId: "state.v1",
      revision: "1",
      dialect: "json-schema-draft-07",
      schema: {
        type: "object",
        properties: { value: { type: "string" } },
        required: ["value"],
        additionalProperties: false,
      },
    },
  ],
});

describe("plugin service scoping", () => {
  it("allows own state/repository access while rejecting cross-plugin and infrastructure namespaces", () => {
    const dir = mkdtempSync(join(tmpdir(), "pico-scoped-services-"));
    dirs.push(dir);
    const persistence = openPersistence({ path: join(dir, "runtime.sqlite") });
    const state = new PluginStateStore(persistence);
    state.register(manifest("pico.owner-a"));
    state.register(manifest("pico.owner-b"));
    const root = {
      persistence,
      state,
      repository: (pluginId: string) => persistence.owner(`plugin:${pluginId}`),
    } as unknown as PluginServices;
    const own = scopePluginServices(root, "pico.owner-a");
    const context: CommandContext = {
      operationId: "own-state",
      actor: { kind: "user", principalId: "test" },
      receiverAuthority: persistence.authority,
      requiredContract: { name: "pico.plugin-host", major: 1 },
    };

    expect(
      own.state.put(context, {
        pluginId: "pico.owner-a",
        key: "thread/t1",
        schemaId: "state.v1",
        value: { value: "owned" },
        expectedRevision: null,
      }).kind,
    ).toBe("committed");
    expect(
      own.state.get<{ value: string }>("pico.owner-a", "thread/t1")?.value
        .value,
    ).toBe("owned");
    own.repository("pico.owner-a").put("example", { ok: true }, null);

    expect(() => own.state.get("pico.owner-b", "thread/t1")).toThrow(/scope/i);
    expect(() => own.state.list("pico.owner-b")).toThrow(/scope/i);
    expect(() =>
      own.state.put(context, {
        pluginId: "pico.owner-b",
        key: "thread/t1",
        schemaId: "state.v1",
        value: { value: "forbidden" },
      }),
    ).toThrow(/scope/i);
    expect(() => own.repository("pico.owner-b")).toThrow(/scope/i);
    expect(() => own.persistence.owner("plugins")).toThrow(/scope/i);
    expect(() => own.persistence.owner("plugin:pico.owner-b")).toThrow(
      /scope/i,
    );
    expect(() =>
      own.persistence.notifications(persistence.notificationCursor()),
    ).toThrow(/capability/i);
    expect(() =>
      own.persistence.content.attach(
        { moduleId: "runtime", entityType: "thread", entityId: "t1" },
        "not-a-ref" as never,
        "test",
        "strong",
      ),
    ).toThrow(/capability/i);

    // Root services remain available to Application code that intentionally performs cross-owner reads.
    expect(root.state.get("pico.owner-a", "thread/t1")?.value).toEqual({
      value: "owned",
    });
    expect(root.repository("pico.owner-b").namespace).toBe(
      "plugin:pico.owner-b",
    );
    persistence.close();
  });
});
