import { randomUUID } from "node:crypto";
import type {
  CommandContext,
  CommandReply,
  Revision,
} from "../contracts/common.js";
import type {
  ModelDescriptor,
  ModelSelection,
  ProviderInstance,
} from "../contracts/model.js";
import type { PluginHost } from "../plugins/host.js";
import type { ModelService } from "../model/service.js";
import type { ModelCatalogPort } from "../server/contracts.js";
import type { ThreadCoordinatorPort } from "../runtime/contracts.js";
import { DomainError } from "../codec/errors.js";
import type {
  CatalogSelection,
  CatalogModel,
  ProviderInstance as LegacyInstance,
} from "../compat/model-catalog.js";

/** Public Web catalog projection. Provider descriptors remain owned by ModelService. */
export class ModelCatalog implements ModelCatalogPort {
  constructor(
    private readonly models: ModelService,
    private readonly plugins: PluginHost,
    private readonly runtime: ThreadCoordinatorPort,
    private readonly secrets: {
      put(
        context: CommandContext,
        key: string,
        value: string,
      ): { ref: string; revision: string };
    },
  ) {}
  private catalog() {
    return this.models.listCatalog();
  }
  providerTypes(): unknown[] {
    const ui = this.plugins.uiCatalog();
    return this.plugins
      .catalogContributions()
      .flatMap(({ ownerPluginId, contributions }) =>
        (contributions.providerTypes ?? []).map((type) => {
          const entry = ui.entries.find(
            (item) =>
              item.pluginId === ownerPluginId &&
              item.providerType === type.id &&
              item.page,
          );
          const pageId = entry?.page?.id;
          return {
            id: type.id,
            label: type.label,
            description: type.description,
            ...(type.addPage
              ? {
                  addPage: {
                    pluginId: ownerPluginId,
                    pageId: pageId ?? type.addPage,
                  },
                }
              : {}),
            ...(type.editPage
              ? {
                  editPage: {
                    pluginId: ownerPluginId,
                    pageId: pageId ?? type.editPage,
                  },
                }
              : {}),
          };
        }),
      );
  }
  listAdapters(modelId: string): unknown[] {
    const { models } = this.catalog();
    const target = models.find(
      (item) => this.modelId(item.instance.id, item.model.id) === modelId,
    );
    if (!target) return [];
    const registered = new Set(
      this.models
        .listModelAdapters()
        .filter((adapter) => adapter.protocols.includes(target.model.protocol))
        .map((adapter) => adapter.id),
    );
    return this.plugins
      .catalogContributions()
      .flatMap(({ ownerPluginId, contributions }) =>
        (contributions.modelAdapters ?? [])
          .filter(
            (adapter) =>
              registered.has(adapter.id) &&
              (adapter.protocols?.includes(target.model.protocol) ?? true),
          )
          .map((adapter) => ({
            id: adapter.id,
            label: adapter.label,
            owner: ownerPluginId,
            description: adapter.description,
            controls: (
              adapter.controlsForModel?.({
                id: target.model.id,
                name: target.model.name,
                protocol: target.model.protocol,
              }) ?? adapter.controls
            ).map((control) => ({
              id: control.id,
              label: control.label,
              type: control.type === "select" ? "string" : control.type,
              choices: control.choices,
              group: control.group === "primary" ? "primary" : "others",
              description: control.description,
              defaultValue: control.defaultValue,
              choiceLabels: control.choiceLabels,
              min: control.min,
              max: control.max,
              step: control.step,
            })),
            temperature: adapter.temperature,
          })),
      );
  }
  view(): unknown {
    const { instances, models } = this.catalog();
    const providerTypes = this.providerTypes() as any[];
    return {
      providerTypes,
      instances: instances.map(
        (instance) =>
          ({
            id: instance.id,
            typeId: instance.typeId,
            owner: "runtime",
            label: instance.label,
            config: {
              baseUrl: instance.baseUrl,
              protocol:
                instance.protocol === "responses"
                  ? "openai-responses"
                  : "openai-chat-completions",
              models: models
                .filter(({ instance: owner }) => owner.id === instance.id)
                .map(({ model }) => model.id),
            },
            createdAt: "",
          }) satisfies LegacyInstance,
      ),
      models: models.map(
        ({ instance, model }) =>
          ({
            id: model.id,
            name: model.name,
            label: model.label,
            protocol: model.protocol,
            supportsImages: model.supportsImages,
            endpoint: instance.baseUrl,
            modelId: this.modelId(instance.id, model.id),
            instanceId: instance.id,
            providerTypeId: instance.typeId,
            availability: "available",
          }) satisfies CatalogModel,
      ),
    };
  }
  viewSelection(selection: ModelSelection): CatalogSelection {
    const { models } = this.catalog();
    const model = models.find(
      (item) =>
        item.instance.id === selection.instanceId &&
        item.model.id === selection.modelId,
    )?.model;
    const adapter = this.plugins
      .catalogContributions()
      .flatMap(({ contributions }) => contributions.modelAdapters ?? [])
      .find((item) => item.id === selection.adapterId);
    const adapterTarget = model
      ? { id: model.id, name: model.name, protocol: model.protocol }
      : undefined;
    const storedOptions = (
      selection.parameters.options &&
      typeof selection.parameters.options === "object"
        ? selection.parameters.options
        : {}
    ) as CatalogSelection["parameters"]["options"];
    return {
      modelId: this.modelId(selection.instanceId, selection.modelId),
      adapterId: selection.adapterId,
      parameters: {
        ...(typeof selection.parameters.temperature === "number"
          ? { temperature: selection.parameters.temperature }
          : {}),
        options:
          adapter?.selectionFromParameters?.(
            selection.parameters,
            adapterTarget,
          ) ?? storedOptions,
      },
    };
  }
  fromViewSelection(value: unknown): ModelSelection {
    const input = value as CatalogSelection | undefined;
    if (
      !input ||
      typeof input.modelId !== "string" ||
      typeof input.adapterId !== "string"
    )
      throw new DomainError(
        "validation",
        "model.selection",
        "Invalid model selection.",
      );
    const model = this.catalog().models.find(
      (item) => this.modelId(item.instance.id, item.model.id) === input.modelId,
    );
    if (!model)
      throw new DomainError(
        "not_found",
        "model.selection_unavailable",
        "Selected model is not available.",
      );
    const options = input.parameters?.options ?? {};
    const adapter = this.plugins
      .catalogContributions()
      .flatMap(({ contributions }) => contributions.modelAdapters ?? [])
      .find((item) => item.id === input.adapterId);
    const adapterTarget = {
      id: model.model.id,
      name: model.model.name,
      protocol: model.model.protocol,
    };
    const parameters = {
      ...(adapter?.selectionToParameters?.(options, adapterTarget) ?? options),
      ...(typeof input.parameters?.temperature === "number"
        ? { temperature: input.parameters.temperature }
        : {}),
    };
    return {
      instanceId: model.instance.id,
      modelId: model.model.id,
      adapterId: input.adapterId,
      parameters,
    };
  }
  addProvider(
    context: CommandContext,
    input: {
      typeId: string;
      label?: string;
      config?: Record<string, unknown>;
      credential?: string;
    },
  ): unknown {
    if (!["openai-compatible", "chatgpt-plan"].includes(input.typeId))
      throw new DomainError(
        "unsupported",
        "provider.type_unsupported",
        "This provider type cannot be created by the Runtime catalog.",
      );
    const typeId = input.typeId as ProviderInstance["typeId"];
    const id = randomUUID();
    const baseUrl =
      typeof input.config?.baseUrl === "string"
        ? input.config.baseUrl
        : typeId === "openai-compatible"
          ? "https://api.openai.com/v1"
          : "https://chatgpt.com/backend-api/codex";
    const protocol =
      input.config?.protocol === "responses" ||
      input.config?.protocol === "openai-responses"
        ? "responses"
        : "chat-completions";
    const secret = input.credential
      ? this.secrets.put(context, `provider/${id}`, input.credential)
      : undefined;
    const instance: ProviderInstance = {
      id,
      typeId,
      label: input.label ?? typeId,
      revision: "0" as Revision,
      baseUrl,
      protocol,
      models: [],
      ...(secret
        ? { credentialRef: secret.ref, credentialRevision: secret.revision }
        : {}),
    };
    const reply = this.models.putProvider(context, instance, []);
    if (reply.kind === "rejected")
      throw new DomainError(
        reply.error.category,
        reply.error.code,
        reply.error.message,
      );
    return this.view();
  }
  updateProvider(
    context: CommandContext,
    id: string,
    input: Record<string, unknown>,
  ): unknown {
    const existing = this.catalog().instances.find((item) => item.id === id);
    if (!existing)
      throw new DomainError(
        "not_found",
        "model.provider_not_found",
        "Provider instance not found.",
      );
    const internal = this.models.getProvider(id);
    if (!internal)
      throw new DomainError(
        "not_found",
        "model.provider_not_found",
        "Provider instance not found.",
      );
    const next: ProviderInstance = {
      ...internal,
      ...(typeof input.label === "string" ? { label: input.label } : {}),
      ...(typeof input.baseUrl === "string" ? { baseUrl: input.baseUrl } : {}),
      ...(input.protocol === "responses" ||
      input.protocol === "openai-responses" ||
      input.protocol === "chat-completions" ||
      input.protocol === "openai-chat-completions"
        ? {
            protocol:
              input.protocol === "responses" ||
              input.protocol === "openai-responses"
                ? "responses"
                : "chat-completions",
          }
        : {}),
      revision: internal.revision,
    };
    const current = this.catalog()
      .models.filter((item) => item.instance.id === id)
      .map((item) => item.model);
    const reply = this.models.putProvider(
      context,
      next,
      current,
      internal.revision,
    );
    if (reply.kind === "rejected")
      throw new DomainError(
        reply.error.category,
        reply.error.code,
        reply.error.message,
      );
    return this.view();
  }
  removeProvider(context: CommandContext, id: string): unknown {
    const current = this.models.getProvider(id);
    if (!current)
      throw new DomainError(
        "not_found",
        "model.provider_not_found",
        "Provider instance not found.",
      );
    const reply = this.models.removeProvider(context, id, current.revision);
    if (reply.kind === "rejected")
      throw new DomainError(
        reply.error.category,
        reply.error.code,
        reply.error.message,
      );
    return this.view();
  }
  async refreshProvider(context: CommandContext, id: string): Promise<unknown> {
    const result = await this.models.discoverModels(context, id);
    if (result.kind === "rejected")
      throw new DomainError(
        result.error.category,
        result.error.code,
        result.error.message,
      );
    return this.view();
  }
  getThreadSelection(threadId: string): ModelSelection {
    const result = this.runtime.get(threadId);
    if (result.kind !== "found")
      throw new DomainError("not_found", "thread.missing", "Thread not found.");
    return result.value.modelSelection;
  }
  setThreadSelection(
    context: CommandContext,
    input: {
      threadId: string;
      selection: ModelSelection;
      expectedRevision?: Revision;
    },
  ): CommandReply<{ selection: ModelSelection; revision: Revision }> {
    const reply = this.runtime.updateModelSelection(context, input);
    if (reply.kind === "committed")
      return {
        ...reply,
        value: {
          selection: reply.value.modelSelection,
          revision: reply.value.revision,
        },
      };
    return reply;
  }
  pluginSelections(): Record<
    string,
    { mode: "thread" | "fixed"; selection?: CatalogSelection }
  > {
    const result: Record<
      string,
      { mode: "thread" | "fixed"; selection?: CatalogSelection }
    > = {};
    for (const item of this.plugins.catalog()) {
      const selection = this.plugins.getModelSelection(item.pluginId);
      result[item.pluginId] = selection
        ? { mode: "fixed", selection: this.viewSelection(selection) }
        : { mode: "thread" };
    }
    return result;
  }
  setPluginSelection(
    context: CommandContext,
    pluginId: string,
    selection: ModelSelection | null,
  ): CommandReply<{ revision: Revision }> {
    return this.plugins.setModelSelection(context, pluginId, selection);
  }
  private modelId(instanceId: string, modelId: string) {
    return `${instanceId}/${modelId}`;
  }
}
