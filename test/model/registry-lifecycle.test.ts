import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Persistence } from "../../src/contracts/persistence.js";
import type { Revision } from "../../src/contracts/common.js";
import { openPersistence } from "../../src/persistence/index.js";
import { createModelService } from "../../src/model/service.js";

const dirs: string[] = [];
const stores: Persistence[] = [];
function fixture(
  fetch: typeof globalThis.fetch = async () =>
    new Response(
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { status: 200 },
    ),
) {
  const dir = mkdtempSync(join(tmpdir(), "pico-model-registry-"));
  dirs.push(dir);
  const persistence = openPersistence({ path: join(dir, "runtime.sqlite") });
  stores.push(persistence);
  const service = createModelService({
    persistence,
    secrets: {
      resolve: async () => {
        throw new Error("unused");
      },
    },
    fetch,
  });
  const context = {
    operationId: "provider",
    actor: { kind: "runtime" as const, principalId: "test" },
    receiverAuthority: persistence.authority,
    requiredContract: { name: "model.provider", major: 1 },
  };
  service.putProvider(
    context,
    {
      id: "p",
      typeId: "openai-compatible",
      label: "test",
      revision: "1" as Revision,
      baseUrl: "http://127.0.0.1:9000/v1",
      protocol: "chat-completions",
      models: ["m"],
    },
    [
      {
        id: "m",
        name: "m",
        label: "m",
        protocol: "chat-completions",
        supportsImages: true,
        parameterSchema: { type: "object" },
      },
    ],
  );
  return { service, context };
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("plugin adapter registry lifecycle", () => {
  it("replaces an idle provider/model batch atomically and keeps the old batch after failed validation", () => {
    const { service } = fixture();
    const first = service.stagePluginRegistrations("fixture.plugin", 1);
    first.registerProviderAdapter("fixture-provider", {
      id: "fixture-provider",
      revision: "1",
      listModels: async () => [],
      authorize: async () => ({ headers: {}, credentialConfigured: false }),
      endpoint: () => "http://127.0.0.1:9000/v1/chat/completions",
    });
    first.registerModelAdapter({
      id: "fixture-model",
      protocols: ["chat-completions"],
    });
    first.commit();
    const failed = service.stagePluginRegistrations("fixture.plugin", 2);
    failed.registerModelAdapter({
      id: "fixture-model",
      protocols: ["chat-completions"],
    });
    failed.registerProviderAdapter("occupied", {
      id: "occupied",
      revision: "1",
      listModels: async () => [],
      authorize: async () => ({ headers: {}, credentialConfigured: false }),
      endpoint: () => "http://127.0.0.1",
    });
    const other = service.stagePluginRegistrations("other.plugin", 1);
    other.registerModelAdapter({
      id: "occupied-model",
      protocols: ["chat-completions"],
    });
    other.commit();
    // A conflict leaves the currently published generation intact.
    failed.registerModelAdapter({
      id: "occupied-model",
      protocols: ["chat-completions"],
    });
    expect(() => failed.commit()).toThrow();
    failed.discard();
    expect(service.listModelAdapters().map((item) => item.id)).toContain(
      "fixture-model",
    );
  });

  it("blocks new resolves while disabled and permits them again after re-enable", () => {
    const { service } = fixture();
    const stage = service.stagePluginRegistrations("fixture.plugin", 1);
    stage.registerModelAdapter({
      id: "fixture-model",
      protocols: ["chat-completions"],
    });
    stage.commit();
    const selection = {
      instanceId: "p",
      modelId: "m",
      adapterId: "fixture-model",
      parameters: {},
    };
    expect(service.resolve(selection).model.id).toBe("m");
    service.setPluginEnabled("fixture.plugin", false);
    expect(() => service.resolve(selection)).toThrow();
    service.setPluginEnabled("fixture.plugin", true);
    expect(service.resolve(selection).model.id).toBe("m");
  });

  it("holds the plugin busy lease through an accepted model call", async () => {
    let started!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { service } = fixture(async () => {
      started();
      await gate;
      return new Response(
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    });
    const stage = service.stagePluginRegistrations("fixture.plugin", 1);
    stage.registerModelAdapter({
      id: "fixture-model",
      protocols: ["chat-completions"],
    });
    stage.commit();
    const selection = {
      instanceId: "p",
      modelId: "m",
      adapterId: "fixture-model",
      parameters: {},
    };
    const invocationId = "active-call";
    const targetRef = service.freeze(invocationId, selection);
    const pending = service.complete(
      {
        invocationId,
        operationId: "active-op",
        purpose: "primary",
        selection,
        targetRef,
        prompt: { systemText: "", turns: [], tools: [], parameters: {} },
        inputDigest: { algorithm: "sha256", value: "a".repeat(64) },
        sources: [],
        applicationOwner: {
          moduleId: "runtime",
          entityType: "thread",
          entityId: "t",
        },
      },
      { signal: new AbortController().signal },
    );
    await entered;
    expect(service.pluginBusy("fixture.plugin")).toBe(true);
    expect(() =>
      service.stagePluginRegistrations("fixture.plugin", 2).commit(),
    ).toThrow();
    release();
    await pending;
    expect(service.pluginBusy("fixture.plugin")).toBe(false);
  });
});
