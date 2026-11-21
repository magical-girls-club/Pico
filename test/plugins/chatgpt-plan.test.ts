import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CommandContext,
  JsonObject,
  Revision,
} from "../../src/contracts/common.js";
import type {
  ModelPort,
  ProviderInstance,
  ProviderInstanceView,
} from "../../src/contracts/model.js";
import type {
  PluginHttpRequest,
  PluginServices,
} from "../../src/plugins/contracts.js";
import { ChatGptPlanPlugin } from "../../src/plugins/chatgpt-plan.js";
import { openPersistence } from "../../src/persistence/index.js";

afterEach(() => vi.unstubAllGlobals());
describe("ChatGPT Plan provider OAuth", () => {
  it("persists a PKCE flow, validates the signed identity token, and registers discovered models", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pico-chatgpt-test-"));
    const persistence = openPersistence({ path: join(dir, "runtime.sqlite") });
    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const jwk = {
      ...publicKey.export({ format: "jwk" }),
      kid: "test-key",
      alg: "RS256",
    };
    const secrets = new Map<string, { value: string; revision: string }>();
    let provider: ProviderInstanceView | undefined;
    let adapter:
      | import("../../src/model/provider-adapters.js").ProviderAdapter
      | undefined;
    let started: { authorizationUrl: string; state: string };
    let operation = 0;
    const models = {} as ModelPort;
    const services = {
      persistence,
      state: {} as PluginServices["state"],
      models,
      auxModel: {
        invoke: async () => {
          throw new Error("unused");
        },
      },
      dispatcher: {} as PluginServices["dispatcher"],
      permissions: {} as PluginServices["permissions"],
      repository: (id: string) => persistence.owner(`plugin.${id}`),
      context: {} as PluginServices["context"],
      threads: () =>
        ({}) as PluginServices["threads"] extends () => infer T ? T : never,
      projects: { get: () => undefined, forThread: () => undefined },
      secrets: {
        put: (key: string, value: string) => {
          const ref = `secret:${key}`,
            revision = String(Number(secrets.get(ref)?.revision ?? 0) + 1);
          secrets.set(ref, { value, revision });
          return { ref, revision };
        },
        resolve: async (ref: string, revision?: string) => {
          const row = secrets.get(ref);
          return row && (revision === undefined || revision === row.revision)
            ? row
            : undefined;
        },
        replace: (ref: string, expectedRevision: string, value: string) => {
          const old = secrets.get(ref);
          if (!old || old.revision !== expectedRevision)
            throw new Error("CAS mismatch");
          const revision = String(Number(old.revision) + 1);
          secrets.set(ref, { value, revision });
          return { ref, revision };
        },
        remove: (ref: string) => {
          secrets.delete(ref);
        },
      },
      leases: { renew: async () => undefined, release: async () => undefined },
      modelCatalog: {
        listProviders: () => (provider ? [provider] : []),
        putProvider: (
          _ctx: CommandContext,
          instance: {
            id: string;
            typeId: "chatgpt-plan";
            label: string;
            revision: Revision;
            baseUrl: string;
            protocol: "responses";
            models: string[];
            credentialRef?: string;
            credentialRevision?: string;
          },
          descriptors: Array<{ id: string }>,
        ) => {
          provider = {
            ...instance,
            revision: String(Number(instance.revision) + 1) as Revision,
            credentialConfigured: Boolean(instance.credentialRef),
          };
          provider.models = descriptors.map((x) => x.id);
          return {
            kind: "committed" as const,
            operation: {
              owner: {
                moduleId: "model",
                entityType: "operation",
                entityId: `op-${++operation}`,
              },
              operationId: `op-${operation}`,
            },
            value: provider,
            duplicate: false,
          };
        },
        removeProvider: () => ({
          kind: "committed" as const,
          operation: {
            owner: {
              moduleId: "model",
              entityType: "operation",
              entityId: "remove",
            },
            operationId: "remove",
          },
          value: { removed: true as const },
          duplicate: false,
        }),
        discoverModels: async () => ({
          kind: "rejected" as const,
          error: {
            category: "unavailable" as const,
            code: "unused",
            message: "unused",
          },
        }),
      },
      providerAdapters: {
        register: (
          _typeId: string,
          value: import("../../src/model/provider-adapters.js").ProviderAdapter,
        ) => {
          adapter = value;
          return () => {
            adapter = undefined;
          };
        },
      },
    } satisfies PluginServices;
    const plugin = new ChatGptPlanPlugin(services);
    await plugin.runtime.initialize?.(services);
    const route = (path: string) =>
      plugin.runtime.routes!.find((r) => r.path === path)!;
    const ctx: CommandContext = {
      operationId: "op",
      actor: { kind: "user", principalId: "test" },
      receiverAuthority: persistence.authority,
      requiredContract: { name: "pico.plugin-host", major: 1 },
    };
    const request = (
      path: string,
      body: Record<string, unknown> = {},
    ): PluginHttpRequest => ({
      method: "POST",
      path,
      actor: ctx.actor,
      params: {},
      query: {},
      body: body as JsonObject,
      context: ctx,
    });
    const originalFetch = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        if (url === "https://auth.openai.com/.well-known/openid-configuration")
          return Response.json({
            issuer: "https://auth.openai.com",
            jwks_uri: "https://auth.openai.com/jwks",
          });
        if (url === "https://auth.openai.com/jwks")
          return Response.json({ keys: [jwk] });
        if (url === "https://auth.openai.com/api/accounts/oauth/token") {
          const form = new URLSearchParams(String(init?.body));
          if (form.get("grant_type") === "authorization_code") {
            const authorization = new URL(started.authorizationUrl);
            const claims = {
              iss: "https://auth.openai.com",
              aud: "oaiapp_test",
              sub: "subject-1",
              email: "user@example.invalid",
              exp: Math.floor(Date.now() / 1000) + 3600,
              nonce: authorization.searchParams.get("nonce"),
            };
            const part = (value: unknown) =>
              Buffer.from(JSON.stringify(value)).toString("base64url");
            const h = part({ alg: "RS256", kid: "test-key" }),
              p = part(claims),
              token = `${h}.${p}.${sign("RSA-SHA256", Buffer.from(`${h}.${p}`), privateKey).toString("base64url")}`;
            return Response.json({
              access_token: "access-1",
              refresh_token: "refresh-1",
              id_token: token,
              token_type: "Bearer",
              expires_in: 3600,
              scope:
                "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
            });
          }
          if (form.get("grant_type") === "refresh_token")
            return Response.json({
              access_token: "access-2",
              refresh_token: "refresh-2",
              token_type: "Bearer",
              expires_in: 3600,
              scope:
                "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
            });
          throw new Error("unexpected refresh");
        }
        if (url === "https://api.openai.com/v1/models")
          return Response.json({
            models: [
              {
                slug: "gpt-test",
                display_name: "GPT Test",
                visibility: "list",
              },
            ],
          });
        throw new Error(`unexpected fetch: ${url}`);
      },
    );
    try {
      started = (await route("/oauth/start").handle(
        request("/oauth/start"),
      )) as { authorizationUrl: string; state: string };
      const callback = `http://127.0.0.1:1455/auth/callback?code=one-time&state=${started.state}&client_id=oaiapp_test`;
      const result = (await route("/oauth/callback").handle(
        request("/oauth/callback", { callback_url: callback }),
      )) as { connected: boolean; provider: ProviderInstanceView };
      expect(result.connected).toBe(true);
      expect(result.provider.id).toBe("chatgpt-plan");
      expect(result.provider.models).toEqual(["gpt-test"]);
      expect(
        await route("/models").handle({
          ...request("/models"),
          method: "GET",
        }),
      ).toEqual([{ slug: "gpt-test", displayName: "gpt-test" }]);
      expect(adapter).toBeDefined();
      const credentialRef = [...secrets.keys()][0]!;
      expect(plugin.runtime.secretReferences?.()).toEqual([credentialRef]);
      expect(JSON.stringify(plugin.runtime.secretReferences?.())).not.toContain(
        "access-1",
      );
      const instance: ProviderInstance = {
        id: "chatgpt-plan",
        typeId: "chatgpt-plan",
        label: "ChatGPT Plan",
        revision: result.provider.revision,
        baseUrl: "https://api.openai.com/v1",
        protocol: "responses",
        models: ["gpt-test"],
        credentialRef,
        credentialRevision: "1",
      };
      const auth = await adapter!.authorize(instance, {
        signal: new AbortController().signal,
        forceRefresh: false,
      });
      expect(auth.headers.authorization).toBe("Bearer access-1");
      expect(auth.credentialConfigured).toBe(true);
      const refreshed = await adapter!.authorize(
        {
          ...instance,
          ...(auth.credentialRevision
            ? { credentialRevision: auth.credentialRevision }
            : {}),
        },
        { signal: new AbortController().signal, forceRefresh: true },
      );
      expect(refreshed.headers.authorization).toBe("Bearer access-2");
      expect(refreshed.credentialRevision).toBe("2");
    } finally {
      vi.stubGlobal("fetch", originalFetch);
      await plugin.runtime.dispose?.();
      persistence.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
