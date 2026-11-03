import { createHash, randomUUID } from "node:crypto";
import type { ModelDescriptor, ProviderInstance } from "../contracts/model.js";
import type { ProviderAdapter } from "../model/provider-adapters.js";
import type {
  PluginHttpRequest,
  PluginRuntime,
  PluginServices,
} from "./contracts.js";
import { DomainError } from "../codec/errors.js";
import { readResponseJson } from "../codec/http.js";
import type { Revision } from "../contracts/common.js";

const id = "pico.openai-provider";
const typeId = "openai-compatible";
type Protocol = "chat-completions" | "responses";
const parameterSchema = { type: "object", additionalProperties: true };
const parse = (v: unknown, existingLabel?: string) => {
  if (!v || typeof v !== "object" || Array.isArray(v))
    throw new DomainError(
      "validation",
      "provider.input",
      "Provider settings are invalid.",
    );
  const x = v as Record<string, unknown>,
    label =
      typeof x.label === "string" ? x.label.trim() : (existingLabel ?? "");
  if (!label || label.length > 120)
    throw new DomainError(
      "validation",
      "provider.label",
      "Provider name is required.",
    );
  if (typeof x.baseUrl !== "string" || x.baseUrl.length > 2048)
    throw new DomainError(
      "validation",
      "provider.url",
      "Enter a valid API base URL.",
    );
  let url: URL;
  try {
    url = new URL(x.baseUrl.trim());
  } catch {
    throw new DomainError(
      "validation",
      "provider.url",
      "Enter a valid API base URL.",
    );
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new DomainError(
      "validation",
      "provider.url",
      "Provider URL cannot contain credentials, query, or fragment.",
    );
  const protocol =
    x.protocol === "openai-chat-completions"
      ? "chat-completions"
      : x.protocol === "openai-responses"
        ? "responses"
        : x.protocol;
  if (protocol !== "chat-completions" && protocol !== "responses")
    throw new DomainError(
      "validation",
      "provider.protocol",
      "Choose a supported model protocol.",
    );
  if (
    !Array.isArray(x.models) ||
    x.models.length < 1 ||
    x.models.length > 500 ||
    x.models.some(
      (m) =>
        typeof m !== "string" ||
        !m.trim() ||
        m.length > 256 ||
        Array.from(m).some((c) => c.charCodeAt(0) < 32),
    )
  )
    throw new DomainError(
      "validation",
      "provider.models",
      "Enter between 1 and 500 valid model identifiers.",
    );
  const apiKey = x.apiKey;
  if (
    apiKey !== undefined &&
    (typeof apiKey !== "string" ||
      apiKey.length > 8192 ||
      /[\r\n]/.test(apiKey))
  )
    throw new DomainError("validation", "provider.key", "API key is invalid.");
  return {
    label,
    baseUrl: url.toString().replace(/\/+$/, ""),
    protocol: protocol as Protocol,
    models: [...new Set((x.models as string[]).map((m) => m.trim()))],
    apiKey: typeof apiKey === "string" ? apiKey.trim() : "",
  };
};
const descriptors = (models: string[], protocol: Protocol): ModelDescriptor[] =>
  models.map((name) => ({
    id: name,
    name,
    label: name,
    protocol,
    supportsImages: false,
    parameterSchema,
  }));
const endpointFor = (instance: ProviderInstance, model: ModelDescriptor) => {
  const base = instance.baseUrl.replace(/\/+$/, "");
  const suffix =
    model.protocol === "responses" ? "/responses" : "/chat/completions";
  return base.toLowerCase().endsWith(suffix) ? base : `${base}${suffix}`;
};
const stagedCredentialKey = (
  scope: string,
  operationId: string,
  value: string,
) => {
  const valueDigest = createHash("sha256").update(value).digest("hex");
  return `${scope}:stage:${createHash("sha256")
    .update(`${operationId}\u0000${valueDigest}`)
    .digest("hex")}`;
};

export class OpenAiProviderPlugin {
  readonly runtime: PluginRuntime;
  private unregister: (() => void) | undefined;
  constructor(private readonly services: PluginServices) {
    const adapter: ProviderAdapter = {
      id: "pico.openai-compatible",
      revision: "1",
      async listModels(instance, signal) {
        const base = instance.baseUrl.replace(/\/+$/, "");
        const endpoint = /\/(?:chat\/completions|responses)$/i.test(base)
          ? base.replace(/\/(?:chat\/completions|responses)$/i, "")
          : base;
        const authorization = instance.credentialRef
          ? await services.secrets.resolve(
              instance.credentialRef,
              instance.credentialRevision,
            )
          : undefined;
        const response = await fetch(`${endpoint}/models`, {
          signal,
          headers: {
            accept: "application/json",
            ...(authorization
              ? { authorization: `Bearer ${authorization.value}` }
              : {}),
          },
        });
        if (!response.ok)
          throw new DomainError(
            "unavailable",
            "provider.discovery_failed",
            `Provider model discovery returned HTTP ${response.status}.`,
          );
        const body = (await readResponseJson(response, 1024 * 1024)) as {
          data?: unknown;
          models?: unknown;
        };
        const entries = Array.isArray(body.data)
          ? body.data
          : Array.isArray(body.models)
            ? body.models
            : [];
        const names = entries.flatMap((entry) =>
          entry &&
          typeof entry === "object" &&
          typeof (entry as { id?: unknown }).id === "string"
            ? [(entry as { id: string }).id]
            : [],
        );
        if (!names.length)
          throw new DomainError(
            "unavailable",
            "provider.discovery_empty",
            "Provider returned no model identifiers.",
          );
        return [...new Set(names)].slice(0, 500).map((name) => ({
          id: name,
          name,
          label: name,
          protocol: instance.protocol,
          supportsImages: false,
          parameterSchema,
        }));
      },
      async authorize(instance, { signal }) {
        if (signal.aborted)
          throw new DOMException("The operation was aborted.", "AbortError");
        if (!instance.credentialRef)
          return { headers: {}, credentialConfigured: false };
        const secret = await services.secrets.resolve(
          instance.credentialRef,
          instance.credentialRevision,
        );
        if (!secret)
          throw new DomainError(
            "not_found",
            "provider.credential_missing",
            "Provider credential is unavailable.",
          );
        return {
          headers: { authorization: `Bearer ${secret.value}` },
          credentialConfigured: true,
          credentialRevision: secret.revision,
        };
      },
      endpoint: endpointFor,
    };
    this.runtime = {
      manifest: {
        pluginId: id,
        pluginVersion: "1.0.0",
        hostApi: { name: "pico.plugin-host", major: 1 },
        entrypoints: { runtime: "builtin:openai-provider", ui: "index.html" },
        uiAssetsRoot: "ui/pico.openai-provider",
        capabilities: ["model.provider.manage"],
        stateSchemas: [],
        contributions: [{ kind: "providerType", id: typeId }],
      },
      contributions: {
        providerTypes: [
          {
            id: typeId,
            label: "OpenAI-compatible",
            description: "Connect an OpenAI-compatible API.",
            addPage: "provider-add",
            editPage: "provider-add",
            protocols: ["chat-completions", "responses"],
            credentialMode: "optional",
          },
        ],
        ui: [
          {
            entryId: "webui",
            entry: "webui",
            entrypoint: "index.html",
            id: "openai-provider-add",
            label: "OpenAI-compatible",
            description: "Add or edit an OpenAI-compatible provider.",
            placement: "provider-settings",
            providerType: typeId,
            page: { id: "add", group: "Providers" },
          },
        ],
      },
      initialize: (pluginServices) => {
        if (pluginServices.providerAdapters)
          this.unregister = pluginServices.providerAdapters.register(
            typeId,
            adapter,
          );
      },
      dispose: () => {
        this.unregister?.();
        this.unregister = undefined;
      },
      secretReferences: () =>
        this.services
          .repository(id)
          .list<{ ref: string }>("credential/")
          .map((row) => row.value.ref),
      routes: [
        {
          method: "GET",
          path: "/instances",
          capability: "model.provider.manage",
          handle: () => this.uiList(),
        },
        {
          method: "POST",
          path: "/instances",
          capability: "model.provider.manage",
          handle: (r) => this.add(r),
        },
        {
          method: "PUT",
          path: "/instances",
          capability: "model.provider.manage",
          handle: (r) => this.update(r),
        },
        {
          method: "DELETE",
          path: "/instances",
          capability: "model.provider.manage",
          handle: (r) => this.remove(r),
        },
        {
          method: "POST",
          path: "/refresh",
          capability: "model.provider.manage",
          handle: (r) => this.refresh(r),
        },
        {
          method: "POST",
          path: "/clear-key",
          capability: "model.provider.manage",
          handle: (r) => this.clearKey(r),
        },
      ],
    };
  }
  private list() {
    return (this.services.modelCatalog?.listProviders() ?? []).filter(
      (x) => x.typeId === typeId,
    );
  }
  private uiList() {
    return this.list().map((x) => ({
      id: x.id,
      label: x.label,
      config: {
        baseUrl: x.baseUrl,
        protocol:
          x.protocol === "responses"
            ? "openai-responses"
            : "openai-chat-completions",
        models: x.models,
      },
      hasApiKey: x.credentialConfigured,
    }));
  }
  private add(r: PluginHttpRequest) {
    if (r.actor.kind !== "user")
      throw new DomainError(
        "forbidden",
        "provider.user_only",
        "Only a user can manage providers.",
      );
    const input = parse(r.body),
      instanceId = randomUUID(),
      key = `provider:${instanceId}:api-key`;
    const secret = input.apiKey
      ? this.services.secrets.put(
          stagedCredentialKey(key, r.context.operationId, input.apiKey),
          input.apiKey,
        )
      : undefined;
    const instance: ProviderInstance = {
      id: instanceId,
      typeId,
      label: input.label,
      revision: "0" as Revision,
      baseUrl: input.baseUrl,
      protocol: input.protocol,
      models: input.models,
      ...(secret
        ? { credentialRef: secret.ref, credentialRevision: secret.revision }
        : {}),
    };
    const result = this.admin().putProvider(
      r.context,
      instance,
      descriptors(input.models, input.protocol),
    );
    if (result.kind === "rejected" && secret)
      this.services.secrets.remove(secret.ref);
    if (result.kind === "committed" && secret)
      this.services
        .repository(id)
        .put(
          `credential/${instanceId}`,
          { ref: secret.ref, revision: secret.revision },
          null,
        );
    return result.kind === "rejected"
      ? result
      : { refreshFailed: false, instanceId, duplicate: result.duplicate };
  }
  private update(r: PluginHttpRequest) {
    if (r.actor.kind !== "user")
      throw new DomainError(
        "forbidden",
        "provider.user_only",
        "Only a user can manage providers.",
      );
    const instanceId = r.query.instanceId,
      old = this.list().find((x) => x.id === instanceId);
    if (!old)
      throw new DomainError(
        "not_found",
        "provider.not_found",
        "Provider instance was not found.",
      );
    const input = parse(r.body, old.label),
      credentialRow = this.services
        .repository(id)
        .get<{ ref: string; revision: string }>(`credential/${old.id}`),
      stored = credentialRow?.value,
      credential =
        typeof r.body.apiKey === "string" && r.body.apiKey
          ? this.services.secrets.put(
              stagedCredentialKey(
                `provider:${old.id}:api-key`,
                r.context.operationId,
                r.body.apiKey,
              ),
              r.body.apiKey,
            )
          : undefined;
    const instance: ProviderInstance = {
      id: old.id,
      typeId: old.typeId,
      label: input.label,
      revision: old.revision,
      baseUrl: input.baseUrl,
      protocol: input.protocol,
      models: input.models,
      ...(credential
        ? {
            credentialRef: credential.ref,
            credentialRevision: credential.revision,
          }
        : stored
          ? { credentialRef: stored.ref, credentialRevision: stored.revision }
          : {}),
    };
    const result = this.admin().putProvider(
      r.context,
      instance,
      descriptors(input.models, input.protocol),
      old.revision,
    );
    if (result.kind === "rejected" && credential)
      this.services.secrets.remove(credential.ref);
    if (result.kind === "committed" && credential)
      this.services
        .repository(id)
        .put(
          `credential/${old.id}`,
          { ref: credential.ref, revision: credential.revision },
          credentialRow?.revision ?? null,
        );
    if (
      result.kind === "committed" &&
      credential &&
      stored &&
      stored.ref !== credential.ref
    )
      this.services.secrets.remove(stored.ref);
    return result.kind === "rejected"
      ? result
      : {
          refreshFailed: false,
          instanceId: old.id,
          duplicate: result.duplicate,
        };
  }
  private remove(r: PluginHttpRequest) {
    if (r.actor.kind !== "user")
      throw new DomainError(
        "forbidden",
        "provider.user_only",
        "Only a user can manage providers.",
      );
    const old = this.list().find((x) => x.id === r.query.instanceId);
    if (!old)
      throw new DomainError(
        "not_found",
        "provider.not_found",
        "Provider instance was not found.",
      );
    const result = this.admin().removeProvider(r.context, old.id, old.revision);
    if (result.kind === "committed") {
      const stored = this.services
        .repository(id)
        .get<{ ref: string; revision: string }>(`credential/${old.id}`);
      if (stored) {
        this.services.secrets.remove(stored.value.ref);
        this.services
          .repository(id)
          .delete(`credential/${old.id}`, stored.revision);
      }
    }
    return result;
  }
  private refresh(r: PluginHttpRequest) {
    if (r.actor.kind !== "user")
      throw new DomainError(
        "forbidden",
        "provider.user_only",
        "Only a user can refresh providers.",
      );
    const instanceId = r.body.instanceId ?? r.query.instanceId;
    if (typeof instanceId !== "string")
      throw new DomainError(
        "validation",
        "provider.id",
        "instanceId is required.",
      );
    return this.admin()
      .discoverModels(r.context, instanceId)
      .then((reply) =>
        reply.kind === "rejected"
          ? reply
          : {
              refreshFailed: false,
              instance: this.uiList().find((x) => x.id === instanceId) ?? null,
            },
      );
  }
  private clearKey(r: PluginHttpRequest) {
    if (r.actor.kind !== "user")
      throw new DomainError(
        "forbidden",
        "provider.user_only",
        "Only a user can manage providers.",
      );
    const old = this.list().find((x) => x.id === r.body.instanceId);
    if (!old)
      throw new DomainError(
        "not_found",
        "provider.not_found",
        "Provider instance was not found.",
      );
    const current = this.services
        .repository(id)
        .get<{ ref: string; revision: string }>(`credential/${old.id}`),
      instance: ProviderInstance = {
        id: old.id,
        typeId: old.typeId,
        label: old.label,
        revision: old.revision,
        baseUrl: old.baseUrl,
        protocol: old.protocol,
        models: old.models,
      };
    const result = this.admin().putProvider(
      r.context,
      instance,
      descriptors(old.models, old.protocol),
      old.revision,
    );
    if (result.kind === "committed" && current) {
      this.services.secrets.remove(current.value.ref);
      this.services
        .repository(id)
        .delete(`credential/${old.id}`, current.revision);
    }
    return result;
  }
  private admin() {
    if (!this.services.modelCatalog)
      throw new DomainError(
        "unavailable",
        "provider.catalog_unavailable",
        "Model catalog administration is unavailable.",
      );
    return this.services.modelCatalog;
  }
}
