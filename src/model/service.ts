import type { ProviderAdapter } from "./provider-adapters.js";
import type { PluginModelRegistrationsPort } from "./plugin-registrations.js";
import { randomUUID, createHash } from "node:crypto";
import type {
  ModelCompletion,
  ModelDescriptor,
  ModelInvocation,
  ModelPort,
  ModelSelection,
  ProviderInstance,
  ProviderInstanceView,
  PromptCall,
  Usage,
  DraftEvent,
} from "../contracts/model.js";
import type {
  CommandContext,
  CommandReply,
  Revision,
  JsonObject,
} from "../contracts/common.js";
import type { Persistence } from "../contracts/persistence.js";
import { assertSchema, validateSchema } from "../codec/schema.js";
import { canonicalJson, parseJson } from "../codec/json.js";
import { DomainError, asContractError } from "../codec/errors.js";
import { nextCounter } from "../codec/id.js";
import { readResponseJson } from "../codec/http.js";
import { commandIntentDigest } from "../codec/intent.js";

export interface SecretResolver {
  resolve(
    ref: string,
    revision?: string,
  ): Promise<{ value: string; revision: string }>;
  refresh?(
    ref: string,
    expectedRevision?: string,
  ): Promise<{ value: string; revision: string }>;
  retain?(ref: string, revision: string, ownerId: string): void;
  release?(ownerId: string): void;
}
export interface ModelServiceOptions {
  persistence: Persistence;
  secrets: SecretResolver;
  fetch?: typeof fetch;
  retryDelayMs?: number;
  maxConcurrency?: number;
  maxQueue?: number;
  invocationTimeoutMs?: number;
  discoveryTimeoutMs?: number;
}
export interface ModelAdapterDefinition {
  id: string;
  protocols: Array<ProviderInstance["protocol"]>;
  parameterSchema?: JsonObject;
}
interface InvocationAttempt {
  attemptId: string;
  createdAt: string;
  finishedAt?: string;
  authorizationRevision?: string;
  status: "running" | "completed" | "failed" | "interrupted";
  resultDigest?: string;
  errorCode?: string;
  requestRef?: import("../contracts/common.js").ContentRef;
}
interface InvocationReceipt {
  invocationId: string;
  operationId: string;
  digest: string;
  status: "running" | "settled" | "failed" | "interrupted";
  resultRef?: import("../contracts/common.js").ContentRef;
  resultDigest?: string;
  usage?: Usage;
  finish?: ModelCompletion["finish"];
  error?: { code: string; message: string };
  attempts: InvocationAttempt[];
  createdAt?: string;
  finishedAt?: string;
  requestRef?: import("../contracts/common.js").ContentRef;
  applicationOwner?: import("../contracts/common.js").OwnerRef;
  primaryExecutionId?: string;
  selection?: ModelSelection;
  purpose?: string;
}
interface FrozenTarget {
  adapterRef?: string;
  modelAdapterRef: string;
  providerIncarnation: string;
  invocationId: string;
  selectionDigest: string;
  instance: ProviderInstance;
  model: ModelDescriptor;
}
const digest = (x: unknown) =>
  createHash("sha256").update(canonicalJson(x)).digest("hex");
const jsonObject = (value: unknown): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("model.invalid_json_object");
  return value as Record<string, unknown>;
};
const safeNum = (x: unknown): number | undefined =>
  typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : undefined;
async function withAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted)
    throw signal.reason ?? new DOMException("Aborted", "AbortError");
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        onAbort = () =>
          reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
