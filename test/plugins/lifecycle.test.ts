import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandContext } from "../../src/contracts/common.js";
import type {
  PluginProjectionContribution,
  PluginRuntime,
  PluginServices,
} from "../../src/plugins/contracts.js";
import type { ProviderAdapter } from "../../src/model/provider-adapters.js";
import { createModelService } from "../../src/model/service.js";
import { PluginHost } from "../../src/plugins/host.js";
import { OpenAiProviderPlugin } from "../../src/plugins/openai-provider.js";
import { openPersistence } from "../../src/persistence/index.js";

const dirs: string[] = [];
const close: Array<() => void> = [];
afterEach(() => {
  for (const stop of close.splice(0)) stop();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function runtime(
  label: string,
  initialize?: PluginRuntime["initialize"],
): PluginRuntime {
  const plugin: PluginRuntime = {
    manifest: {
      pluginId: "fixture.lifecycle",
      pluginVersion: label,
      hostApi: { name: "pico.plugin-host", major: 1 },
      entrypoints: {},
      capabilities: [],
      stateSchemas: [],
    },
    ...(initialize ? { initialize } : {}),
  };
  return plugin;
}

describe("PluginHost adapter registry lifecycle", () => {
  it("drops a projection result when its plugin generation changes while it is pending", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pico-plugin-projection-life-"));
    dirs.push(dir);
    const persistence = openPersistence({ path: join(dir, "runtime.sqlite") });
    const models = createModelService({
      persistence,
      secrets: {
        resolve: async () => {
          throw new Error("unused");
        },
      },
    });
    const services = {
      persistence,
      models,
      modelRegistrations: models,
    } as unknown as PluginServices;
    const host = new PluginHost(services);
    close.push(() => {
      void host.close();
      persistence.close();
    });
    let finish!: (rows: PluginProjectionContribution[]) => void;
    const projection = new Promise<PluginProjectionContribution[]>(
      (resolve) => {
        finish = resolve;
      },
    );
    const old = runtime("old");
    old.project = () => projection;
    await host.register(old);
    const pending = host.project({} as never);
    expect((await host.reload("fixture.lifecycle", runtime("new"))).kind).toBe(
      "committed",
    );
    finish([
      {
        owner: "fixture.lifecycle",
        placement: "after_history",
        text: "stale",
        sources: [],
      },
    ]);
    expect(await pending).toEqual([]);
  });

  it("stages the real OpenAI plugin registration despite its constructor-captured services", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pico-plugin-openai-life-"));
    dirs.push(dir);
    const persistence = openPersistence({ path: join(dir, "runtime.sqlite") });
    const models = createModelService({
      persistence,
      secrets: {
        resolve: async () => {
          throw new Error("unused");
        },
      },
    });
    const rootServices = {
      persistence,
      models,
      modelRegistrations: models,
      modelCatalog: {},
      providerAdapters: {
        register: (typeId: string, adapter: ProviderAdapter) =>
          models.registerProviderAdapter(typeId, adapter),
      },
    } as unknown as PluginServices;
    const host = new PluginHost(rootServices);
    close.push(() => {
      void host.close();
      persistence.close();
    });
    await host.register(new OpenAiProviderPlugin(rootServices).runtime);
    expect(
      (
        await host.reload(
          "pico.openai-provider",
          new OpenAiProviderPlugin(rootServices).runtime,
        )
      ).kind,
    ).toBe("committed");
  });

  it("reloads an idle provider registration and preserves the old registration after activation failure", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pico-plugin-life-"));
    dirs.push(dir);
    const persistence = openPersistence({ path: join(dir, "runtime.sqlite") });
    const models = createModelService({
      persistence,
      secrets: {
        resolve: async () => {
          throw new Error("unused");
        },
      },
      fetch: async () => {
        throw new Error("provider fallback must not run");
      },
    });
    models.registerModelAdapter({
      id: "test-core-model",
      protocols: ["chat-completions"],
    });
    const host = new PluginHost({
      persistence,
      models,
      modelRegistrations: models,
    } as unknown as PluginServices);
    close.push(() => {
      void host.close();
      persistence.close();
    });
    const adapter = (name: string): ProviderAdapter => ({
      id: "fixture-adapter",
      revision: name,
      listModels: async () => [
        {
          id: "model",
          name: "model",
          label: name,
          protocol: "chat-completions",
          supportsImages: false,
          parameterSchema: { type: "object" },
        },
      ],
      authorize: async () => ({ headers: {}, credentialConfigured: false }),
      endpoint: () => "http://127.0.0.1:9000/v1/chat/completions",
    });
    const install = (label: string, fail = false): PluginRuntime => {
      const plugin = runtime(label, (services) => {
        services.providerAdapters!.register(
          "openai-compatible",
          adapter(label),
        );
        if (fail) throw new Error("activation failed after staging");
      });
      plugin.contributions = {
        modelAdapters: [
          {
            id: "fixture-model-adapter",
            label: "Fixture model",
            description: "fixture",
            protocols: ["chat-completions"],
            parameterSchema: { type: "object" },
            controls: [],
            temperature: { supported: false },
          },
        ],
      };
      return plugin;
    };
    await host.register(install("one"));
    const context: CommandContext = {
      operationId: "put-provider",
      actor: { kind: "user", principalId: "test" },
      receiverAuthority: persistence.authority,
      requiredContract: { name: "model.provider", major: 1 },
    };
    models.putProvider(
      context,
      {
        id: "fixture",
        typeId: "openai-compatible",
        label: "fixture",
        revision: "1",
        baseUrl: "http://127.0.0.1:9000/v1",
        protocol: "chat-completions",
        models: [],
      },
      [],
    );
    const result = async (operationId: string) =>
      models.discoverModels({ ...context, operationId }, "fixture");
    const firstResult = await result("discover-one");
    if (firstResult.kind === "rejected")
      throw new Error(firstResult.error.code);
    expect(firstResult.kind).toBe("committed");
    expect(models.listCatalog().models[0]?.model.label).toBe("one");
    expect((await host.reload("fixture.lifecycle", install("two"))).kind).toBe(
      "committed",
    );
    await result("discover-two");
    expect(models.listCatalog().models[0]?.model.label).toBe("two");
    expect(
      (await host.reload("fixture.lifecycle", install("broken", true))).kind,
    ).toBe("rejected");
    await result("discover-three");
    expect(models.listCatalog().models[0]?.model.label).toBe("two");
    expect(models.listModelAdapters().map((item) => item.id)).toContain(
      "fixture-model-adapter",
    );
    const selection = {
      instanceId: "fixture",
      modelId: "model",
      adapterId: "test-core-model",
      parameters: {},
    };
    expect(() => models.resolve(selection)).not.toThrow();
    expect(
      host.setEnabled(
        { ...context, operationId: "disable-plugin" },
        "fixture.lifecycle",
        false,
      ).kind,
    ).toBe("committed");
    expect(() => models.resolve(selection)).toThrow();
    expect(models.listProviders()).toEqual([]);
    expect(models.listCatalog().models).toEqual([]);
    expect(
      host.setEnabled(
        { ...context, operationId: "enable-plugin" },
        "fixture.lifecycle",
        true,
      ).kind,
    ).toBe("committed");
    expect(() => models.resolve(selection)).not.toThrow();
    expect(models.listCatalog().models).toHaveLength(1);
  });
});
