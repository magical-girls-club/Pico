import type {
  CommandContext,
  CommandReply,
  QueryReply,
  Revision,
} from "../contracts/common.js";
import { DomainError } from "../codec/errors.js";
import { validateTrustedSchema } from "../codec/schema.js";
import { commandIntentDigest } from "../codec/intent.js";
import { asContractError } from "../codec/errors.js";
import type {
  CommandServices,
  PluginCatalogContribution,
  PluginCommand,
  PluginCommandContext,
  PluginHttpRequest,
  PluginManifest,
  PluginRuntime,
  PluginServices,
  PluginToolView,
} from "./contracts.js";
import { PluginStateStore } from "./state.js";
import { scopePluginServices } from "./scoped-services.js";

interface Published {
  runtime: PluginRuntime;
  generation: number;
  active: number;
  enabled: boolean;
}
function copyContributions(
  contributions: PluginCatalogContribution,
  includeModelAdapterHooks: boolean,
): PluginCatalogContribution {
  const { modelAdapters, ...otherContributions } = contributions;
  return {
    ...structuredClone(otherContributions),
    ...(modelAdapters
      ? {
          modelAdapters: modelAdapters.map((adapter) => {
            const {
              controlsForModel,
              selectionToParameters,
              selectionFromParameters,
              ...serializable
            } = adapter;
            return {
              ...structuredClone(serializable),
              ...(includeModelAdapterHooks
                ? {
                    ...(controlsForModel ? { controlsForModel } : {}),
                    ...(selectionToParameters ? { selectionToParameters } : {}),
                    ...(selectionFromParameters
                      ? { selectionFromParameters }
                      : {}),
                  }
                : {}),
            };
          }),
        }
      : {}),
  };
}
export interface PluginView {
  pluginId: string;
  pluginVersion: string;
  enabled: boolean;
  generation: number;
  busy: boolean;
  capabilities: string[];
  uiEntrypoint?: string;
  error?: string;
}
export interface PluginManifestView {
  pluginId: string;
  pluginVersion: string;
  hostApi: { name: string; major: number };
  entrypoints: PluginManifest["entrypoints"];
  uiAssetsRoot?: string;
  capabilities: string[];
  stateSchemas: PluginManifest["stateSchemas"];
  modelCalls: NonNullable<PluginManifest["modelCalls"]>;
  contributions: PluginCatalogContribution;
  tools: Array<{
    toolId: string;
    name: string;
    modelVisibleByDefault: boolean;
  }>;
  commands: Array<{ name: string; description: string }>;
}
export interface PluginUiEntry {
  pluginId: string;
  entryId: string;
  label: string;
  description?: string;
  placement: string;
  rootRelativePath: string;
  slot?: import("../compat/web-dto.js").UiContribution["slot"];
  id?: string;
  component?: string;
  entry?: string;
  supportsPopover?: boolean;
  toolNames?: string[];
  providers?: string[];
  providerType?: string;
  page?: { id: string; group?: string; externalAuthOrigins?: string[] };
  pipeline?: Array<{ stage: string; order: number }>;
}
export interface PluginUiCatalog {
  entries: PluginUiEntry[];
  panels: Array<{
    ownerPluginId: string;
    id: string;
    label: string;
    placement: string;
    schema: import("../contracts/common.js").JsonObject;
  }>;
  pages: Array<{
    ownerPluginId: string;
    id: string;
    label: string;
    group?: string;
    entryId?: string;
    externalAuthOrigins?: string[];
  }>;
  pipelines: Array<{
    ownerPluginId: string;
    id: string;
    stage: string;
    order: number;
  }>;
}
export interface PluginHostPort {
  catalog(): PluginView[];
  manifestViews(): PluginManifestView[];
  status(pluginId: string): QueryReply<PluginView>;
  setEnabled(
    ctx: CommandContext,
    pluginId: string,
    enabled: boolean,
  ): CommandReply<PluginView>;
  reload(
    pluginId: string,
    next: PluginRuntime,
  ): Promise<
    | { kind: "committed"; view: PluginView }
    | { kind: "rejected"; error: string }
  >;
  route(pluginId: string, request: PluginHttpRequest): Promise<unknown>;
  commands(): ReturnType<CommandServices["list"]>;
  execute(
    input: PluginCommandContext & { name: string },
  ): Promise<import("./contracts.js").PluginCommandResult>;
  catalogContributions(): Array<{
    ownerPluginId: string;
    contributions: PluginCatalogContribution;
  }>;
  uiCatalog(): PluginUiCatalog;
  project(
    input: import("./contracts.js").PluginProjectionInput,
  ): Promise<import("./contracts.js").PluginProjectionContribution[]>;
  tools(): PluginToolView[];
  secretReferences(): string[];
  ownsToolHandler(handlerRef: string): boolean;
  pluginToolEnabled(handlerRef: string): boolean;
  holdPluginTool(
    call: import("../contracts/tool.js").FixedToolCall,
  ): () => void;
  dispatchPluginTool(
    handlerRef: string,
    call: import("../contracts/tool.js").FixedToolCall,
    signal: AbortSignal,
  ): Promise<import("../contracts/tool.js").ToolOutcome>;
  getModelSelection(
    pluginId: string,
  ): import("../contracts/model.js").ModelSelection | null;
  setModelSelection(
    ctx: CommandContext,
    pluginId: string,
    selection: import("../contracts/model.js").ModelSelection | null,
  ): CommandReply<{ revision: Revision }>;
  getState<T = unknown>(
    pluginId: string,
    key: string,
  ): ReturnType<PluginStateStore["get"]>;
  setState<T>(
    ctx: CommandContext,
    input: {
      pluginId: string;
      key: string;
      schemaId: string;
      value: T;
      expectedRevision?: Revision | null;
    },
  ): CommandReply<{ revision: Revision }>;
  getUiEntries(): Array<{ pluginId: string; entrypoint: string }>;
  staticRoot(pluginId: string): string | undefined;
  commandPort: CommandServices;
  close(): Promise<void>;
}