function delayWithSignal(
  milliseconds: number,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    let abort: () => void;
    const cleanup = () => signal.removeEventListener("abort", abort);
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, milliseconds);
    abort = () => {
      clearTimeout(timer);
      cleanup();
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

export class ModelService implements ModelPort, PluginModelRegistrationsPort {
  private readonly repo;
  private readonly fetcher: typeof fetch;
  private readonly providerAdapters = new Map<
    string,
    {
      adapter: ProviderAdapter;
      active: number;
      generation: string;
      pluginId?: string;
    }
  >();
  private readonly modelAdapters = new Map<
    string,
    {
      definition: ModelAdapterDefinition;
      generation: string;
      pluginId?: string;
    }
  >();
  private readonly disabledPlugins = new Set<string>();
  private readonly pluginActive = new Map<string, number>();
  private readonly inFlight = new Map<
    string,
    { digest: string; promise: Promise<ModelCompletion> }
  >();
  private activeInvocations = 0;
  private readonly admissionQueue: Array<() => void> = [];
  constructor(private readonly options: ModelServiceOptions) {
    this.repo = options.persistence.owner("model");
    this.fetcher = options.fetch ?? fetch;
  }
  registerModelAdapter(definition: ModelAdapterDefinition): () => void {
    if (!definition.id || this.modelAdapters.has(definition.id)) {
      throw new DomainError(
        "conflict",
        "model.adapter_duplicate",
        "Model adapter is already registered.",
      );
    }
    const stored = structuredClone(definition);
    if (stored.parameterSchema) validateSchema(stored.parameterSchema, {});
    const registration = { definition: stored, generation: randomUUID() };
    this.modelAdapters.set(stored.id, registration);
    return () => {
      if (this.modelAdapters.get(stored.id) === registration)
        this.modelAdapters.delete(stored.id);
    };
  }
  /** Prepare a plugin's provider/model adapter registrations without exposing them. */
  stagePluginRegistrations(pluginId: string, generation: number) {
    const providers: Array<{
      typeId: string;
      adapter: ProviderAdapter;
      live?: {
        adapter: ProviderAdapter;
        active: number;
        generation: string;
        pluginId: string;
      };
    }> = [];
    const models: ModelAdapterDefinition[] = [];
    let finished = false;
    const assertOpen = () => {
      if (finished) throw new Error("model.registration_stage_closed");
    };
    return {
      registerProviderAdapter: (typeId: string, adapter: ProviderAdapter) => {
        assertOpen();
        if (providers.some((item) => item.typeId === typeId))
          throw new DomainError(
            "conflict",
            "provider.adapter_duplicate",
            "Provider adapter already registered.",
          );
        const item: (typeof providers)[number] = { typeId, adapter };
        providers.push(item);
        return () => {
          const index = providers.indexOf(item);
          if (index >= 0) providers.splice(index, 1);
          if (item.live && this.providerAdapters.get(typeId) === item.live)
            this.providerAdapters.delete(typeId);
        };
      },
      registerModelAdapter: (definition: ModelAdapterDefinition) => {
        assertOpen();
        if (models.some((item) => item.id === definition.id))
          throw new DomainError(
            "conflict",
            "model.adapter_duplicate",
            "Model adapter is already registered.",
          );
        const stored = structuredClone(definition);
        if (stored.parameterSchema) validateSchema(stored.parameterSchema, {});
        models.push(stored);
      },
      commit: () => {
        assertOpen();
        if (this.pluginBusy(pluginId))
          throw new DomainError(
            "busy",
            "plugin.busy",
            "Plugin has active model calls.",
          );
        for (const { typeId } of providers) {
          const current = this.providerAdapters.get(typeId);
          if (current && current.pluginId !== pluginId)
            throw new DomainError(
              "conflict",
              "provider.adapter_duplicate",
              "Provider adapter already registered.",
            );
        }
        for (const definition of models) {
          const current = this.modelAdapters.get(definition.id);
          if (current && current.pluginId !== pluginId)
            throw new DomainError(
              "conflict",
              "model.adapter_duplicate",
              "Model adapter is already registered.",
            );
        }
        for (const [typeId, registration] of this.providerAdapters)
          if (registration.pluginId === pluginId)
            this.providerAdapters.delete(typeId);
        for (const [id, registration] of this.modelAdapters)
          if (registration.pluginId === pluginId) this.modelAdapters.delete(id);
        for (const item of providers) {
          item.live = {
            adapter: item.adapter,
            active: 0,
            generation: `${generation}:${randomUUID()}`,
            pluginId,
          };
          this.providerAdapters.set(item.typeId, item.live);
        }
        for (const definition of models)
          this.modelAdapters.set(definition.id, {
            definition,
            generation: `${generation}:${randomUUID()}`,
            pluginId,
          });
        this.disabledPlugins.delete(pluginId);
        finished = true;
      },
      discard: () => {
        finished = true;
        providers.length = 0;
        models.length = 0;
      },
    };
  }
  pluginBusy(pluginId: string): boolean {
    return (
      (this.pluginActive.get(pluginId) ?? 0) > 0 ||
      [...this.providerAdapters.values()].some(
        (registration) =>
          registration.pluginId === pluginId && registration.active > 0,
      )
    );
  }
  setPluginEnabled(pluginId: string, enabled: boolean): void {
    if (enabled) this.disabledPlugins.delete(pluginId);
    else this.disabledPlugins.add(pluginId);
  }
  removePluginRegistrations(pluginId: string): void {
    if (this.pluginBusy(pluginId))
      throw new DomainError(
        "busy",
        "plugin.busy",
        "Plugin has active model calls.",
      );
    for (const [key, registration] of this.providerAdapters)
      if (registration.pluginId === pluginId) this.providerAdapters.delete(key);
    for (const [key, registration] of this.modelAdapters)
      if (registration.pluginId === pluginId) this.modelAdapters.delete(key);
    this.disabledPlugins.delete(pluginId);
  }
  listModelAdapters(): ModelAdapterDefinition[] {
    return [...this.modelAdapters.values()].map((value) =>
      structuredClone(value.definition),
    );
  }
  putProvider(
    context: CommandContext,
    instance: ProviderInstance,
    models: ModelDescriptor[],
    expectedRevision?: Revision,
  ): CommandReply<ProviderInstanceView> {
    return this.providerCommand(
      context,
      JSON.parse(
        JSON.stringify({
          kind: "put_provider",
          instance,
          models,
          ...(expectedRevision ? { expectedRevision } : {}),
        }),
      ),
      () => {
        if (
          models.length > 1024 ||
          new Set(models.map((model) => model.id)).size !== models.length
        ) {
          throw new DomainError(
            "validation",
            "model.provider_catalog",
            "Provider model catalog is invalid.",
          );
        }
        const current = this.repo.get<ProviderInstance>(
          `provider/${instance.id}`,
        );
        if (
          (expectedRevision && current?.value.revision !== expectedRevision) ||
          (!current && expectedRevision)
        )
          throw new DomainError(
            "conflict",
            "model.provider_revision_conflict",
            "Provider settings changed.",
          );
        const url = new URL(instance.baseUrl);
        if (
          !["http:", "https:"].includes(url.protocol) ||
          url.username ||
          url.password ||
          url.search ||
          url.hash
        )
          throw new DomainError(
            "validation",
            "model.provider_url_invalid",
            "Provider endpoint is invalid.",
          );
        for (const model of models) validateSchema(model.parameterSchema, {});
        const next = {
          ...structuredClone(instance),
          ...(instance.credentialRef === undefined &&
          current?.value.credentialRef
            ? {
                credentialRef: current.value.credentialRef,
                ...(current.value.credentialRevision
                  ? { credentialRevision: current.value.credentialRevision }
                  : {}),
              }
            : {}),
          revision: nextCounter(current?.value.revision ?? "0"),
        };
        if (
          next.credentialRef &&
          (!next.credentialRevision || !/^\d+$/.test(next.credentialRevision))
        ) {
          throw new DomainError(
            "validation",
            "model.credential_revision_required",
            "Provider credentials require a frozen decimal revision.",
          );
        }
        this.repo.put(
          `provider/${instance.id}`,
          next,
          current?.revision ?? null,
        );
        if (!this.repo.get<string>(`provider-incarnation/${instance.id}`)) {
          this.repo.put(
            `provider-incarnation/${instance.id}`,
            randomUUID(),
            null,
          );
        }
        const nextIds = new Set(models.map((m) => m.id));
        for (const row of this.repo.list<ModelDescriptor>(
          `descriptor/${instance.id}/`,
        ))
          if (!nextIds.has(row.value.id))
            this.repo.delete(row.key, row.revision);
        for (const model of models) {
          const key = `descriptor/${instance.id}/${model.id}`,
            old = this.repo.get<ModelDescriptor>(key);
          this.repo.put(key, model, old?.revision ?? null);
        }
        this.options.persistence.audit.record({
          owner: {
            moduleId: "model",
            entityType: "provider_instance",
            entityId: instance.id,
          },
          eventType: "model.provider.updated",
          operationId: context.operationId,
          actor: context.actor,
          summary: {
            revision: next.revision,
            typeId: next.typeId,
            modelCount: models.length,
            credentialConfigured: Boolean(next.credentialRef),
          },
          usageClass: "control",
        });
        return this.publicInstance(next);
      },
    );
  }
  removeProvider(
    context: CommandContext,
    instanceId: string,
    expectedRevision?: Revision,
  ): CommandReply<{ removed: true }> {
    return this.providerCommand(
      context,
      JSON.parse(
        JSON.stringify({
          kind: "remove_provider",
          instanceId,
          ...(expectedRevision ? { expectedRevision } : {}),
        }),
      ),
      () => {
        const row = this.repo.get<ProviderInstance>(`provider/${instanceId}`);
        if (!row)
          throw new DomainError(
            "not_found",
            "model.provider_not_found",
            "Provider instance not found.",
          );
        if (expectedRevision && row.value.revision !== expectedRevision)
          throw new DomainError(
            "conflict",
            "model.provider_revision_conflict",
            "Provider settings changed.",
          );
        this.repo.delete(row.key, row.revision);
        const incarnation = this.repo.get<string>(
          `provider-incarnation/${instanceId}`,
        );
        if (incarnation) {
          this.repo.put(
            `provider-revoked/${incarnation.value}`,
            { revokedAt: new Date().toISOString() },
            null,
          );
          this.repo.delete(incarnation.key, incarnation.revision);
        }
        for (const model of this.repo.list<ModelDescriptor>(
          `descriptor/${instanceId}/`,
        ))
          this.repo.delete(model.key, model.revision);
        this.options.persistence.audit.record({
          owner: {
            moduleId: "model",
            entityType: "provider_instance",
            entityId: instanceId,
          },
          eventType: "model.provider.removed",
          operationId: context.operationId,
          actor: context.actor,
          summary: { revision: row.value.revision },
          usageClass: "control",
        });
        return { removed: true };
      },
    );
  }
  private providerCommand<T>(
    context: CommandContext,
    intent: unknown,
    action: () => T,
  ): CommandReply<T> {
    const key = `provider-operation/${context.operationId}`;
    try {
      const intentDigest = commandIntentDigest(
        context,
        intent,
        this.options.persistence.authority,
      ).value;
      return this.options.persistence.transaction(() => {
        const old = this.repo.get<{
          intentDigest: string;
          reply: CommandReply<T>;
        }>(key)?.value;
        if (old) {
          if (old.intentDigest !== intentDigest)
            throw new DomainError(
              "conflict",
              "model.provider_operation_conflict",
              "Operation ID has a different provider intent.",
            );
          return { ...old.reply, duplicate: true } as CommandReply<T>;
        }
        try {
          const value = this.options.persistence.transaction(action);
          const reply: CommandReply<T> = {
            kind: "committed",
            operation: {
              owner: {
                moduleId: "model",
                entityType: "provider_operation",
                entityId: context.operationId,
              },
              operationId: context.operationId,
            },
            value,
            duplicate: false,
          };
          this.repo.put(key, { intentDigest, reply }, null);
          return reply;
        } catch (error) {
          const reply: CommandReply<T> = {
            kind: "rejected",
            error: asContractError(error),
          };
          this.repo.put(key, { intentDigest, reply }, null);
          this.options.persistence.audit.record({
            owner: {
              moduleId: "model",
              entityType: "provider_operation",
              entityId: context.operationId,
            },
            eventType: "model.provider.command_rejected",
            operationId: context.operationId,
            actor: context.actor,
            summary: { code: reply.error.code },
            usageClass: "control",
          });
          return reply;
        }
      });
    } catch (error) {
      return { kind: "rejected", error: asContractError(error) };
    }
  }
  registerProviderAdapter(
    typeId: string,
    adapter: ProviderAdapter,
  ): () => void {
    if (this.providerAdapters.has(typeId))
      throw new DomainError(
        "conflict",
        "provider.adapter_duplicate",
        "Provider adapter already registered.",
      );
    const registration = { adapter, active: 0, generation: randomUUID() };
    this.providerAdapters.set(typeId, registration);
    return () => {
      if (registration.active)
        throw new DomainError(
          "busy",
          "provider.adapter_busy",
          "Provider adapter has active calls.",
        );
      if (this.providerAdapters.get(typeId) === registration)
        this.providerAdapters.delete(typeId);
    };
  }
  async discoverModels(
    context: CommandContext,
    instanceId: string,
    control: { signal?: AbortSignal } = {},
  ) {
    const instance = this.repo.get<ProviderInstance>(
      `provider/${instanceId}`,
    )?.value;
    if (!instance)
      throw new DomainError(
        "not_found",
        "provider.missing",
        "Provider instance not found.",
      );
    const registration = this.providerAdapters.get(instance.typeId);
    if (
      registration?.pluginId &&
      this.disabledPlugins.has(registration.pluginId)
    )
      throw new DomainError(
        "unavailable",
        "provider.adapter_unavailable",
        "The Provider adapter is unavailable.",
      );
    const adapter = registration?.adapter;
    let models: ModelDescriptor[];
    const signal = AbortSignal.any([
      control.signal ?? new AbortController().signal,
      AbortSignal.timeout(this.options.discoveryTimeoutMs ?? 30_000),
    ]);
    if (adapter) {
      registration!.active++;
      try {
        models = await withAbort(
          adapter.listModels(structuredClone(instance), signal),
          signal,
        );
      } finally {
        registration!.active--;
      }
    } else {
      const secret = instance.credentialRef
        ? await withAbort(
            this.options.secrets.resolve(
              instance.credentialRef,
              instance.credentialRevision,
            ),
            signal,
          )
        : undefined;
      if (
        secret &&
        instance.credentialRevision &&
        secret.revision !== instance.credentialRevision
      ) {
        throw new DomainError(
          "conflict",
          "model.credential_revision_changed",
          "Provider credential changed before discovery.",
        );
      }
      const pendingResponse = this.fetcher(
        `${instance.baseUrl.replace(/\/$/, "")}/models`,
        {
          headers: secret ? { authorization: `Bearer ${secret.value}` } : {},
          signal,
          redirect: "error",
        },
      );
      void pendingResponse.then(
        (lateResponse) => {
          if (signal.aborted) void lateResponse.body?.cancel();
        },
        () => {},
      );
      const response = await withAbort(pendingResponse, signal);
      if (!response.ok) {
        await response.body?.cancel();
        throw new DomainError(
          "unavailable",
          "provider.discovery_http",
          "Provider model discovery failed.",
        );
      }
      const payload = (await readResponseJson(response, 1024 * 1024)) as {
        data?: Array<{ id?: unknown }>;
      };
      if (!Array.isArray(payload.data) || payload.data.length > 1024)
        throw new DomainError(
          "validation",
          "provider.discovery_shape",
          "Provider returned an invalid model list.",
        );
      models = payload.data.map((item) => {
        if (typeof item.id !== "string" || !item.id || item.id.length > 256)
          throw new DomainError(
            "validation",
            "provider.model_id",
            "Invalid model identifier.",
          );
        return {
          id: item.id,
          name: item.id,
          label: item.id,
          protocol: instance.protocol,
          supportsImages: true,
          parameterSchema: { type: "object", additionalProperties: true },
        };
      });
    }
    if (
      models.length > 1024 ||
      new Set(models.map((m) => m.id)).size !== models.length
    )
      throw new DomainError(
        "validation",
        "provider.model_catalog",
        "Invalid model catalog.",
      );
    return this.putProvider(
      context,
      { ...instance, models: models.map((m) => m.id) },
      models,
      instance.revision,
    );
  }
  listProviders(): ProviderInstanceView[] {
    return this.repo
      .list<ProviderInstance>("provider/")
      .filter((row) => this.providerAvailable(row.value))
      .map((x) => this.publicInstance(x.value));
  }
  listCatalog(): {
    instances: ProviderInstanceView[];
    models: Array<{ instance: ProviderInstanceView; model: ModelDescriptor }>;
  } {
    const instances = this.listProviders();
    return {
      instances,
      models: instances.flatMap((instance) =>
        this.repo
          .list<ModelDescriptor>(`descriptor/${instance.id}/`)
          .map((row) => ({ instance, model: row.value })),
      ),
    };
  }
  getProvider(instanceId: string): ProviderInstanceView | undefined {
    const value = this.repo.get<ProviderInstance>(
      `provider/${instanceId}`,
    )?.value;
    return value ? this.publicInstance(value) : undefined;
  }
  /** Opaque SecretStore reference names for root-owned reference aggregation. */
  secretReferences(): string[] {
    return [
      ...new Set(
        this.repo
          .list<ProviderInstance>("provider/")
          .map((row) => row.value.credentialRef)
          .filter((reference): reference is string => Boolean(reference)),
      ),
    ];
  }
  private publicInstance(instance: ProviderInstance): ProviderInstanceView {
    const { credentialRef, credentialRevision, ...safe } = instance;
    return { ...safe, credentialConfigured: Boolean(credentialRef) };
  }
  private providerAvailable(instance: ProviderInstance): boolean {
    const registration = this.providerAdapters.get(instance.typeId);
    return (
      !registration?.pluginId ||
      !this.disabledPlugins.has(registration.pluginId)
    );
  }
  private resolveFrozen(selection: ModelSelection): {
    instance: ProviderInstance;
    model: ModelDescriptor;
  } {
    const instance = this.repo.get<ProviderInstance>(
      `provider/${selection.instanceId}`,
    )?.value;
    const model = this.repo.get<ModelDescriptor>(
      `descriptor/${selection.instanceId}/${selection.modelId}`,
    )?.value;
    if (
      !instance ||
      !model ||
      !instance.models.includes(selection.modelId) ||
      instance.protocol !== model.protocol
    )
      throw new Error("model.selection_unavailable");
    return { instance, model };
  }
  freeze(invocationId: string, selection: ModelSelection): string {
    const key = `target/${invocationId}`,
      selectionDigest = digest(selection);
    const old = this.repo.get<FrozenTarget>(key)?.value;
    if (old) {
      if (old.selectionDigest !== selectionDigest)
        throw new Error("model.target_conflict");
      const receipt = this.repo.get<InvocationReceipt>(
        `invocation/${invocationId}`,
      )?.value;
      if (
        receipt?.status !== "settled" &&
        receipt?.status !== "failed" &&
        receipt?.status !== "interrupted"
      )
        this.options.persistence.transaction(() =>
          this.retainCredential(old.instance, invocationId),
        );
      return key;
    }
    const { instance, model } = this.resolveFrozen(selection);
    const incarnation = this.repo.get<string>(
      `provider-incarnation/${instance.id}`,
    )?.value;
    if (!incarnation)
      throw new DomainError(
        "expired",
        "model.provider_unavailable",
        "Provider instance is no longer available.",
      );
    const registeredAdapter = this.modelAdapters.get(selection.adapterId);
    if (
      !registeredAdapter ||
      (registeredAdapter.pluginId &&
        this.disabledPlugins.has(registeredAdapter.pluginId)) ||
      !registeredAdapter.definition.protocols.includes(model.protocol)
    )
      throw new Error("model.adapter_unavailable");
    assertSchema(
      registeredAdapter.definition.parameterSchema ?? {
        type: "object",
        additionalProperties: false,
      },
      selection.parameters,
    );
    assertSchema(model.parameterSchema, selection.parameters);
    if (
      instance.typeId === "chatgpt-plan" &&
      !this.providerAdapters.has(instance.typeId)
    ) {
      throw new DomainError(
        "unavailable",
        "provider.adapter_unavailable",
        "The frozen Provider adapter is unavailable.",
      );
    }
    const providerRegistration = this.providerAdapters.get(instance.typeId);
    if (
      providerRegistration?.pluginId &&
      this.disabledPlugins.has(providerRegistration.pluginId)
    )
      throw new DomainError(
        "unavailable",
        "provider.adapter_unavailable",
        "The frozen Provider adapter is unavailable.",
      );
    this.options.persistence.transaction(() => {
      this.repo.put(
        key,
        {
          invocationId,
          selectionDigest,
          ...(this.providerAdapters.get(instance.typeId)
            ? {
                adapterRef: `${this.providerAdapters.get(instance.typeId)!.adapter.id}@${this.providerAdapters.get(instance.typeId)!.adapter.revision}#${this.providerAdapters.get(instance.typeId)!.generation}`,
              }
            : {}),
          modelAdapterRef: `${selection.adapterId}#${registeredAdapter.generation}`,
          providerIncarnation: incarnation,
          instance: structuredClone(instance),
          model: structuredClone(model),
        },
        null,
      );
      this.retainCredential(instance, invocationId);
      this.options.persistence.audit.record({
        owner: {
          moduleId: "model",
          entityType: "target",
          entityId: invocationId,
        },
        eventType: "model.target.frozen",
        summary: {
          instanceId: instance.id,
          instanceRevision: instance.revision,
          modelId: model.id,
          protocol: model.protocol,
        },
        usageClass: "new_work",
      });
    });
    return key;
  }
  /** Explicit owner hook for an invocation target that was frozen but then discarded. */
  releaseFrozenTarget(invocationId: string): void {
    this.options.persistence.transaction(() => {
      const receipt = this.repo.get<InvocationReceipt>(
        `invocation/${invocationId}`,
      )?.value;
      if (receipt?.status === "running" || this.inFlight.has(invocationId))
        throw new DomainError(
          "busy",
          "model.target_in_use",
          "A running invocation still owns this frozen target.",
        );
      const target = this.repo.get<FrozenTarget>(`target/${invocationId}`);
      if (target) this.repo.delete(`target/${invocationId}`, target.revision);
      this.options.secrets.release?.(this.credentialOwner(invocationId));
      this.options.persistence.audit.record({
        owner: {
          moduleId: "model",
          entityType: "target",
          entityId: invocationId,
        },
        eventType: "model.target.released",
        summary: { hadTarget: Boolean(target) },
        usageClass: "control",
      });
    });
  }
  resolve(selection: ModelSelection): {
    instance: ProviderInstanceView;
    model: ModelDescriptor;
  } {
    const { instance, model } = this.resolveFrozen(selection);
    const providerRegistration = this.providerAdapters.get(instance.typeId);
    if (
      providerRegistration?.pluginId &&
      this.disabledPlugins.has(providerRegistration.pluginId)
    )
      throw new DomainError(
        "unavailable",
        "provider.adapter_unavailable",
        "The selected Provider adapter is unavailable.",
      );
    const registeredAdapter = this.modelAdapters.get(selection.adapterId);
    if (
      !registeredAdapter ||
      (registeredAdapter.pluginId &&
        this.disabledPlugins.has(registeredAdapter.pluginId)) ||
      !registeredAdapter.definition.protocols.includes(model.protocol)
    )
      throw new Error("model.adapter_unavailable");
    assertSchema(
      registeredAdapter.definition.parameterSchema ?? {
        type: "object",
        additionalProperties: false,
      },
      selection.parameters,
    );
    assertSchema(model.parameterSchema, selection.parameters);
    return { instance: this.publicInstance(instance), model };
  }
  async complete(
    request: ModelInvocation,
    control: { signal: AbortSignal; onDraft?: (event: DraftEvent) => void },
  ): Promise<ModelCompletion> {
    const identity = digest(
      JSON.parse(
        JSON.stringify({
          invocationId: request.invocationId,
          operationId: request.operationId,
          purpose: request.purpose,
          selection: request.selection,
          targetRef: request.targetRef,
          prompt: request.prompt,
          inputDigest: request.inputDigest,
          sources: request.sources,
          applicationOwner: request.applicationOwner,
          ...(request.primaryExecutionId
            ? { primaryExecutionId: request.primaryExecutionId }
            : {}),
        }),
      ),
    );
    const existing = this.inFlight.get(request.invocationId);
    if (existing) {
      if (existing.digest !== identity)
        return Promise.reject(
          new DomainError(
            "conflict",
            "model.invocation_conflict",
            "Invocation ID has different input.",
          ),
        );
      return existing.promise;
    }
    const target = this.repo.get<FrozenTarget>(request.targetRef)?.value;
    if (
      !target ||
      target.invocationId !== request.invocationId ||
      target.selectionDigest !== digest(request.selection)
    )
      return Promise.reject(
        new DomainError(
          "expired",
          "model.target_missing",
          "The frozen model target is unavailable.",
        ),
      );
    const modelRegistration = this.modelAdapters.get(
      request.selection.adapterId,
    );
    const providerRegistration = this.providerAdapters.get(
      target.instance.typeId,
    );
    const owners = new Set(
      [modelRegistration?.pluginId, providerRegistration?.pluginId].filter(
        (x): x is string => Boolean(x),
      ),
    );
    for (const owner of owners) {
      if (this.disabledPlugins.has(owner))
        return Promise.reject(
          new DomainError(
            "unavailable",
            "model.adapter_unavailable",
            "The selected model adapter is unavailable.",
          ),
        );
    }
    for (const owner of owners)
      this.pluginActive.set(owner, (this.pluginActive.get(owner) ?? 0) + 1);
    const promise = this.withAdmission(control.signal, async (signal) => {
      const onDraft = (event: DraftEvent) => {
        try {
          control.onDraft?.(event);
        } catch {
          /* Draft observers cannot fail model work. */
        }
      };
      return this.runComplete(request, { signal, onDraft });
    });
    this.inFlight.set(request.invocationId, { digest: identity, promise });
    try {
      return await promise;
    } finally {
      for (const owner of owners) {
        const active = (this.pluginActive.get(owner) ?? 1) - 1;
        if (active > 0) this.pluginActive.set(owner, active);
        else this.pluginActive.delete(owner);
      }
      if (this.inFlight.get(request.invocationId)?.promise === promise)
        this.inFlight.delete(request.invocationId);
      const receipt = this.repo.get<InvocationReceipt>(
        `invocation/${request.invocationId}`,
      )?.value;
      if (
        receipt &&
        (receipt.status === "settled" ||
          receipt.status === "failed" ||
          receipt.status === "interrupted")
      ) {
        try {
          this.options.persistence.transaction(() =>
            this.options.secrets.release?.(
              this.credentialOwner(request.invocationId),
            ),
          );
        } catch {
          /* A failed cleanup retains credentials safely for a later sweep. */
        }
      }
    }
  }
  private async withAdmission<T>(
    parentSignal: AbortSignal,
    action: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const timeout = AbortSignal.timeout(
      this.options.invocationTimeoutMs ?? 180_000,
    );
    const signal = AbortSignal.any([parentSignal, timeout]);
    await this.acquireSlot(signal);
    try {
      return await withAbort(action(signal), signal);
    } finally {
      this.activeInvocations--;
      this.admissionQueue.shift()?.();
    }
  }
  private async acquireSlot(signal: AbortSignal): Promise<void> {
    const maximum = this.options.maxConcurrency ?? 4;
    if (this.activeInvocations < maximum) {
      this.activeInvocations++;
      return;
    }
    if (this.admissionQueue.length >= (this.options.maxQueue ?? 128)) {
      throw new DomainError(
        "busy",
        "model.admission_full",
        "Model invocation queue is full.",
      );
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        const index = this.admissionQueue.indexOf(grant);
        if (index >= 0) this.admissionQueue.splice(index, 1);
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      };
      const grant = () => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        this.activeInvocations++;
        resolve();
      };
      this.admissionQueue.push(grant);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
  }
  private async runComplete(
    request: ModelInvocation,
    control: { signal: AbortSignal; onDraft?: (event: DraftEvent) => void },
  ): Promise<ModelCompletion> {
    const fixedDigest = digest(
      JSON.parse(
        JSON.stringify({
          invocationId: request.invocationId,
          operationId: request.operationId,
          purpose: request.purpose,
          selection: request.selection,
          targetRef: request.targetRef,
          prompt: request.prompt,
          inputDigest: request.inputDigest,
          sources: request.sources,
          applicationOwner: request.applicationOwner,
          ...(request.primaryExecutionId
            ? { primaryExecutionId: request.primaryExecutionId }
            : {}),
        }),
      ),
    );
    const key = `invocation/${request.invocationId}`;
    const frozen = this.repo.get<FrozenTarget>(request.targetRef)?.value;
    if (
      !frozen ||
      frozen.invocationId !== request.invocationId ||
      frozen.selectionDigest !== digest(request.selection)
    )
      throw new Error("model.target_missing");
    if (this.repo.get(`provider-revoked/${frozen.providerIncarnation}`)) {
      throw new DomainError(
        "expired",
        "model.provider_revoked",
        "Provider instance was removed after this target was frozen.",
      );
    }
    const activeModelAdapter = this.modelAdapters.get(
      request.selection.adapterId,
    );
    if (
      !activeModelAdapter ||
      frozen.modelAdapterRef !==
        `${request.selection.adapterId}#${activeModelAdapter.generation}`
    ) {
      throw new DomainError(
        "expired",
        "model.adapter_changed",
        "The frozen model adapter is unavailable.",
      );
    }
    const instance = structuredClone(frozen.instance),
      model = structuredClone(frozen.model);
    if (
      !model.supportsImages &&
      request.prompt.turns.some(
        (turn) =>
          (turn.kind === "message" && Boolean(turn.media?.length)) ||
          (turn.kind === "tool_result" && Boolean(turn.media?.length)),
      )
    )
      throw new Error("model.images_unsupported");
    const receipt: InvocationReceipt = {
      invocationId: request.invocationId,
      operationId: request.operationId,
      digest: fixedDigest,
      status: "running",
      attempts: [],
      createdAt: new Date().toISOString(),
      selection: request.selection,
      purpose: request.purpose,
      applicationOwner: request.applicationOwner,
      ...(request.primaryExecutionId
        ? { primaryExecutionId: request.primaryExecutionId }
        : {}),
    };
    const duplicateResult = this.options.persistence.transaction(() => {
      const old = this.repo.get<InvocationReceipt>(key)?.value;
      if (old) {
        if (
          old.operationId !== request.operationId ||
          old.digest !== fixedDigest
        )
          throw new Error("model.invocation_conflict");
        if (old.status === "settled" && old.resultRef)
          return this.readCompletion(old);
        throw new Error(
          old.status === "running"
            ? "model.invocation_in_progress"
            : (old.error?.code ?? "model.invocation_terminal"),
        );
      }
      receipt.requestRef = this.options.persistence.content.put(
        {
          moduleId: "model",
          entityType: "invocation",
          entityId: request.invocationId,
        },
        Buffer.from(canonicalJson(request)),
        "application/json",
        "model-input-diagnostic",
        "soft",
      );
      this.repo.put(key, receipt, null);
      if (request.primaryExecutionId) {
        this.repo.put(
          `execution/${request.primaryExecutionId}/${request.invocationId}`,
          { invocationId: request.invocationId },
          null,
        );
      }
      this.options.persistence.audit.record({
        owner: {
          moduleId: "model",
          entityType: "invocation",
          entityId: request.invocationId,
        },
        eventType: "model.invocation.accepted",
        operationId: request.operationId,
        inputDigest: { algorithm: "sha256", value: fixedDigest },
        usageClass: "new_work",
      });
      return undefined;
    });
    if (duplicateResult) return duplicateResult;
    const activeAdapter = this.providerAdapters.get(instance.typeId);
    if (activeAdapter) activeAdapter.active++;
    try {
      let authorization =
        !activeAdapter && instance.credentialRef
          ? await withAbort(
              this.options.secrets.resolve(
                instance.credentialRef,
                instance.credentialRevision,
              ),
              control.signal,
            )
          : undefined;
      if (
        authorization &&
        instance.credentialRevision &&
        authorization.revision !== instance.credentialRevision
      ) {
        throw new DomainError(
          "conflict",
          "model.credential_revision_changed",
          "Provider credential changed after selection was frozen.",
        );
      }
      let refreshed = false;
      if (!activeAdapter && instance.credentialRef && !authorization)
        throw new Error("model.credential_unavailable");
      const maxRetries = instance.typeId === "chatgpt-plan" ? 5 : 0;
      let result: ModelCompletion | undefined;
      for (let attemptIndex = 0; attemptIndex <= maxRetries; attemptIndex++) {
        if (control.signal.aborted)
          throw new DOMException("Aborted", "AbortError");
        const attemptId = randomUUID();
        const attemptRecord: InvocationAttempt = {
          attemptId,
          createdAt: new Date().toISOString(),
          ...(authorization
            ? { authorizationRevision: authorization.revision }
            : {}),
          status: "running",
        };
        receipt.attempts.push(attemptRecord);
        this.options.persistence.transaction(() => {
          this.repo.put(key, receipt);
          this.options.persistence.audit.record({
            owner: {
              moduleId: "model",
              entityType: "attempt",
              entityId: attemptId,
            },
            eventType: "model.attempt.started",
            operationId: request.operationId,
            attemptId,
            summary: {
              invocationId: request.invocationId,
              ...(attemptRecord.authorizationRevision
                ? {
                    authorizationRevision: attemptRecord.authorizationRevision,
                  }
                : {}),
            },
            usageClass: "new_work",
          });
        });
        try {
          result = await this.send(
            instance,
            model,
            request,
            authorization?.value,
            attemptId,
            control,
          );
          this.mergeAttemptMetadata(request.invocationId, attemptRecord);
          attemptRecord.status = "completed";
          attemptRecord.finishedAt = new Date().toISOString();
          attemptRecord.resultDigest = digest(result);
          this.options.persistence.transaction(() => {
            this.repo.put(key, receipt);
            this.options.persistence.audit.record({
              owner: {
                moduleId: "model",
                entityType: "attempt",
                entityId: attemptId,
              },
              eventType: "model.attempt.completed",
              operationId: request.operationId,
              attemptId,
              resultDigest: {
                algorithm: "sha256",
                value: attemptRecord.resultDigest!,
              },
              usageClass: "control",
            });
          });
          break;
        } catch (error) {
          this.mergeAttemptMetadata(request.invocationId, attemptRecord);
          const status = (error as Error & { status?: number }).status;
          const timedOut = control.signal.reason?.name === "TimeoutError";
          attemptRecord.status =
            control.signal.aborted && !timedOut ? "interrupted" : "failed";
          attemptRecord.finishedAt = new Date().toISOString();
          attemptRecord.errorCode = timedOut
            ? "model.deadline_exceeded"
            : status
              ? `model.http_${status}`
              : error instanceof DomainError
                ? error.code
                : "model.transport_error";
          this.options.persistence.transaction(() => {
            this.repo.put(key, receipt);
            this.options.persistence.audit.record({
              owner: {
                moduleId: "model",
                entityType: "attempt",
                entityId: attemptId,
              },
              eventType: "model.attempt.failed",
              operationId: request.operationId,
              attemptId,
              summary: { code: attemptRecord.errorCode! },
              usageClass: "control",
            });
          });
          if (
            !refreshed &&
            status === 401 &&
            instance.typeId === "chatgpt-plan" &&
            instance.credentialRef &&
            (this.options.secrets.refresh || activeAdapter)
          ) {
            if (attemptIndex >= maxRetries) throw error;
            if (activeAdapter) {
              const refreshedAuth = await withAbort(
                activeAdapter.adapter.authorize(instance, {
                  signal: control.signal,
                  forceRefresh: true,
                }),
                control.signal,
              );
              if (refreshedAuth.credentialRevision) {
                if (
                  instance.credentialRevision &&
                  BigInt(refreshedAuth.credentialRevision) <=
                    BigInt(instance.credentialRevision)
                ) {
                  throw new DomainError(
                    "conflict",
                    "model.credential_refresh_stale",
                    "Provider credential refresh did not advance its revision.",
                  );
                }
                instance.credentialRevision = refreshedAuth.credentialRevision;
                this.commitCredentialRevision(instance, request.invocationId);
              }
            } else {
              authorization = await withAbort(
                this.options.secrets.refresh!(
                  instance.credentialRef,
                  authorization?.revision,
                ),
                control.signal,
              );
              if (
                instance.credentialRevision &&
                (!/^\d+$/.test(authorization.revision) ||
                  BigInt(authorization.revision) <=
                    BigInt(instance.credentialRevision))
              ) {
                throw new DomainError(
                  "conflict",
                  "model.credential_refresh_stale",
                  "Credential refresh did not advance its revision.",
                );
              }
              instance.credentialRevision = authorization.revision;
              this.commitCredentialRevision(instance, request.invocationId);
            }
            refreshed = true;
            continue;
          }
          if (
            control.signal.aborted ||
            attemptIndex === maxRetries ||
            !this.retryable(error)
          )
            throw error;
          await delayWithSignal(
            this.options.retryDelayMs ?? 2000,
            control.signal,
          );
        }
      }
      if (!result) throw new Error("model.empty_transport");
      receipt.status = "settled";
      receipt.finishedAt = new Date().toISOString();
      receipt.resultRef = this.options.persistence.content.put(
        {
          moduleId: "model",
          entityType: "invocation_result",
          entityId: request.invocationId,
        },
        Buffer.from(canonicalJson(result)),
        "application/json",
        "model completion for idempotent replay",
        "strong",
      );
      receipt.resultDigest = digest(result);
      receipt.usage = result.usage;
      receipt.finish = result.finish;
      this.options.persistence.transaction(() => {
        this.repo.put(key, receipt);
        this.options.persistence.audit.record({
          owner: {
            moduleId: "model",
            entityType: "invocation",
            entityId: request.invocationId,
          },
          eventType: "model.invocation.settled",
          operationId: request.operationId,
          resultDigest: { algorithm: "sha256", value: digest(result) },
          summary: { finish: result.finish, attempts: receipt.attempts.length },
          usageClass: "control",
        });
      });
      return result;
    } catch (error) {
      const timedOut = control.signal.reason?.name === "TimeoutError";
      receipt.status =
        control.signal.aborted && !timedOut ? "interrupted" : "failed";
      receipt.finishedAt = new Date().toISOString();
      receipt.error = {
        code: timedOut
          ? "model.deadline_exceeded"
          : control.signal.aborted
            ? "model.interrupted"
            : error instanceof DomainError
              ? error.code
              : "model.transport_failed",
        message:
          error instanceof DomainError
            ? error.message.slice(0, 200)
            : "Provider request failed.",
      };
      this.options.persistence.transaction(() => {
        this.repo.put(key, receipt);
        this.options.persistence.audit.record({
          owner: {
            moduleId: "model",
            entityType: "invocation",
            entityId: request.invocationId,
          },
          eventType: `model.invocation.${receipt.status}`,
          operationId: request.operationId,
          summary: { code: receipt.error!.code },
          usageClass: "control",
        });
      });
      throw error;
    } finally {
      if (activeAdapter) activeAdapter.active--;
    }
  }
  diagnosticsForExecution(
    executionId: string,
    applicationOwner: import("../contracts/common.js").OwnerRef,
  ) {
    const receipts = this.repo
      .list<{ invocationId: string }>(`execution/${executionId}/`)
      .map(
        (row) =>
          this.repo.get<InvocationReceipt>(
            `invocation/${row.value.invocationId}`,
          )?.value,
      )
      .filter((receipt): receipt is InvocationReceipt =>
        Boolean(
          receipt &&
          digest(receipt.applicationOwner) === digest(applicationOwner),
        ),
      );
    if (!receipts.length) return [];
    return receipts.map((receipt) => {
      let request: ModelInvocation | undefined;
      if (receipt.requestRef)
        try {
          request = parseJson(
            Buffer.from(
              this.options.persistence.content.read(receipt.requestRef, {
                moduleId: "model",
                entityType: "invocation",
                entityId: receipt.invocationId,
              }),
            ).toString("utf8"),
          ) as unknown as ModelInvocation;
        } catch {
          /* Diagnostics can expire independently of conversation history. */
        }
      const attempts = receipt.attempts.map(
        ({ authorizationRevision, requestRef, ...safe }) => {
          let providerRequest: unknown;
          if (requestRef) {
            try {
              providerRequest = parseJson(
                Buffer.from(
                  this.options.persistence.content.read(requestRef, {
                    moduleId: "model",
                    entityType: "attempt",
                    entityId: safe.attemptId,
                  }),
                ).toString("utf8"),
              );
            } catch {
              /* Per-attempt wire payloads have soft retention. */
            }
          }
          return {
            ...safe,
            ...(providerRequest === undefined ? {} : { providerRequest }),
          };
        },
      );
      return {
        invocationId: receipt.invocationId,
        primaryExecutionId: receipt.primaryExecutionId,
        status: receipt.status,
        createdAt: receipt.createdAt,
        finishedAt: receipt.finishedAt,
        attempts,
        ...(request ? { request } : {}),
        ...(receipt.resultRef ? { result: this.readCompletion(receipt) } : {}),
        ...(receipt.error ? { error: receipt.error } : {}),
        inputState: request ? "available" : "expired",
      };
    });
  }
  private readCompletion(receipt: InvocationReceipt): ModelCompletion {
    if (!receipt.resultRef)
      throw new DomainError(
        "expired",
        "model.result_missing",
        "The completed model result is unavailable.",
      );
    const bytes = this.options.persistence.content.read(receipt.resultRef, {
      moduleId: "model",
      entityType: "invocation_result",
      entityId: receipt.invocationId,
    });
    const value = parseJson(Buffer.from(bytes).toString("utf8"));
    return value as unknown as ModelCompletion;
  }
  usageEntries() {
    return this.repo.list<InvocationReceipt>("invocation/").flatMap((row) =>
      row.value.resultDigest
        ? [
            {
              invocationId: row.value.invocationId,
              owner: row.value.applicationOwner,
              selection: row.value.selection,
              purpose: row.value.purpose,
              primary: !!row.value.primaryExecutionId,
              usage: row.value.usage,
              createdAt: row.value.createdAt,
            },
          ]
        : [],
    );
  }
  private commitCredentialRevision(
    instance: ProviderInstance,
    invocationId?: string,
  ): void {
    if (
      !instance.credentialRevision ||
      !/^\d+$/.test(instance.credentialRevision)
    )
      throw new DomainError(
        "validation",
        "model.credential_revision",
        "Invalid credential revision.",
      );
    const current = this.repo.get<ProviderInstance>(`provider/${instance.id}`);
    if (!current || current.value.credentialRef !== instance.credentialRef)
      throw new DomainError(
        "conflict",
        "model.credential_changed",
        "Provider credentials changed after selection was frozen.",
      );
    if (current.value.credentialRevision === instance.credentialRevision)
      return;
    if (
      current.value.credentialRevision &&
      (!/^\d+$/.test(current.value.credentialRevision) ||
        BigInt(instance.credentialRevision) <=
          BigInt(current.value.credentialRevision))
    ) {
      throw new DomainError(
        "conflict",
        "model.credential_revision_conflict",
        "Provider credential revision did not advance.",
      );
    }
    const next = {
      ...current.value,
      credentialRevision: instance.credentialRevision,
    };
    this.options.persistence.transaction(() => {
      if (invocationId) this.retainCredential(instance, invocationId);
      this.repo.put(`provider/${instance.id}`, next, current.revision);
    });
  }
  private credentialOwner(invocationId: string): string {
    return `model.invocation:${invocationId}`;
  }
  private retainCredential(instance: ProviderInstance, invocationId: string) {
    if (instance.credentialRef && instance.credentialRevision)
      this.options.secrets.retain?.(
        instance.credentialRef,
        instance.credentialRevision,
        this.credentialOwner(invocationId),
      );
  }
  private mergeAttemptMetadata(
    invocationId: string,
    target: InvocationAttempt,
  ): void {
    const persisted = this.repo.get<InvocationReceipt>(
      `invocation/${invocationId}`,
    )?.value;
    const latest = persisted?.attempts.find(
      (attempt) => attempt.attemptId === target.attemptId,
    );
    if (!latest) return;
    if (latest.authorizationRevision)
      target.authorizationRevision = latest.authorizationRevision;
    else delete target.authorizationRevision;
    if (latest.requestRef) target.requestRef = latest.requestRef;
    else delete target.requestRef;
  }
  private retryable(error: unknown): boolean {
    return (
      error instanceof Error &&
      /transport|network|fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN/i.test(
        error.message,
      )
    );
  }
  private async send(
    instance: ProviderInstance,
    model: ModelDescriptor,
    request: ModelInvocation,
    secret: string | undefined,
    attemptId: string,
    control: { signal: AbortSignal; onDraft?: (event: DraftEvent) => void },
  ): Promise<ModelCompletion> {
    const adapterRegistration = this.providerAdapters.get(instance.typeId);
    const frozen = this.repo.get<FrozenTarget>(request.targetRef)?.value;
    const adapter = frozen?.adapterRef
      ? adapterRegistration?.adapter
      : undefined;
    if (
      frozen?.adapterRef &&
      (!adapter ||
        frozen.adapterRef !==
          `${adapter.id}@${adapter.revision}#${adapterRegistration?.generation}`)
    )
      throw new DomainError(
        "expired",
        "provider.adapter_changed",
        "The frozen Provider adapter is unavailable.",
      );
    const endpoint = adapter
      ? adapter.endpoint(instance, model)
      : instance.baseUrl.replace(/\/$/, "") +
        (instance.protocol === "responses"
          ? "/responses"
          : "/chat/completions");
    const endpointUrl = new URL(endpoint);
    if (
      !["http:", "https:"].includes(endpointUrl.protocol) ||
      endpointUrl.username ||
      endpointUrl.password ||
      endpointUrl.hash
    )
      throw new DomainError(
        "validation",
        "provider.endpoint",
        "Invalid Provider endpoint.",
      );
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "text/event-stream",
    };
    if (adapter) {
      const authorization = await withAbort(
        adapter.authorize(instance, {
          signal: control.signal,
          forceRefresh: false,
        }),
        control.signal,
      );
      if (control.signal.aborted)
        throw (
          control.signal.reason ?? new DOMException("Aborted", "AbortError")
        );
      if (authorization.credentialRevision) {
        if (
          instance.credentialRevision &&
          authorization.credentialRevision !== instance.credentialRevision
        ) {
          throw new DomainError(
            "conflict",
            "model.credential_revision_changed",
            "Provider authorization changed after the target was frozen.",
          );
        }
        if (
          instance.credentialRevision &&
          BigInt(authorization.credentialRevision) <
            BigInt(instance.credentialRevision)
        ) {
          throw new DomainError(
            "conflict",
            "model.credential_revision_downgrade",
            "Provider authorization returned an older credential revision.",
          );
        }
        instance.credentialRevision = authorization.credentialRevision;
        this.commitCredentialRevision(instance, request.invocationId);
        const receipt = this.repo.get<InvocationReceipt>(
          `invocation/${request.invocationId}`,
        );
        const attempt = receipt?.value.attempts.find(
          (item) => item.attemptId === attemptId,
        );
        if (receipt && attempt)
          this.options.persistence.transaction(() => {
            if (authorization.credentialRevision !== undefined)
              attempt.authorizationRevision = authorization.credentialRevision;
            else delete attempt.authorizationRevision;
            this.repo.put(receipt.key, receipt.value, receipt.revision);
            this.options.persistence.audit.record({
              owner: {
                moduleId: "model",
                entityType: "attempt",
                entityId: attemptId,
              },
              eventType: "model.authorization.selected",
              attemptId,
              summary: {
                providerId: instance.id,
                credentialRevision: authorization.credentialRevision!,
              },
              usageClass: "control",
            });
          });
      }
      for (const [key, value] of Object.entries(authorization.headers)) {
        if (
          /[\r\n]/.test(key + value) ||
          ["host", "content-length", "connection"].includes(key.toLowerCase())
        )
          throw new DomainError(
            "validation",
            "provider.authorization_header",
            "Invalid Provider authorization header.",
          );
        headers[key] = value;
      }
    } else if (secret) headers.authorization = `Bearer ${secret}`;
    const body =
      instance.protocol === "responses"
        ? encodeResponses(model, request, this.options.persistence)
        : encodeChat(model, request, this.options.persistence);
    const wireBody = JSON.stringify(body);
    const requestBytes = Buffer.byteLength(wireBody);
    if (requestBytes > 16 * 1024 * 1024) {
      throw new DomainError(
        "quota",
        "model.request_limit",
        "Encoded provider request exceeds its byte budget.",
      );
    }
    const receiptRow = this.repo.get<InvocationReceipt>(
      `invocation/${request.invocationId}`,
    );
    const attempt = receiptRow?.value.attempts.find(
      (item) => item.attemptId === attemptId,
    );
    if (receiptRow && attempt)
      this.options.persistence.transaction(() => {
        attempt.requestRef = this.options.persistence.content.put(
          { moduleId: "model", entityType: "attempt", entityId: attemptId },
          Buffer.from(wireBody),
          "application/json",
          "provider request diagnostic",
          "soft",
        );
        this.repo.put(receiptRow.key, receiptRow.value, receiptRow.revision);
        this.options.persistence.audit.record({
          owner: {
            moduleId: "model",
            entityType: "attempt",
            entityId: attemptId,
          },
          eventType: "model.request.prepared",
          attemptId,
          inputDigest: { algorithm: "sha256", value: digest(body) },
          summary: {
            protocol: instance.protocol,
            endpoint: new URL(endpoint).origin + new URL(endpoint).pathname,
            bytes: requestBytes,
          },
          usageClass: "control",
        });
      });
    const pendingResponse = this.fetcher(endpoint, {
      method: "POST",
      headers,
      body: wireBody,
      signal: control.signal,
      redirect: "error",
    });
    void pendingResponse.then(
      (lateResponse) => {
        if (control.signal.aborted) void lateResponse.body?.cancel();
      },
      () => {},
    );
    const response = await withAbort(pendingResponse, control.signal);
    if (!response.ok) {
      await response.body?.cancel();
      const error = new Error(`model.http_${response.status}`);
      Object.assign(error, { status: response.status });
      throw error;
    }
    if (!response.body) throw new Error("model.empty_stream");
    const responseType = response.headers.get("content-type");
    if (
      responseType &&
      !responseType.toLowerCase().startsWith("text/event-stream")
    ) {
      await response.body.cancel();
      throw new DomainError(
        "validation",
        "model.stream_content_type",
        "Provider did not return an event stream.",
      );
    }
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let receivedBytes = 0;
    let buffer = "",
      text = "",
      reasoning = "",
      finishReason = "",
      usage: Usage = {},
      replay: ModelCompletion["replay"],
      toolParts = new Map<number, { id: string; name: string; args: string }>(),
      gotDone = false;
    const streamId = randomUUID();
    let offset = 0;
    const handle = (event: string) => {
      if (instance.protocol === "chat-completions" && gotDone) {
        throw new DomainError(
          "validation",
          "model.event_after_done",
          "Provider sent data after stream completion.",
        );
      }
      if (instance.protocol === "responses" && finishReason) {
        throw new DomainError(
          "validation",
          "model.event_after_terminal",
          "Provider sent data after response completion.",
        );
      }
      if (!event || event === "[DONE]") {
        if (event === "[DONE]") gotDone = true;
        return;
      }
      const data = parseJson(event) as any;
      if (instance.protocol === "chat-completions") {
        const choice = data.choices?.[0];
        const delta = choice?.delta ?? {};
        if (typeof delta.content === "string") {
          text += delta.content;
          control.onDraft?.({
            invocationId: request.invocationId,
            attemptId,
            streamId,
            unit: "utf16",
            start: String(offset),
            end: String(offset + delta.content.length),
            text: delta.content,
            kind: "text",
          });
          offset += delta.content.length;
        }
        if (typeof delta.reasoning_content === "string")
          reasoning += delta.reasoning_content;
        for (const p of delta.tool_calls ?? []) {
          if (
            !Number.isInteger(p.index) ||
            p.index < 0 ||
            p.index >= 64 ||
            (!toolParts.has(p.index) && toolParts.size >= 64)
          ) {
            throw new DomainError(
              "quota",
              "model.tool_call_limit",
              "Provider returned invalid or excessive tool call indexes.",
            );
          }
          const item = toolParts.get(p.index) ?? { id: "", name: "", args: "" };
          if (p.id) item.id = p.id;
          if (p.function?.name) item.name += p.function.name;
          if (p.function?.arguments) item.args += p.function.arguments;
          toolParts.set(p.index, item);
        }
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        usage = readUsage(data.usage, "chat-completions") ?? usage;
      } else {
        const type = data.type;
        if (
          type === "response.output_text.delta" &&
          typeof data.delta === "string"
        ) {
          text += data.delta;
          control.onDraft?.({
            invocationId: request.invocationId,
            attemptId,
            streamId,
            unit: "utf16",
            start: String(offset),
            end: String(offset + data.delta.length),
            text: data.delta,
            kind: "text",
          });
          offset += data.delta.length;
        }
        if (
          type === "response.reasoning_summary_text.delta" &&
          typeof data.delta === "string"
        )
          reasoning += data.delta;
        if (type === "response.function_call_arguments.delta") {
          if (
            !Number.isInteger(data.output_index) ||
            data.output_index < 0 ||
            data.output_index >= 64 ||
            (!toolParts.has(data.output_index) && toolParts.size >= 64)
          ) {
            throw new DomainError(
              "quota",
              "model.tool_call_limit",
              "Provider returned invalid or excessive tool call indexes.",
            );
          }
          const item = toolParts.get(data.output_index) ?? {
            id: data.call_id ?? "",
            name: data.name ?? "",
            args: "",
          };
          item.args += data.delta ?? "";
          toolParts.set(data.output_index, item);
        }
        if (type === "response.function_call_arguments.done") {
          if (
            !Number.isInteger(data.output_index) ||
            data.output_index < 0 ||
            data.output_index >= 64 ||
            (!toolParts.has(data.output_index) && toolParts.size >= 64)
          ) {
            throw new DomainError(
              "quota",
              "model.tool_call_limit",
              "Provider returned invalid or excessive tool call indexes.",
            );
          }
          const item = toolParts.get(data.output_index) ?? {
            id: data.call_id ?? "",
            name: data.name ?? "",
            args: "",
          };
          if (typeof data.arguments === "string") item.args = data.arguments;
          toolParts.set(data.output_index, item);
        }
        if (
          type === "response.output_item.added" &&
          data.item?.type === "function_call"
        ) {
          if (
            !Number.isInteger(data.output_index) ||
            data.output_index < 0 ||
            data.output_index >= 64 ||
            (!toolParts.has(data.output_index) && toolParts.size >= 64)
          ) {
            throw new DomainError(
              "quota",
              "model.tool_call_limit",
              "Provider returned invalid or excessive tool call indexes.",
            );
          }
          toolParts.set(data.output_index, {
            id: data.item.call_id ?? data.item.id ?? "",
            name: data.item.name ?? "",
            args: "",
          });
        }
        if (
          type === "response.output_item.done" &&
          data.item?.type === "function_call"
        ) {
          const item = toolParts.get(data.output_index) ?? {
            id: data.item.call_id ?? data.item.id ?? "",
            name: data.item.name ?? "",
            args: "",
          };
          if (typeof data.item.arguments === "string")
            item.args = data.item.arguments;
          toolParts.set(data.output_index, item);
        }
        if (
          type === "response.output_item.done" &&
          data.item?.type === "reasoning" &&
          typeof data.item.encrypted_content === "string"
        ) {
          const ref = this.options.persistence.content.put(
            {
              moduleId: "model",
              entityType: "replay",
              entityId: request.invocationId,
            },
            new TextEncoder().encode(canonicalJson(data.item)),
            "application/json",
            "opaque model replay",
            "strong",
          );
          replay = {
            format: "openai.responses.reasoning.v1",
            modelIdentity: `${instance.id}/${model.id}`,
            content: ref,
            owner: {
              moduleId: "model",
              entityType: "replay",
              entityId: request.invocationId,
            },
          };
        }
        if (type === "response.completed") {
          finishReason = "completed";
          usage = readUsage(data.response?.usage, "responses") ?? usage;
        }
        if (type === "response.incomplete") {
          finishReason =
            data.response?.incomplete_details?.reason === "max_output_tokens"
              ? "length"
              : "incomplete";
          usage = readUsage(data.response?.usage, "responses") ?? usage;
          if (finishReason === "incomplete")
            throw new DomainError(
              "unavailable",
              "model.response_incomplete",
              "Provider returned an incomplete response.",
            );
        }
        if (type === "error" || type === "response.failed")
          throw new Error("model.provider_stream_error");
      }
    };
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await withAbort(reader.read(), control.signal);
        if (done) break;
        receivedBytes += value.byteLength;
        if (receivedBytes > 16 * 1024 * 1024) {
          await reader.cancel();
          throw new DomainError(
            "quota",
            "model.output_limit",
            "Model stream exceeded its output budget.",
          );
        }
        buffer += decoder.decode(value, { stream: true });
        let boundary;
        while ((boundary = buffer.search(/\r?\n\r?\n/)) >= 0) {
          const block = buffer.slice(0, boundary);
          if (Buffer.byteLength(block) > 1024 * 1024) {
            await reader.cancel();
            throw new DomainError(
              "quota",
              "model.frame_limit",
              "Model stream frame exceeded its budget.",
            );
          }
          buffer = buffer.slice(boundary + (buffer[boundary] === "\r" ? 4 : 2));
          const data = block
            .split(/\r?\n/)
            .filter((x) => x.startsWith("data:"))
            .map((x) => x.slice(5).trim())
            .join("\n");
          if (data) handle(data);
        }
        if (Buffer.byteLength(buffer) > 1024 * 1024) {
          await reader.cancel();
          throw new DomainError(
            "quota",
            "model.frame_limit",
            "Model stream frame exceeded its budget.",
          );
        }
      }
      buffer += decoder.decode();
    } catch (error) {
      try {
        await reader.cancel(error);
      } catch {
        /* The stream may already be closed. */
      }
      throw error;
    } finally {
      reader.releaseLock();
    }
    if (buffer.trim())
      throw new DomainError(
        "validation",
        "model.incomplete_frame",
        "Provider stream ended with a partial event.",
      );
    if (instance.protocol === "chat-completions" && (!gotDone || !finishReason))
      throw new Error("model.incomplete_stream");
    if (instance.protocol === "responses" && !finishReason)
      throw new Error("model.incomplete_stream");
    const limit = finishReason === "length" || finishReason === "incomplete";
    const calls: PromptCall[] = [];
    if (!limit)
      for (const [, part] of [...toolParts.entries()].sort(
        (a, b) => a[0] - b[0],
      )) {
        if (calls.length >= 64)
          throw new DomainError(
            "quota",
            "model.tool_call_limit",
            "Provider returned too many tool calls.",
          );
        if (!part.id || !part.name)
          throw new Error("model.incomplete_tool_call");
        const args = jsonObject(parseJson(part.args || "{}"));
        calls.push({
          callId: part.id,
          name: part.name,
          arguments: args as any,
        });
      }
    if (new Set(calls.map((call) => call.callId)).size !== calls.length)
      throw new DomainError(
        "validation",
        "model.duplicate_call_id",
        "Provider returned duplicate tool call IDs.",
      );
    if (
      instance.protocol === "chat-completions" &&
      finishReason !== "stop" &&
      finishReason !== "tool_calls" &&
      finishReason !== "length"
    ) {
      throw new DomainError(
        "unavailable",
        "model.finish_reason",
        "Provider returned an unsupported finish reason.",
      );
    }
    if (control.signal.aborted)
      throw control.signal.reason ?? new DOMException("Aborted", "AbortError");
    let finish: ModelCompletion["finish"] = limit
      ? "output_limit"
      : text || calls.length
        ? "completed"
        : "completed_empty";
    control.onDraft?.({
      invocationId: request.invocationId,
      attemptId,
      streamId,
      unit: "utf16",
      start: String(offset),
      end: String(offset),
      text: "",
      kind: "terminal",
      detail: { finish },
    });
    return {
      invocationId: request.invocationId,
      text,
      toolCalls: calls,
      ...(reasoning ? { reasoningSummary: reasoning } : {}),
      ...(replay ? { replay } : {}),
      usage,
      finish,
    };
  }
}
function readUsage(
  value: any,
  protocol: ProviderInstance["protocol"],
): Usage | undefined {
  if (!value) return;
  const responses = protocol === "responses";
  const input = safeNum(responses ? value.input_tokens : value.prompt_tokens),
    output = safeNum(responses ? value.output_tokens : value.completion_tokens),
    total = safeNum(value.total_tokens),
    cached = safeNum(
      responses
        ? value.input_tokens_details?.cached_tokens
        : value.prompt_tokens_details?.cached_tokens,
    ),
    reasoning = safeNum(
      responses
        ? value.output_tokens_details?.reasoning_tokens
        : value.completion_tokens_details?.reasoning_tokens,
    );
  const result: Usage = {};
  if (input !== undefined) result.inputTokens = input;
  if (output !== undefined) result.outputTokens = output;
  if (total !== undefined) result.totalTokens = total;
  if (cached !== undefined) result.cachedInputTokens = cached;
  if (reasoning !== undefined) result.reasoningTokens = reasoning;
  return result;
}
function dataUrl(
  persistence: Persistence,
  content: import("../contracts/common.js").ContentRef,
  owner: import("../contracts/common.js").OwnerRef,
): string {
  const bytes = persistence.content.read(content, owner);
  return `data:${content.mediaType};base64,${Buffer.from(bytes).toString("base64")}`;
}
function encodeChat(
  model: ModelDescriptor,
  request: ModelInvocation,
  persistence: Persistence,
): unknown {
  const messages: any[] = [
      { role: "system", content: request.prompt.systemText },
    ],
    toolImages: any[] = [];
  for (const turn of request.prompt.turns) {
    if (turn.kind === "message") {
      const images =
        turn.media?.map((media) => ({
          type: "image_url",
          image_url: {
            url: dataUrl(persistence, media.content, request.applicationOwner),
          },
        })) ?? [];
      messages.push({
        role: turn.role,
        content: images.length
          ? [{ type: "text", text: turn.text }, ...images]
          : turn.text,
      });
    } else if (turn.kind === "assistant_calls") {
      messages.push({
        role: "assistant",
        content: turn.text || null,
        tool_calls: turn.calls.map((call) => ({
          id: call.callId,
          type: "function",
          function: {
            name: call.name,
            arguments: JSON.stringify(call.arguments),
          },
        })),
      });
    } else {
      messages.push({
        role: "tool",
        tool_call_id: turn.callId,
        name: turn.toolName,
        content: turn.text,
      });
      for (const media of turn.media ?? [])
        toolImages.push({
          type: "image_url",
          image_url: {
            url: dataUrl(persistence, media.content, request.applicationOwner),
          },
        });
    }
  }
  if (toolImages.length)
    messages.push({
      role: "user",
      content: [
        { type: "text", text: "Images returned by the completed tool calls:" },
        ...toolImages,
      ],
    });
  return {
    ...request.prompt.parameters,
    model: model.id,
    messages,
    tools: request.prompt.tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
      },
    })),
    stream: true,
    stream_options: { include_usage: true },
  };
}
function encodeResponses(
  model: ModelDescriptor,
  request: ModelInvocation,
  persistence: Persistence,
): unknown {
  const input: any[] = [],
    toolImages: any[] = [];
  if (request.prompt.systemText)
    input.push({ role: "system", content: request.prompt.systemText });
  const targetIdentity = `${request.selection.instanceId}/${model.id}`;
  for (const turn of request.prompt.turns) {
    if (turn.kind === "message") {
      if (
        turn.replay?.format === "openai.responses.reasoning.v1" &&
        turn.replay.modelIdentity === targetIdentity
      ) {
        const bytes = persistence.content.read(
          turn.replay.content,
          turn.replay.owner,
        );
        const opaque = parseJson(new TextDecoder().decode(bytes));
        const replayItem =
          opaque && typeof opaque === "object" && !Array.isArray(opaque)
            ? (opaque as Record<string, unknown>)
            : undefined;
        if (
          replayItem?.type === "reasoning" &&
          typeof replayItem.encrypted_content === "string"
        )
          input.push(replayItem);
      }
      const media =
        turn.media?.map((item) => ({
          type: "input_image",
          image_url: dataUrl(
            persistence,
            item.content,
            request.applicationOwner,
          ),
        })) ?? [];
      input.push({
        role: turn.role,
        content: media.length
          ? [{ type: "input_text", text: turn.text }, ...media]
          : turn.text,
      });
    } else if (turn.kind === "assistant_calls") {
      if (turn.text) input.push({ role: "assistant", content: turn.text });
      for (const call of turn.calls)
        input.push({
          type: "function_call",
          call_id: call.callId,
          name: call.name,
          arguments: JSON.stringify(call.arguments),
        });
    } else {
      input.push({
        type: "function_call_output",
        call_id: turn.callId,
        output: turn.text,
      });
      for (const media of turn.media ?? [])
        toolImages.push({
          type: "input_image",
          image_url: dataUrl(
            persistence,
            media.content,
            request.applicationOwner,
          ),
        });
    }
  }
  if (toolImages.length)
    input.push({
      role: "user",
      content: [
        {
          type: "input_text",
          text: "Images returned by the completed tool calls:",
        },
        ...toolImages,
      ],
    });
  return {
    ...request.prompt.parameters,
    model: model.id,
    input,
    tools: request.prompt.tools.map((tool) => ({
      type: "function",
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
      strict: false,
    })),
    stream: true,
    ...(request.prompt.cacheScopeRef
      ? { prompt_cache_key: request.prompt.cacheScopeRef }
      : {}),
  };
}
export function createModelService(options: ModelServiceOptions): ModelService {
  return new ModelService(options);
}
