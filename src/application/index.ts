import { join, resolve } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import type { Request } from "express";
import type {
  ActorRef,
  CommandContext,
  JsonObject,
  Revision,
} from "../contracts/common.js";
import type { ToolOutcome } from "../contracts/tool.js";
import type { ApplicationApi } from "../server/contracts.js";
import { readRecoveryIsolation } from "../persistence/offline-recovery.js";
import { SQLitePersistence } from "../persistence/index.js";
import { SecretStore } from "./secrets.js";
import { ApplicationStateOwner } from "./state.js";
import { ModelService } from "../model/service.js";
import { ContextService } from "../context/service.js";
import {
  ThreadCoordinator,
  type RuntimeDeploymentDrainStatus,
} from "../runtime/coordinator.js";
import { createEnvironmentManager } from "../environment/manager.js";
import { EnvironmentBridge } from "./environments.js";
import { ThreadLifecycle } from "./lifecycle.js";
import { inspectExecutorArtifact } from "./releases.js";
import { ApplicationConnections } from "./connections.js";
import { ThreadQueries } from "./queries.js";
import { ModelCatalog } from "./catalog.js";
import { pluginView } from "./plugin-view.js";
import { DraftBuffer } from "./drafts.js";
import { AuxiliaryModels } from "./auxiliary.js";
import { ToolOperations } from "./tool-operations.js";
import { ObservingDispatcher } from "./dispatcher.js";
import { ExecutorToolTransport } from "../executor/transport.js";
import { builtInTools } from "../executor/tools.js";
import { PermissionService } from "../plugins/permissions.js";
import { PluginStateStore } from "../plugins/state.js";
import { PluginHost } from "../plugins/host.js";
import { ToolDispatcher } from "../plugins/tool-dispatcher.js";
import { createBuiltinPlugins, type PluginServices } from "../plugins/index.js";
import { createIntegrations } from "../integrations/index.js";
import { SessionAuth } from "../server/auth.js";
import { DomainError } from "../codec/errors.js";
import { digestJson, sha256 } from "../codec/digest.js";