class CommandRouter implements CommandServices {
  private readonly commands = new Map<string, PluginCommand>();
  register(command: PluginCommand) {
    const key = this.key(command.name);
    if (this.commands.has(key))
      throw new DomainError(
        "conflict",
        "plugin.command_duplicate",
        "Command is already registered.",
      );
    this.commands.set(key, command);
  }
  unregister(pluginId: string) {
    for (const [k, c] of this.commands)
      if (c.pluginId === pluginId) this.commands.delete(k);
  }
  async invoke(input: Parameters<CommandServices["invoke"]>[0]) {
    const command = this.commands.get(this.key(input.name));
    if (!command)
      throw new DomainError(
        "not_found",
        "plugin.command_missing",
        "Command is not available.",
      );
    return command.execute(input);
  }
  list() {
    return [...this.commands.values()]
      .map(({ pluginId, name, description }) => ({
        pluginId,
        name,
        description,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  private key(name: string) {
    return name.replace(/^\//, "").toLowerCase();
  }
}

/** Staged activation publishes one generation only after manifest and contribution validation. */
export class PluginHost implements PluginHostPort {
  private readonly published = new Map<string, Published>();
  private readonly commandRouter = new CommandRouter();
  private readonly toolHandlers = new Map<
    string,
    {
      pluginId: string;
      generation: number;
      handler: (
        call: import("../contracts/tool.js").FixedToolCall,
        signal: AbortSignal,
      ) => Promise<import("../contracts/tool.js").ToolOutcome>;
    }
  >();
  private readonly toolCleanup = new Map<string, Array<() => void>>();
  readonly state: PluginStateStore;
  constructor(private readonly services: PluginServices) {
    this.state =
      services.state instanceof PluginStateStore
        ? services.state
        : new PluginStateStore(services.persistence);
  }
  private modelLifecycle() {
    return this.services.modelRegistrations;
  }
  private busy(p: Published): boolean {
    return (
      p.active > 0 ||
      this.modelLifecycle()?.pluginBusy(p.runtime.manifest.pluginId) === true
    );
  }
  private stagedServices(pluginId: string, generation: number) {
    const stage = this.modelLifecycle()?.stagePluginRegistrations(
      pluginId,
      generation,
    );
    const services = scopePluginServices(
      this.services,
      pluginId,
      stage
        ? { providerAdapters: { register: stage.registerProviderAdapter } }
        : {},
    );
    return { stage, services };
  }
  get commandPort() {
    return this.commandRouter;
  }
  async register(runtime: PluginRuntime): Promise<PluginView> {
    const id = runtime.manifest.pluginId;
    if (this.published.has(id))
      throw new DomainError(
        "conflict",
        "plugin.id_duplicate",
        "Plugin ID is already registered.",
      );
    this.validate(runtime);
    this.state.register(runtime.manifest);
    const registration = this.stagedServices(id, 1);
    try {
      await runtime.initialize?.(registration.services);
      for (const adapter of runtime.contributions?.modelAdapters ?? [])
        registration.stage?.registerModelAdapter({
          id: adapter.id,
          protocols: adapter.protocols,
          parameterSchema: adapter.parameterSchema,
        });
      const p: Published = {
        runtime,
        generation: 1,
        active: 0,
        enabled:
          this.services.persistence
            .owner("plugins")
            .get<boolean>(`enabled/${id}`)?.value ??
          runtime.manifest.enabledByDefault ??
          true,
      };
      this.published.set(id, p);
      for (const command of runtime.commands ?? [])
        this.commandRouter.register(this.wrapCommand(p, command));
      this.addToolHandlers(p);
      this.publishToolDefinitions(p);
      registration.stage?.commit();
      this.modelLifecycle()?.setPluginEnabled(id, p.enabled);
      this.services.persistence.audit.record({
        owner: { moduleId: "plugins", entityType: "plugin", entityId: id },
        eventType: "plugin.registered",
        summary: { version: runtime.manifest.pluginVersion, generation: 1 },
        notification: { type: "plugin.updated", pluginId: id },
        usageClass: "control",
      });
      return this.view(p);
    } catch (e) {
      registration.stage?.discard();
      this.published.delete(id);
      this.commandRouter.unregister(id);
      this.removeToolDefinitions(id);
      this.removeToolHandlers(id, 1);
      this.state.unregister(id);
      await runtime.dispose?.();
      throw e;
    }
  }
  catalog() {
    return [...this.published.values()]
      .map((p) => this.view(p))
      .sort((a, b) => a.pluginId.localeCompare(b.pluginId));
  }
  secretReferences(): string[] {
    const references = new Set<string>();
    for (const plugin of this.published.values()) {
      const values = plugin.runtime.secretReferences?.() ?? [];
      if (
        !Array.isArray(values) ||
        values.some((value) => typeof value !== "string" || !value)
      )
        throw new DomainError(
          "internal",
          "plugin.secret_references_invalid",
          "A plugin returned an invalid secret reference list.",
        );
      for (const ref of values) references.add(ref);
    }
    return [...references].sort();
  }
  manifestViews(): PluginManifestView[] {
    return [...this.published.values()]
      .filter((p) => p.enabled)
      .map((p) => ({
        pluginId: p.runtime.manifest.pluginId,
        pluginVersion: p.runtime.manifest.pluginVersion,
        hostApi: structuredClone(p.runtime.manifest.hostApi),
        entrypoints: structuredClone(p.runtime.manifest.entrypoints),
        ...(p.runtime.manifest.uiAssetsRoot
          ? { uiAssetsRoot: p.runtime.manifest.uiAssetsRoot }
          : {}),
        capabilities: [...p.runtime.manifest.capabilities],
        stateSchemas: structuredClone(p.runtime.manifest.stateSchemas),
        modelCalls: structuredClone(p.runtime.manifest.modelCalls ?? []),
        contributions: copyContributions(p.runtime.contributions ?? {}, false),
        tools: (p.runtime.manifest.tools ?? []).map((t) => ({
          toolId: t.descriptor.toolId,
          name: t.descriptor.name,
          modelVisibleByDefault: t.modelVisibleByDefault,
        })),
        commands: (p.runtime.commands ?? []).map((c) => ({
          name: c.name,
          description: c.description,
        })),
      }))
      .sort((a, b) => a.pluginId.localeCompare(b.pluginId));
  }
  status(id: string): QueryReply<PluginView> {
    const p = this.published.get(id);
    return p ? { kind: "found", value: this.view(p) } : { kind: "not_found" };
  }
  setEnabled(
    ctx: CommandContext,
    id: string,
    enabled: boolean,
  ): CommandReply<PluginView> {
    const repo = this.services.persistence.owner("plugins"),
      receipt = `host-operation/${ctx.operationId}`,
      intent = { kind: "set_enabled", id, enabled };
    let reply: CommandReply<PluginView>;
    try {
      const digest = commandIntentDigest(
        ctx,
        intent,
        this.services.persistence.authority,
      ).value;
      reply = this.services.persistence.transaction(() => {
        const old = repo.get<{
          digest: string;
          reply: CommandReply<PluginView>;
        }>(receipt)?.value;
        if (old) {
          if (old.digest !== digest)
            throw new DomainError(
              "conflict",
              "operation.intent_conflict",
              "Operation ID was used for another request.",
            );
          return { ...old.reply, duplicate: true } as CommandReply<PluginView>;
        }
        const p = this.published.get(id);
        if (!p)
          throw new DomainError(
            "not_found",
            "plugin.not_found",
            "Plugin is not registered.",
          );
        if (this.busy(p))
          throw new DomainError(
            "busy",
            "plugin.busy",
            "Plugin has active calls.",
          );
        const setting = repo.get<boolean>(`enabled/${id}`);
        repo.put(`enabled/${id}`, enabled, setting?.revision ?? null);
        const value = { ...this.view(p), enabled };
        this.services.persistence.audit.record({
          owner: { moduleId: "plugins", entityType: "plugin", entityId: id },
          eventType: enabled ? "plugin.enabled" : "plugin.disabled",
          operationId: ctx.operationId,
          actor: ctx.actor,
          summary: { generation: p.generation },
          notification: { type: "plugin.updated", pluginId: id },
          revision: p.generation.toString(),
          usageClass: "control",
        });
        const result: CommandReply<PluginView> = {
          kind: "committed",
          operation: {
            owner: {
              moduleId: "plugins",
              entityType: "operation",
              entityId: ctx.operationId,
            },
            operationId: ctx.operationId,
          },
          value,
          duplicate: false,
        };
        repo.put(receipt, { digest, reply: result }, null);
        return result;
      });
    } catch (e) {
      return { kind: "rejected", error: asContractError(e) };
    }
    if (reply.kind === "committed") {
      const p = this.published.get(id);
      if (p) {
        p.enabled = reply.value.enabled;
        this.modelLifecycle()?.setPluginEnabled(id, p.enabled);
      }
    }
    return reply;
  }
  async reload(id: string, next: PluginRuntime) {
    const old = this.published.get(id);
    if (!old) return { kind: "rejected" as const, error: "plugin.not_found" };
    if (this.busy(old))
      return { kind: "rejected" as const, error: "plugin.busy" };
    if (next.manifest.pluginId !== id)
      return { kind: "rejected" as const, error: "plugin.id_immutable" };
    this.validate(next);
    const registration = this.stagedServices(id, old.generation + 1);
    try {
      await next.initialize?.(registration.services);
      for (const adapter of next.contributions?.modelAdapters ?? [])
        registration.stage?.registerModelAdapter({
          id: adapter.id,
          protocols: adapter.protocols,
          parameterSchema: adapter.parameterSchema,
        });
    } catch {
      registration.stage?.discard();
      return { kind: "rejected" as const, error: "plugin.activation_failed" };
    }
    const commandsBefore = old.runtime.commands ?? [];
    try {
      this.state.register(next.manifest);
    } catch {
      registration.stage?.discard();
      this.state.register(old.runtime.manifest);
      await next.dispose?.();
      return { kind: "rejected" as const, error: "plugin.registration_failed" };
    }
    this.commandRouter.unregister(id);
    this.removeToolDefinitions(id);
    this.removeToolHandlers(id, old.generation);
    const p: Published = {
      runtime: next,
      generation: old.generation + 1,
      active: 0,
      enabled: old.enabled,
    };
    this.published.set(id, p);
    try {
      for (const command of next.commands ?? [])
        this.commandRouter.register(this.wrapCommand(p, command));
      this.addToolHandlers(p);
      this.publishToolDefinitions(p);
      registration.stage?.commit();
      this.modelLifecycle()?.setPluginEnabled(id, old.enabled);
    } catch (e) {
      registration.stage?.discard();
      this.commandRouter.unregister(id);
      this.removeToolDefinitions(id);
      this.removeToolHandlers(id, p.generation);
      for (const c of commandsBefore)
        this.commandRouter.register(this.wrapCommand(old, c));
      this.published.set(id, old);
      this.addToolHandlers(old);
      this.publishToolDefinitions(old);
      this.state.register(old.runtime.manifest);
      await next.dispose?.();
      return { kind: "rejected" as const, error: "plugin.registration_failed" };
    }
    await old.runtime.dispose?.();
    this.services.persistence.audit.record({
      owner: { moduleId: "plugins", entityType: "plugin", entityId: id },
      eventType: "plugin.reloaded",
      summary: { generation: old.generation + 1 },
      notification: { type: "plugin.updated", pluginId: id },
      usageClass: "control",
    });
    return { kind: "committed" as const, view: this.view(p) };
  }
  async route(id: string, request: PluginHttpRequest): Promise<unknown> {
    const p = this.published.get(id);
    if (!p || !p.enabled)
      throw new DomainError(
        "not_found",
        "plugin.route_missing",
        "Plugin route not found.",
      );
    const suffix = request.path.startsWith("/")
      ? request.path
      : `/${request.path}`;
    const route = p.runtime.routes?.find(
      (r) => r.method === request.method && r.path === suffix,
    );
    if (!route)
      throw new DomainError(
        "not_found",
        "plugin.route_missing",
        "Plugin route not found.",
      );
    if (!p.runtime.manifest.capabilities.includes(route.capability))
      throw new DomainError(
        "forbidden",
        "plugin.capability_missing",
        "Plugin route capability is not declared.",
      );
    p.active++;
    try {
      return await route.handle(request);
    } finally {
      p.active--;
    }
  }
  commands() {
    return this.commandRouter.list();
  }
  execute(input: PluginCommandContext & { name: string }) {
    return this.commandRouter.invoke(input);
  }
  catalogContributions() {
    return [...this.published.values()]
      .filter((p) => p.enabled)
      .flatMap((p) =>
        p.runtime.contributions
          ? [
              {
                ownerPluginId: p.runtime.manifest.pluginId,
                contributions: copyContributions(p.runtime.contributions, true),
              },
            ]
          : [],
      );
  }
  async project(
    input: import("./contracts.js").PluginProjectionInput,
  ): Promise<import("./contracts.js").PluginProjectionContribution[]> {
    const active = [...this.published.values()]
      .filter((p) => p.enabled && p.runtime.project)
      .sort(
        (a, b) =>
          (a.runtime.manifest.projectionPriority ?? 0) -
            (b.runtime.manifest.projectionPriority ?? 0) ||
          a.runtime.manifest.pluginId.localeCompare(
            b.runtime.manifest.pluginId,
          ),
      );
    const output =
      [] as import("./contracts.js").PluginProjectionContribution[];
    for (const p of active) {
      const rows = await p.runtime.project!(structuredClone(input));
      const current = this.published.get(p.runtime.manifest.pluginId);
      if (current !== p || !current.enabled) continue;
      if (!Array.isArray(rows) || rows.length > 32)
        throw new DomainError(
          "unsupported",
          "plugin.projection_invalid",
          "Plugin projection returned an invalid contribution set.",
        );
      for (const row of rows) {
        if (
          row.owner !== p.runtime.manifest.pluginId ||
          typeof row.text !== "string" ||
          row.text.length > 16_000 ||
          !["before_history", "after_history"].includes(row.placement) ||
          !Array.isArray(row.sources) ||
          row.sources.length > 100
        )
          throw new DomainError(
            "unsupported",
            "plugin.projection_invalid",
            "Plugin projection contribution violates its bounded contract.",
          );
        output.push(structuredClone(row));
      }
    }
    return output;
  }
  tools(): import("./contracts.js").PluginToolView[] {
    return [...this.published.values()]
      .filter((p) => p.enabled)
      .flatMap((p) =>
        (p.runtime.manifest.tools ?? []).map((t) => {
          const descriptor = this.generationTool(p, t.descriptor);
          return {
            pluginId: p.runtime.manifest.pluginId,
            descriptor,
            modelVisibleByDefault: t.modelVisibleByDefault,
            handlerRef:
              descriptor.target.kind === "runtime"
                ? descriptor.target.handlerId
                : "",
            ...(t.callSetConstraints
              ? { callSetConstraints: structuredClone(t.callSetConstraints) }
              : {}),
          };
        }),
      );
  }
  ownsToolHandler(handlerRef: string) {
    return this.toolHandlers.has(handlerRef);
  }
  pluginToolEnabled(handlerRef: string) {
    const tool = this.toolHandlers.get(handlerRef);
    return !!tool && this.published.get(tool.pluginId)?.enabled === true;
  }
  holdPluginTool(
    call: import("../contracts/tool.js").FixedToolCall,
  ): () => void {
    if (call.tool.target.kind !== "runtime") return () => undefined;
    const registration = this.toolHandlers.get(call.tool.target.handlerId);
    if (!registration) return () => undefined;
    const p = this.published.get(registration.pluginId);
    if (!p) return () => undefined;
    p.active++;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        p.active--;
      }
    };
  }
  async dispatchPluginTool(
    handlerRef: string,
    call: import("../contracts/tool.js").FixedToolCall,
    signal: AbortSignal,
  ): Promise<import("../contracts/tool.js").ToolOutcome> {
    const item = this.toolHandlers.get(handlerRef);
    if (!item)
      return {
        status: "failed",
        error: {
          category: "expired",
          code: "plugin.handler_expired",
          message: "The frozen plugin handler is no longer available.",
        },
        effectCertainty: "none",
      };
    const p = this.published.get(item.pluginId);
    if (!p || (!p.enabled && p.generation === item.generation))
      return {
        status: "failed",
        error: {
          category: "unavailable",
          code: "plugin.disabled",
          message: "Plugin is disabled.",
        },
        effectCertainty: "none",
      };
    p.active++;
    try {
      return await item.handler(call, signal);
    } finally {
      p.active--;
    }
  }
  getModelSelection(id: string) {
    return (
      this.services.persistence.owner("plugin-model-selection").get<{
        selection: import("../contracts/model.js").ModelSelection | null;
      }>("selection/" + id)?.value.selection ?? null
    );
  }
  setModelSelection(
    ctx: CommandContext,
    id: string,
    selection: import("../contracts/model.js").ModelSelection | null,
  ): CommandReply<{ revision: Revision }> {
    const repo = this.services.persistence.owner("plugin-model-selection"),
      key = `selection/${id}`,
      receipt = `receipt/${ctx.operationId}`,
      intent = { kind: "set_model_selection", id, selection };
    try {
      const digest = commandIntentDigest(
        ctx,
        intent,
        this.services.persistence.authority,
      ).value;
      return this.services.persistence.transaction(() => {
        const oldReceipt = repo.get<{
          digest: string;
          reply: CommandReply<{ revision: Revision }>;
        }>(receipt)?.value;
        if (oldReceipt) {
          if (oldReceipt.digest !== digest)
            throw new DomainError(
              "conflict",
              "operation.intent_conflict",
              "Operation ID was used for another request.",
            );
          return { ...oldReceipt.reply, duplicate: true } as CommandReply<{
            revision: Revision;
          }>;
        }
        const old = repo.get<{
          selection: import("../contracts/model.js").ModelSelection | null;
          revision: Revision;
        }>(key);
        if (selection) this.services.models.resolve(selection);
        const revision = old
          ? ((BigInt(old.value.revision) + 1n).toString() as Revision)
          : ("1" as Revision);
        repo.put(
          key,
          {
            selection: selection ? structuredClone(selection) : null,
            revision,
          },
          old?.revision ?? null,
        );
        this.services.persistence.audit.record({
          owner: {
            moduleId: "plugin-model-selection",
            entityType: "plugin",
            entityId: id,
          },
          eventType: "plugin.model_selection.updated",
          operationId: ctx.operationId,
          actor: ctx.actor,
          summary: { configured: !!selection, revision },
          usageClass: "control",
        });
        const reply: CommandReply<{ revision: Revision }> = {
          kind: "committed",
          operation: {
            owner: {
              moduleId: "plugin-model-selection",
              entityType: "operation",
              entityId: ctx.operationId,
            },
            operationId: ctx.operationId,
          },
          value: { revision },
          duplicate: false,
        };
        repo.put(receipt, { digest, reply }, null);
        return reply;
      });
    } catch (e) {
      return { kind: "rejected", error: asContractError(e) };
    }
  }
  getState<T = unknown>(id: string, key: string) {
    return this.state.get<T>(id, key);
  }
  setState<T>(
    ctx: CommandContext,
    input: {
      pluginId: string;
      key: string;
      schemaId: string;
      value: T;
      expectedRevision?: Revision | null;
    },
  ) {
    return this.state.put<T>(ctx, input);
  }
  uiCatalog(): PluginUiCatalog {
    const entries: PluginUiEntry[] = [],
      panels: PluginUiCatalog["panels"] = [],
      pages: PluginUiCatalog["pages"] = [],
      pipelines: PluginUiCatalog["pipelines"] = [];
    for (const p of this.published.values()) {
      if (!p.enabled) continue;
      const contributions = p.runtime.contributions ?? {};
      for (const panel of contributions.panels ?? [])
        panels.push({
          ownerPluginId: p.runtime.manifest.pluginId,
          ...structuredClone(panel),
        });
      for (const page of contributions.pages ?? [])
        pages.push({
          ownerPluginId: p.runtime.manifest.pluginId,
          ...structuredClone(page),
        });
      for (const pipeline of contributions.pipelines ?? [])
        pipelines.push({
          ownerPluginId: p.runtime.manifest.pluginId,
          ...structuredClone(pipeline),
        });
      if (
        !p.runtime.manifest.uiAssetsRoot ||
        !p.runtime.manifest.entrypoints.ui
      )
        continue;
      const declared = contributions.ui?.length
        ? contributions.ui
        : [
            {
              entryId: p.runtime.manifest.pluginId,
              label: p.runtime.manifest.pluginId,
              placement: "plugin",
            },
          ];
      for (const item of declared) {
        const entrypoint = item.entrypoint ?? p.runtime.manifest.entrypoints.ui;
        entries.push({
          pluginId: p.runtime.manifest.pluginId,
          entryId: item.entryId,
          label: item.label,
          ...(item.description ? { description: item.description } : {}),
          placement: item.placement,
          rootRelativePath: `${p.runtime.manifest.uiAssetsRoot}/${entrypoint}`,
          ...(item.slot ? { slot: item.slot } : {}),
          ...(item.id ? { id: item.id } : {}),
          ...(item.component ? { component: item.component } : {}),
          ...(item.entry ? { entry: item.entry } : {}),
          ...(item.providers ? { providers: [...item.providers] } : {}),
          ...(item.supportsPopover !== undefined
            ? { supportsPopover: item.supportsPopover }
            : {}),
          ...(item.toolNames ? { toolNames: [...item.toolNames] } : {}),
          ...(item.providerType ? { providerType: item.providerType } : {}),
          ...(item.page ? { page: structuredClone(item.page) } : {}),
          ...(item.pipeline
            ? { pipeline: structuredClone(item.pipeline) }
            : {}),
        });
        if (
          item.page &&
          !pages.some(
            (x) =>
              x.ownerPluginId === p.runtime.manifest.pluginId &&
              x.id === item.page!.id,
          )
        )
          pages.push({
            ownerPluginId: p.runtime.manifest.pluginId,
            id: item.page.id,
            label: item.label,
            entryId: item.entryId,
            ...(item.page.group ? { group: item.page.group } : {}),
            ...(item.page.externalAuthOrigins
              ? { externalAuthOrigins: [...item.page.externalAuthOrigins] }
              : {}),
          });
      }
    }
    return {
      entries: entries.sort(
        (a, b) =>
          a.pluginId.localeCompare(b.pluginId) ||
          a.entryId.localeCompare(b.entryId),
      ),
      panels: panels.sort(
        (a, b) =>
          a.ownerPluginId.localeCompare(b.ownerPluginId) ||
          a.id.localeCompare(b.id),
      ),
      pages: pages.sort(
        (a, b) =>
          a.ownerPluginId.localeCompare(b.ownerPluginId) ||
          a.id.localeCompare(b.id),
      ),
      pipelines: pipelines.sort(
        (a, b) =>
          a.order - b.order || a.ownerPluginId.localeCompare(b.ownerPluginId),
      ),
    };
  }
  getUiEntries() {
    return this.uiCatalog().entries.map(({ pluginId, entryId }) => ({
      pluginId,
      entrypoint: entryId,
    }));
  }
  staticRoot(id: string) {
    return this.published.get(id)?.runtime.manifest.uiAssetsRoot;
  }
  async close() {
    for (const p of this.published.values()) {
      if (p.active) continue;
      await p.runtime.dispose?.();
    }
    this.published.clear();
  }
  private wrapCommand(p: Published, command: PluginCommand): PluginCommand {
    return {
      ...command,
      execute: async (input) => {
        if (!p.enabled)
          throw new DomainError(
            "unavailable",
            "plugin.disabled",
            "Plugin is disabled.",
          );
        p.active++;
        try {
          return await command.execute(input);
        } finally {
          p.active--;
        }
      },
    };
  }
  private generationTool(
    p: Published,
    descriptor: import("../contracts/tool.js").ToolDescriptor,
  ) {
    if (descriptor.target.kind !== "runtime") return descriptor;
    return {
      ...descriptor,
      target: {
        kind: "runtime" as const,
        handlerId: `${p.runtime.manifest.pluginId}@${p.generation}:${descriptor.target.handlerId}`,
      },
    };
  }
  private addToolHandlers(p: Published) {
    for (const item of p.runtime.manifest.tools ?? []) {
      if (item.descriptor.target.kind !== "runtime") continue;
      const local = item.descriptor.target.handlerId,
        handler = p.runtime.toolHandlers?.[local];
      if (!handler)
        throw new DomainError(
          "unsupported",
          "plugin.handler_missing",
          `Plugin tool handler ${local} is not implemented.`,
        );
      this.toolHandlers.set(
        `${p.runtime.manifest.pluginId}@${p.generation}:${local}`,
        {
          pluginId: p.runtime.manifest.pluginId,
          generation: p.generation,
          handler,
        },
      );
    }
  }
  private removeToolHandlers(pluginId: string, generation: number) {
    for (const [key, item] of this.toolHandlers)
      if (item.pluginId === pluginId && item.generation === generation)
        this.toolHandlers.delete(key);
  }
  private publishToolDefinitions(p: Published) {
    if (!p.runtime.manifest.tools?.length) return;
    const dispatcher = this.services
      .dispatcher as import("../runtime/contracts.js").ToolDispatchPort & {
      register?: (
        descriptor: import("../contracts/tool.js").ToolDescriptor,
        visible?: boolean,
        options?: {
          callSetConstraints?: Array<{
            argument: string;
            values: string[];
            rule: "exclusive";
          }>;
        },
      ) => () => void;
    };
    if (!dispatcher.register)
      throw new DomainError(
        "unavailable",
        "plugin.dispatcher_unconfigured",
        "Plugin tools require the host ToolDispatcher.",
      );
    const cleanups = p.runtime.manifest.tools.map((t) =>
      dispatcher.register!(
        this.generationTool(p, t.descriptor),
        t.modelVisibleByDefault,
        {
          ...(t.callSetConstraints
            ? { callSetConstraints: t.callSetConstraints }
            : {}),
        },
      ),
    );
    this.toolCleanup.set(p.runtime.manifest.pluginId, cleanups);
  }
  private removeToolDefinitions(pluginId: string) {
    for (const dispose of this.toolCleanup.get(pluginId) ?? []) dispose();
    this.toolCleanup.delete(pluginId);
  }
  private validate(runtime: PluginRuntime) {
    const m = runtime.manifest;
    if (
      !/^[a-z0-9][a-z0-9.-]{1,127}$/.test(m.pluginId) ||
      !m.pluginVersion ||
      m.hostApi.name !== "pico.plugin-host" ||
      m.hostApi.major !== 1
    )
      throw new DomainError(
        "unsupported",
        "plugin.manifest_invalid",
        "Plugin manifest is invalid or requires an unsupported host API.",
      );
    if (
      m.uiAssetsRoot &&
      (!m.uiAssetsRoot.startsWith("ui/") ||
        m.uiAssetsRoot.startsWith("/") ||
        m.uiAssetsRoot.split("/").some((x) => !x || x === "." || x === ".."))
    )
      throw new DomainError(
        "validation",
        "plugin.ui_root_invalid",
        "Plugin UI assets root must stay within its package.",
      );
    if (
      m.entrypoints.ui &&
      (!m.uiAssetsRoot ||
        m.entrypoints.ui.startsWith("/") ||
        m.entrypoints.ui.split("/").some((x) => !x || x === "." || x === ".."))
    )
      throw new DomainError(
        "validation",
        "plugin.ui_entry_invalid",
        "Plugin UI entry must be a relative file under a declared UI root.",
      );
    const uiIds = new Set<string>();
    for (const ui of runtime.contributions?.ui ?? []) {
      const uiIdentity = `${ui.entryId}:${ui.placement}:${ui.id ?? ""}`;
      if (
        !/^[a-z0-9][a-z0-9._-]{0,79}$/.test(ui.entryId) ||
        uiIds.has(uiIdentity) ||
        !ui.label ||
        !ui.placement
      )
        throw new DomainError(
          "validation",
          "plugin.ui_contribution_invalid",
          "Plugin UI entries must have unique entry/placement IDs and labels.",
        );
      uiIds.add(uiIdentity);
      if (
        ui.entrypoint &&
        (ui.entrypoint.startsWith("/") ||
          ui.entrypoint.split("/").some((x) => !x || x === "." || x === ".."))
      )
        throw new DomainError(
          "validation",
          "plugin.ui_entry_invalid",
          "Plugin UI entry must be relative to its asset root.",
        );
    }
    if (new Set(m.capabilities).size !== m.capabilities.length)
      throw new DomainError(
        "validation",
        "plugin.capability_duplicate",
        "Plugin capabilities must be unique.",
      );
    const routeKeys = new Set<string>();
    for (const route of runtime.routes ?? []) {
      const k = `${route.method}:${route.path}`;
      if (
        routeKeys.has(k) ||
        route.path.includes("..") ||
        !route.path.startsWith("/")
      )
        throw new DomainError(
          "validation",
          "plugin.route_invalid",
          "Plugin routes must be absolute within their plugin and unique.",
        );
      routeKeys.add(k);
      if (!m.capabilities.includes(route.capability))
        throw new DomainError(
          "forbidden",
          "plugin.route_capability",
          "Every route must declare a granted capability.",
        );
    }
    const commandKeys = new Set<string>();
    for (const c of runtime.commands ?? []) {
      const k = c.name.replace(/^\//, "").toLowerCase();
      if (commandKeys.has(k) || !/^\/?[-a-z0-9_]{1,80}$/.test(c.name))
        throw new DomainError(
          "validation",
          "plugin.command_invalid",
          "Plugin commands must be unique and valid.",
        );
      if (
        this.commandRouter
          .list()
          .some((x) => x.name.replace(/^\//, "").toLowerCase() === k)
      )
        throw new DomainError(
          "conflict",
          "plugin.command_duplicate",
          "Command name is already in use.",
        );
      commandKeys.add(k);
    }
    for (const s of m.stateSchemas) {
      if (!s.schemaId || s.dialect !== "json-schema-draft-07")
        throw new DomainError(
          "unsupported",
          "plugin.schema_dialect",
          "Plugin state schemas must use supported draft-07.",
        );
      validateTrustedSchema(s.schema, {});
    }
    const toolIds = new Set<string>();
    for (const t of m.tools ?? []) {
      if (
        toolIds.has(t.descriptor.toolId) ||
        t.descriptor.owner.moduleId !== m.pluginId ||
        (t.descriptor.source === "runtime" &&
          t.descriptor.target.kind !== "runtime")
      )
        throw new DomainError(
          "validation",
          "plugin.tool_invalid",
          "Plugin tool identity, owner, or target is invalid.",
        );
      toolIds.add(t.descriptor.toolId);
      validateTrustedSchema(t.descriptor.inputSchema, {});
      if (
        t.descriptor.target.kind === "runtime" &&
        !runtime.toolHandlers?.[t.descriptor.target.handlerId]
      )
        throw new DomainError(
          "unsupported",
          "plugin.handler_missing",
          "Every runtime plugin tool requires a real handler.",
        );
    }
  }
  private view(p: Published): PluginView {
    return {
      pluginId: p.runtime.manifest.pluginId,
      pluginVersion: p.runtime.manifest.pluginVersion,
      enabled: p.enabled,
      generation: p.generation,
      busy: p.active > 0,
      capabilities: [...p.runtime.manifest.capabilities],
      ...(p.runtime.manifest.entrypoints.ui
        ? { uiEntrypoint: p.runtime.manifest.entrypoints.ui }
        : {}),
    };
  }
}
