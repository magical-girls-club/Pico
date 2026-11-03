import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderInstance } from "../../src/contracts/model.js";
import type { PluginServices } from "../../src/plugins/contracts.js";
import { OpenAiProviderPlugin } from "../../src/plugins/openai-provider.js";

afterEach(() => vi.unstubAllGlobals());
describe("OpenAI-compatible provider adapter", () => {
  it("discovers model ids with the configured authorization and resolves protocol endpoints", async () => {
    let adapter:
      | import("../../src/model/provider-adapters.js").ProviderAdapter
      | undefined;
    const services = {
      providerAdapters: {
        register: (
          _id: string,
          value: typeof adapter extends infer _
            ? import("../../src/model/provider-adapters.js").ProviderAdapter
            : never,
        ) => {
          adapter = value;
          return () => undefined;
        },
      },
      repository: () => ({
        list: () => [{ value: { ref: "secret:openai-current" } }],
      }),
      secrets: {
        resolve: async (ref: string, revision?: string) => ({
          value: "secret-value",
          revision: revision ?? "1",
        }),
      },
    } as unknown as PluginServices;
    const plugin = new OpenAiProviderPlugin(services);
    plugin.runtime.initialize?.(services);
    const fetcher = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        expect(String(url)).toBe("https://example.invalid/v1/models");
        expect((init?.headers as Record<string, string>).authorization).toBe(
          "Bearer secret-value",
        );
        return Response.json({
          data: [{ id: "model-a" }, { id: "model-b" }, { name: "ignored" }],
        });
      },
    );
    vi.stubGlobal("fetch", fetcher);
    try {
      const instance: ProviderInstance = {
        id: "p1",
        typeId: "openai-compatible",
        label: "Provider",
        revision: "1",
        baseUrl: "https://example.invalid/v1/chat/completions",
        protocol: "chat-completions",
        models: [],
        credentialRef: "secret:p1",
        credentialRevision: "2",
      };
      const models = await adapter!.listModels(
        instance,
        new AbortController().signal,
      );
      expect(models.map((x) => x.id)).toEqual(["model-a", "model-b"]);
      expect(adapter!.endpoint(instance, models[0]!)).toBe(
        "https://example.invalid/v1/chat/completions",
      );
      expect(plugin.runtime.secretReferences?.()).toEqual([
        "secret:openai-current",
      ]);
    } finally {
      plugin.runtime.dispose?.();
    }
  });
});