export interface ApplicationOptions {
  dataDirectory?: string;
  agentPath?: string;
  containerImage?: string;
  hostAgentPort?: number;
  accessToken?: string;
  fetch?: typeof fetch;
}
export async function createApplication(options: ApplicationOptions = {}) {
  const directory = resolve(options.dataDirectory ?? "data/runtime");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const cleanup: Array<() => void | Promise<void>> = [];
  try {
    const recoveryIsolation = readRecoveryIsolation(directory);
    const persistence = new SQLitePersistence({
      path: join(directory, "runtime.sqlite"),
    });
    cleanup.push(() => persistence.close());
    const rawSecrets = new SecretStore(
      join(directory, "secrets.sqlite"),
      persistence,
    );
    cleanup.push(() => rawSecrets.close());
    const state = new ApplicationStateOwner(persistence);
    const selectedAgentArtifact = resolve(
      options.agentPath ?? "dist/executor/main.mjs",
    );
    if (existsSync(selectedAgentArtifact)) {
      const release = await inspectExecutorArtifact(selectedAgentArtifact);
      const reply = state.set(
        {
          operationId: `release-target:${release.version}:${persistence.authority.recoveryEpoch}`,
          actor: { kind: "runtime", principalId: "pico" },
          receiverAuthority: persistence.authority,
          requiredContract: { name: "pico.application", major: 1 },
        },
        "executor-target-version",
        release.version,
      );
      if (reply.kind === "rejected")
        throw new DomainError(
          reply.error.category,
          reply.error.code,
          reply.error.message,
        );
    }

    const models = new ModelService({
      persistence,
      secrets: rawSecrets,
      ...(options.fetch ? { fetch: options.fetch } : {}),
    });
    const context = new ContextService(persistence),
      drafts = new DraftBuffer();
    const auth = new SessionAuth(persistence, options.accessToken);
    const secretCapability = {
      put: (key: string, value: string) => rawSecrets.put(key, value),
      resolve: (ref: string, revision?: string) =>
        rawSecrets.resolve(ref, revision),
      replace: (ref: string, revision: string, value: string) =>
        rawSecrets.replace(ref, revision, value),
      remove: (ref: string) => rawSecrets.remove(ref),
    };
    const environments = createEnvironmentManager({
      persistence,
      dataDirectory: directory,
      podmanRoot:
        process.env.PICO_PODMAN_ROOT ??
        join(options.dataDirectory ?? "data/runtime", "podman"),
      resolveSecret: async (ref, revision) =>
        (await rawSecrets.resolve(ref, revision)).value,
      ...(options.fetch ? { executorFetch: options.fetch } : {}),
      operationJournalPath: (id) =>
        join(directory, "environments", id, "operations.sqlite"),
    });
    cleanup.push(() => environments.close());
    const environmentBridge = new EnvironmentBridge(
      persistence,
      environments,
      state,
      rawSecrets,
    );
    const toolOperations = new ToolOperations(persistence),
      auxiliary = new AuxiliaryModels(models);
    let host!: PluginHost;
    let runtime!: ThreadCoordinator;
    const permissions = new PermissionService(
      persistence,
      { runtime: "allow", executor: "ask", mcp: "ask" },
      {
        selection: () => host?.getModelSelection("pico.permissions") ?? null,
        invoke: auxiliary,
      },
    );
    const executor = new ExecutorToolTransport({
      persistence,
      runtimeAuthority: persistence.authority,
      clientFor: (call, purpose) =>
        environmentBridge.client(call.threadId, purpose ?? "execute"),
      withClient: (call, purpose, action) =>
        environmentBridge.withClient(call.threadId, purpose, action),
      workspace: {
        resolve: (call) => environmentBridge.workspace(call.threadId),
      },
    });
    cleanup.push(() => executor.close());
    const toolSettings = (id: string) =>
      state.get<Record<string, boolean>>(`thread-tools:${id}`) ?? {};
    let integrations!: ReturnType<typeof createIntegrations>;
    const dispatcher = new ToolDispatcher(persistence, permissions, {
      runtime: (handler, call, signal) =>
        toolOperations.execute(call, () =>
          host.dispatchPluginTool(handler, call, signal),
        ),
      executor: (call, signal) =>
        environmentBridge.withDemand(call.threadId, () =>
          executor.execute(call, signal),
        ),
      mcp: (serverId, name, call, signal) =>
        toolOperations.execute(call, async () => {
          if (call.tool.target.kind !== "mcp")
            throw new DomainError(
              "conflict",
              "mcp.target",
              "Invalid MCP tool target.",
            );
          const result = await integrations.mcp.callFrozen(
            serverId,
            name,
            call.actualArguments,
            call.tool.target.revision,
            signal,
          );
          return {
            status: "completed",
            result: { value: JSON.parse(JSON.stringify(result)) },
            effectCertainty: "observed",
          } as ToolOutcome;
        }),
      recover: async (call, signal) =>
        call.tool.target.kind === "executor"
          ? executor.recover(call, signal)
          : toolOperations.recover(call),
      hold: (call) => host?.holdPluginTool(call) ?? (() => {}),
      visible: (threadId, _actor, descriptor, defaultVisible) =>
        (toolSettings(threadId)[descriptor.name] ?? defaultVisible) &&
        (descriptor.target.kind !== "executor" ||
          state.bindings.get(
            state.threadMetadata.get(threadId)?.bindingRef ?? "",
          )?.kind !== "runtime") &&
        (descriptor.target.kind !== "runtime" ||
          !host?.ownsToolHandler(descriptor.target.handlerId) ||
          host.pluginToolEnabled(descriptor.target.handlerId)),
      allowAsk: (call) =>
        call.tool.target.kind === "mcp" &&
        integrations?.qq.allowsMcpTool(
          call.threadId,
          call.tool.target.serverId,
        ) === true,
    });
    const lifecycle = new ThreadLifecycle({
      persistence,
      state,
      get runtime() {
        return runtime;
      },
      models,
      environments,
      dataDirectory: directory,
      agentPath: selectedAgentArtifact,
      hostPort: options.hostAgentPort ?? 8787,
      ...(options.fetch ? { executorFetch: options.fetch } : {}),
      resolveSecret: async (ref, revision) =>
        (await rawSecrets.resolve(ref, revision)).value,
      putSecretIfAbsent: (key, value) => rawSecrets.putIfAbsent(key, value),
      ...(options.containerImage
        ? { containerImage: options.containerImage }
        : {}),
    });
    const commandContext = (
      operationId: string,
      actor: ActorRef,
    ): CommandContext => ({
      operationId,
      actor,
      receiverAuthority: persistence.authority,
      requiredContract: { name: "pico.application", major: 1 },
    });
    const enableQqMcpTools = (
      ctx: CommandContext,
      threadId: string,
      serverId: string | undefined,
    ) => {
      if (!serverId) return;
      const names = dispatcher
        .listRegistered()
        .filter(
          (tool) =>
            tool.target.kind === "mcp" &&
            tool.target.serverId === serverId,
        )
        .map((tool) => tool.name);
      if (!names.length) return;
      const current = toolSettings(threadId);
      const next = { ...current };
      for (const name of names) next[name] = true;
      if (names.every((name) => current[name] === true)) return;
      const operationSuffix = digestJson({ threadId, current, next }).value.slice(
        0,
        24,
      );
      const reply = state.set(
        { ...ctx, operationId: `${ctx.operationId}:mcp-tools:${operationSuffix}` },
        `thread-tools:${threadId}`,
        next,
      );
      if (reply.kind === "rejected")
        throw new DomainError(
          reply.error.category,
          reply.error.code,
          reply.error.message,
        );
    };
    const relationships = {
      get: (threadId: string) => {
        const metadata = state.threadMetadata.get(threadId);
        if (!metadata || metadata.hiddenAt) return undefined;
        let root = metadata;
        const seen = new Set<string>();
        while (root.parentThreadId) {
          if (seen.has(root.threadId))
            throw new DomainError(
              "internal",
              "thread.tree_cycle",
              "Invalid Thread relationship.",
            );
          seen.add(root.threadId);
          const parent = state.threadMetadata.get(root.parentThreadId);
          if (!parent) break;
          root = parent;
        }
        return {
          threadId,
          parentThreadId: metadata.parentThreadId ?? null,
          rootThreadId: root.threadId,
          projectId: metadata.projectId,
          ownerPrincipalId: root.ownerPrincipalId ?? "owner",
        };
      },
      children: (threadId: string) =>
        state.threadMetadata
          .list()
          .filter((m) => m.parentThreadId === threadId && !m.hiddenAt)
          .flatMap((m) => {
            const result = runtime.get(m.threadId);
            return result.kind === "found"
              ? [
                  {
                    ...result.value,
                    ...(m.projectId ? { projectId: m.projectId } : {}),
                  },
                ]
              : [];
          }),
    };
    const leases = {
      renew: async (input: {
        threadId: string;
        pluginId: string;
        leaseId: string;
        ttlMs: number;
      }) =>
        environmentBridge.renew({
          threadId: input.threadId,
          ownerId: input.pluginId,
          leaseId: input.leaseId,
          source: "plugin",
        }),
      release: async (input: {
        threadId: string;
        pluginId: string;
        leaseId: string;
      }) =>
        environmentBridge.release({
          threadId: input.threadId,
          ownerId: input.pluginId,
          leaseId: input.leaseId,
          source: "plugin",
        }),
    };
    integrations = createIntegrations({
      persistence,
      secrets: secretCapability,
      dispatcher,
      threads: () => runtime,
      leases,
      commandContext,
      spawnOrResolveChat: async (config, chatId) => {
        const key = `qq-route:${config.projectId}:${chatId}`,
          existing = state.get<{ threadId: string; projectId: string }>(key);
        const ctx = commandContext(`qq-route:${sha256(key).value}`, {
          kind: "integration",
          principalId: `qq:${chatId}`,
          originOwner: {
            moduleId: "pico.qq-adapter",
            entityType: "chat",
            entityId: chatId,
          },
        });
        if (existing) {
          enableQqMcpTools(ctx, existing.threadId, config.snowlumaServerId);
          return existing;
        }
        const kind = String(
          config.executorTemplate.executorKind ??
            config.executorTemplate.kind ??
            "host",
        );
        const reply = await lifecycle.create(ctx, {
          threadId: `qq-${sha256(key).value.slice(0, 32)}`,
          projectId: config.projectId,
          title: `QQ ${chatId}`,
          executorKind:
            kind === "container"
              ? "container"
              : kind === "remote"
                ? "remote"
                : "host",
          ...(typeof config.executorTemplate.remoteConnectionId === "string"
            ? { remoteConnectionId: config.executorTemplate.remoteConnectionId }
            : {}),
          ...(typeof config.executorTemplate.workspacePath === "string"
            ? { remoteWorkspacePath: config.executorTemplate.workspacePath }
            : {}),
        });
        if (reply.kind === "rejected")
          throw new DomainError(
            reply.error.category,
            reply.error.code,
            reply.error.message,
          );
        if (reply.kind === "accepted")
          throw new DomainError(
            "busy",
            "qq.thread_create_pending",
            "QQ Thread creation is still in progress. Retry the incoming message.",
          );
        const value = {
          threadId: reply.value.threadId,
          projectId: config.projectId,
        };
        enableQqMcpTools(ctx, value.threadId, config.snowlumaServerId);
        state.set(
          { ...ctx, operationId: `${ctx.operationId}:route` },
          key,
          value,
        );
        return value;
      },
    });
    cleanup.push(() => integrations.close());
    const pluginState = new PluginStateStore(persistence);
    const services: PluginServices = {
      persistence,
      state: pluginState,
      models,
      modelRegistrations: models,
      auxModel: auxiliary,
      dispatcher,
      toolCatalog: () => dispatcher.listRegistered(),
      permissions,
      context,
      threads: () => runtime,
      secrets: secretCapability,
      leases,
      modelsUsage: () => models.usageEntries(),
      modelsInvocations: {
        forExecution: (threadId, executionId) =>
          models.diagnosticsForExecution(executionId, {
            moduleId: "runtime",
            entityType: "thread",
            entityId: threadId,
          }),
      },
      repository: (id) => persistence.owner(`plugin:${id}`),
      projects: {
        list: () => state.projects.list(),
        get: (id) => state.projects.get(id),
        forThread: (id) => {
          const projectId = state.threadMetadata.get(id)?.projectId;
          return projectId ? state.projects.get(projectId) : undefined;
        },
      },
      workspace: {
        get: (id) => {
          const metadata = state.threadMetadata.get(id);
          const binding = metadata && state.bindings.get(metadata.bindingRef);
          return binding && !metadata?.hiddenAt
            ? {
                kind: binding.kind,
                label: binding.label,
                workspacePath:
                  binding.kind === "runtime" ? null : metadata!.workspacePath,
                ...(binding.environmentId
                  ? { environmentId: binding.environmentId }
                  : {}),
              }
            : undefined;
        },
      },
      spawnThread: (ctx, input) => lifecycle.spawn(ctx, input),
      relationships,
      providerAdapters: {
        register: (typeId, adapter) =>
          models.registerProviderAdapter(typeId, adapter),
      },
      modelCatalog: models,
      integrations: {
        mcp: integrations.mcp,
        mcpAdmin: integrations.mcp,
        qq: integrations.qq,
      },
    };
    host = new PluginHost(services);
    services.commands = host.commandPort;
    cleanup.push(() => host.close());
    const builtins = createBuiltinPlugins(services, permissions);
    const baseProjection = builtins.projection(host);
    runtime = new ThreadCoordinator({
      persistence,
      autoStart: false,
      ports: {
        context,
        models,
        contextBudget: () => {
          const settings = state.get<{
            contextWindowTokens?: number;
            compactionThresholdTokens?: number;
            keepRecentTokens?: number;
          }>("context-management");
          return {
            windowTokens: settings?.contextWindowTokens ?? 272000,
            autoCompactThreshold: settings?.compactionThresholdTokens ?? 256000,
            keepRecentTokens: settings?.keepRecentTokens ?? 16000,
          };
        },
        dispatcher: new ObservingDispatcher(
          dispatcher,
          executor,
          toolOperations,
        ),
        projection: {
          async project(input) {
            const projection = await baseProjection.project(input);
            const qqConfiguration = integrations.qq.configuration();
            const serverId =
              typeof qqConfiguration?.snowlumaServerId === "string"
                ? qqConfiguration.snowlumaServerId
                : undefined;
            const availableMcpTools = serverId
              ? dispatcher
                  .listRegistered()
                  .filter(
                    (tool) =>
                      tool.target.kind === "mcp" &&
                      tool.target.serverId === serverId,
                  )
                  .map((tool) => tool.name)
              : [];
            const qqAddition = integrations.qq.promptAddition(
              input.threadId,
              availableMcpTools,
            );
            return qqAddition
              ? {
                  ...projection,
                  systemAdditions: [
                    ...projection.systemAdditions,
                    qqAddition,
                  ],
                }
              : projection;
          },
        },
        continuation: builtins.continuation,
        ...("beforePrimaryModel" in builtins
          ? { beforePrimaryModel: builtins.beforePrimaryModel }
          : {}),
        onAssistantCommitted: builtins.onAssistantCommitted,
      },
      onDraft: (threadId, executionId, event) =>
        drafts.add(threadId, executionId, event),
    });
    cleanup.push(() => runtime.close());
    for (const tool of builtInTools()) {
      const owner = {
        moduleId: "executor",
        entityType: "tool",
        entityId: tool.name,
      };
      dispatcher.register({
        toolId: `executor.${tool.name}`,
        owner,
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
        schema: {
          owner,
          schemaId: tool.schemaId,
          revision: "1" as Revision,
          dialect: "json-schema-draft-07",
          digest: digestJson(tool.inputSchema),
        },
        source: "executor",
        target: { kind: "executor", name: tool.name },
        resultMaxBytes:
          tool.name === "read_image" ? 8 * 1024 * 1024 : 1024 * 1024,
        runWithinMs: 300_000,
      });
    }
    for (const plugin of builtins.runtimes) await host.register(plugin);
    const modelCatalog = new ModelCatalog(models, host, runtime, {
      put: (_ctx, key, value) => rawSecrets.put(key, value),
    });
    const threadQueries = new ThreadQueries(
      persistence,
      runtime,
      context,
      state,
      models,
    );
    const connections = new ApplicationConnections(
      persistence,
      state,
      rawSecrets,
      (next, previous) => {
        // Profile routing is creation-time input. Existing Thread bindings keep their endpoint.
        if (
          !previous ||
          previous.endpointUrl !== next.endpointUrl ||
          (previous.secretRef === next.secretRef &&
            previous.credentialRevision === next.credentialRevision)
        )
          return;
        const bindings = state.bindings
          .list()
          .filter((binding) => binding.connectionId === next.id);
        for (const binding of bindings) {
          const current = environments.configs.get(
            binding.environmentId ?? binding.id,
          );
          if (!current || current.value.endpoint !== next.endpointUrl) continue;
          environments.configs.update(current.value.id, current.revision, {
            tokenRef: next.secretRef ?? null,
            credentialRevision: next.credentialRevision ?? null,
          });
        }
      },
    );
    const api: ApplicationApi = {
      persistence,
      runtime,
      context,
      models,
      plugins: host,
      state,
      threadLifecycle: lifecycle,
      connections,
      modelCatalog,
      drafts: {
        read: (...args) => drafts.read(...args),
        handoffState: (threadId, executionIds) =>
          executionIds.map((executionId) => {
            const execution = runtime.executionById(threadId, executionId);
            return {
              executionId,
              status: execution?.state ?? null,
              assistantSeq:
                execution?.assistantSeq === undefined
                  ? null
                  : Number.isSafeInteger(Number(execution.assistantSeq))
                    ? Number(execution.assistantSeq)
                    : null,
            };
          }),
      },
      threadQueries,
      mcp: integrations.mcp,
      workspaces: environmentBridge,
      secrets: {
        put: (_ctx, key, value) => rawSecrets.put(key, value),
        resolve: secretCapability.resolve,
        remove: (_ctx, ref) => rawSecrets.remove(ref),
      },
      environments: {
        lifecycle: {
          observe: async (ref) =>
            (await environments.lifecycle(ref)).observe(ref),
          ensureAvailable: async (ref) =>
            (await environments.lifecycle(ref)).ensureAvailable(ref),
          stop: async (ref, control) =>
            (await environments.lifecycle(ref)).stop(ref, control),
          restart: async (ref, control) =>
            (await environments.lifecycle(ref)).restart(ref, control),
          update: async (...args) =>
            (await environments.lifecycle(args[1])).update(...args),
        },
        resolve: (id) => environmentBridge.resolve(id),
        probe: (id) => environmentBridge.probe(id),
        restart: (id, ctx) => environmentBridge.restart(id, ctx),
        update: (id, ctx) => environmentBridge.update(id, ctx),
      },
      commandContext: (request: Request, operationId?: string) =>
        auth.context(request, operationId),
      pluginQueries: {
        view: () => pluginView(host),
        setEnabled: (ctx, id, enabled) => host.setEnabled(ctx, id, enabled),
        route: (id, request) => host.route(id, request),
        execute: (input) =>
          host.execute({
            commandContext: input.context,
            actor: input.context.actor,
            ...(input.threadId ? { threadId: input.threadId } : {}),
            name: input.command,
            arguments: input.arguments,
          }),
      },
      threadTools: {
        list: (id) =>
          dispatcher.listRegistered().map((tool) => ({
            name: tool.name,
            description: tool.description,
            source: tool.source,
            enabled: dispatcher.modelVisible(
              id,
              { kind: "agent", principalId: `agent:${id}` },
              tool.toolId,
            ),
            modelVisible: dispatcher.modelVisible(
              id,
              { kind: "agent", principalId: `agent:${id}` },
              tool.toolId,
            ),
          })),
        setEnabled: (ctx, id, input) => {
          const current = toolSettings(id);
          const reply = state.set(ctx, `thread-tools:${id}`, {
            ...current,
            [input.name]: input.enabled,
          });
          if (reply.kind === "rejected")
            throw new DomainError(
              reply.error.category,
              reply.error.code,
              reply.error.message,
            );
          return api.threadTools.list(id);
        },
      },
      commands: {
        list: () => host.commands(),
        execute: async (input) => {
          const text = input.name.trim().replace(/^\//, "");
          const split = text.search(/\s/);
          const name = split < 0 ? text : text.slice(0, split);
          const args = split < 0 ? input.arguments : text.slice(split + 1);
          const result = await host.execute({
            commandContext: input.context,
            actor: input.context.actor,
            ...(input.threadId ? { threadId: input.threadId } : {}),
            name,
            arguments: args,
          });
          return {
            accepted: true,
            command: { text: result.text ?? "", severity: "notice" },
            ...(result.data !== undefined ? { data: result.data } : {}),
          };
        },
      },
    };
    if (recoveryIsolation)
      runtime.quarantineRestoredThreads(recoveryIsolation.recoveryEpoch);
    runtime.start();
    let maintenanceRunning = false;
    let maintenancePaused = false;
    let maintenanceTask: Promise<unknown> | undefined;
    const timer = setInterval(() => {
      if (maintenanceRunning || maintenancePaused) return;
      maintenanceRunning = true;
      maintenanceTask = Promise.all([
        environmentBridge.maintenance(),
        runtime.reconcileUncertain({ limit: 16 }),
      ])
        .catch(() => {})
        .finally(() => {
          try {
            persistence.maintenance();
            drafts.prune();
            auth.maintenance();
            rawSecrets.sweepOrphans([
              ...models.secretReferences(),
              ...host.secretReferences(),
              ...integrations.secretReferences(),
              ...state.executorConnections
                .list()
                .flatMap((item) => (item.secretRef ? [item.secretRef] : [])),
              ...environments.secretReferences(),
            ]);
          } catch {
            /* The reliable owners retain failed cleanup for the next cycle. */
          } finally {
            maintenanceRunning = false;
          }
        });
    }, 20_000);
    timer.unref();
    cleanup.push(() => clearInterval(timer));
    let closing: Promise<void> | undefined;
    const deploymentDrain = {
      begin() {
        maintenancePaused = true;
        runtime.beginDeploymentDrain();
        return this.status();
      },
      cancel() {
        if (maintenancePaused) runtime.cancelDeploymentDrain();
        maintenancePaused = false;
        return this.status();
      },
      status(): Omit<RuntimeDeploymentDrainStatus, "scope"> & {
        scope: "thread-coordinator+application-maintenance";
        maintenanceActive: boolean;
        maintenancePaused: boolean;
      } {
        const runtimeStatus = runtime.deploymentDrainStatus();
        const blockers = [...runtimeStatus.blockers];
        if (maintenanceRunning) blockers.push("application.maintenance_active");
        return {
          ...runtimeStatus,
          scope: "thread-coordinator+application-maintenance",
          ready: runtimeStatus.draining && blockers.length === 0,
          blockers,
          maintenanceActive: maintenanceRunning,
          maintenancePaused,
        };
      },
    };
    return {
      ...api,
      deploymentDrain,
      auth,
      environmentBridge,
      services,
      builtins,
      directory,
      async close() {
        return (closing ??= (async () => {
          clearInterval(timer);
          await runtime.close();
          await maintenanceTask?.catch(() => {});
          await integrations.close();
          await host.close();
          executor.close();
          await environments.close();
          rawSecrets.close();
          persistence.close();
        })());
      },
    };
  } catch (error) {
    for (const close of cleanup.reverse()) {
      try {
        await close();
      } catch {
        /* Preserve original initialization failure. */
      }
    }
    throw error;
  }
}
