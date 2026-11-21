import { mkdirSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import type {
  CommandContext,
  CommandReply,
  Revision,
} from "../contracts/common.js";
import type { Persistence } from "../contracts/persistence.js";
import type {
  ThreadCoordinatorPort,
  ThreadView,
} from "../runtime/contracts.js";
import type { ModelService } from "../model/service.js";
import type { ApplicationStateOwner } from "./state.js";
import type { EnvironmentManager } from "../environment/manager.js";
import type {
  ThreadLifecyclePort,
  ProjectRecord,
} from "../server/contracts.js";
import { DomainError, asContractError } from "../codec/errors.js";
import { sha256 } from "../codec/digest.js";
import { commandIntentDigest } from "../codec/intent.js";
import { prepareManagedExecutor } from "./releases.js";
import { newId } from "../codec/id.js";
import { ExecutorClient } from "../executor/client.js";
import type { WorkspaceTargetRef } from "../executor/contracts.js";
function value<T>(reply: CommandReply<T>): T {
  if (reply.kind === "committed") return reply.value;
  if (reply.kind === "rejected")
    throw new DomainError(
      reply.error.category,
      reply.error.code,
      reply.error.message,
    );
  throw new DomainError(
    "busy",
    "operation.pending",
    "The operation is pending.",
  );
}
const child = (ctx: CommandContext, suffix: string): CommandContext => ({
  ...ctx,
  operationId: `${ctx.operationId}:${suffix}`,
});
export class ThreadLifecycle implements ThreadLifecyclePort {
  private readonly active = new Map<
    string,
    Promise<CommandReply<ThreadView>>
  >();
  private readonly environmentBootstraps = new Map<string, Promise<void>>();
  constructor(
    private readonly dependencies: {
      persistence: Persistence;
      state: ApplicationStateOwner;
      runtime: ThreadCoordinatorPort;
      models: ModelService;
      environments: EnvironmentManager;
      dataDirectory: string;
      agentPath: string;
      releaseCatalog?: string;
      containerImage?: string;
      hostPort: number;
      resolveSecret?: (
        ref: string,
        revision?: string,
      ) => Promise<string | undefined>;
      putSecretIfAbsent?: (
        key: string,
        value: string,
      ) => { ref: string; revision: string };
      executorFetch?: typeof fetch;
    },
  ) {}
  async create(
    ctx: CommandContext,
    input: Parameters<ThreadLifecyclePort["create"]>[1] & {
      parentThreadId?: string;
      inheritBinding?: string;
      selection?: import("../contracts/model.js").ModelSelection;
    },
  ): Promise<CommandReply<ThreadView>> {
    let digest: string;
    try {
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(input.threadId))
        throw new DomainError(
          "validation",
          "thread.id_invalid",
          "Invalid Thread id.",
        );
      if (
        typeof input.title !== "string" ||
        !input.title.trim() ||
        input.title.length > 200
      )
        throw new DomainError(
          "validation",
          "thread.title_invalid",
          "Invalid Thread title.",
        );
      if (input.projectId && !/^[A-Za-z0-9_-]{1,128}$/.test(input.projectId))
        throw new DomainError(
          "validation",
          "project.id_invalid",
          "Invalid Project id.",
        );
      digest = commandIntentDigest(
        ctx,
        input,
        this.dependencies.persistence.authority,
      ).value;
    } catch (error) {
      return { kind: "rejected", error: asContractError(error) };
    }
    const repository = this.dependencies.persistence.owner(
      "application.lifecycle",
    );
    const key = `create/${ctx.operationId}`;
    const existing = repository.get<{
      digest: string;
      reply?: CommandReply<ThreadView>;
    }>(key);
    if (existing && existing.value.digest !== digest)
      return {
        kind: "rejected",
        error: {
          category: "conflict",
          code: "operation.intent",
          message: "Operation ID has a different intent.",
        },
      };
    if (existing?.value.reply)
      return {
        ...existing.value.reply,
        duplicate: true,
      } as CommandReply<ThreadView>;
    const running = this.active.get(ctx.operationId);
    if (running) return running;
    if (!existing) repository.put(key, { digest }, null);
    const promise = this.createOnce(ctx, input)
      .then((reply) => {
        if (reply.kind !== "committed") return reply;
        const row = repository.get(key)!;
        repository.put(key, { digest, reply }, row.revision);
        return reply;
      })
      .finally(() => this.active.delete(ctx.operationId));
    this.active.set(ctx.operationId, promise);
    return promise;
  }
  private async createOnce(
    ctx: CommandContext,
    input: Parameters<ThreadLifecyclePort["create"]>[1] & {
      parentThreadId?: string;
      inheritBinding?: string;
      selection?: import("../contracts/model.js").ModelSelection;
    },
  ): Promise<CommandReply<ThreadView>> {
    const { state, runtime, models, environments, dataDirectory } =
      this.dependencies;
    try {
      const project = input.projectId
        ? state.projects.get(input.projectId)
        : undefined;
      if (input.projectId && !project)
        throw new DomainError(
          "not_found",
          "project.missing",
          "Project not found.",
        );
      if (
        input.executorKind === "remote" &&
        input.projectId &&
        !input.parentThreadId &&
        !input.remoteWorkspacePath
      )
        throw new DomainError(
          "validation",
          "workspace.required",
          "A remote workspace path is required for a Project Thread.",
        );
      const remoteProfile =
        input.executorKind === "remote" && input.remoteConnectionId
          ? state.executorConnections.get(input.remoteConnectionId)
          : undefined;
      if (
        input.executorKind === "remote" &&
        !input.parentThreadId &&
        !remoteProfile
      )
        throw new DomainError(
          "not_found",
          "connection.missing",
          "Executor connection not found.",
        );
      const preferred = state.get<
        import("../contracts/model.js").ModelSelection
      >("default-model-selection");
      const first = models.listCatalog().models[0];
      const selection =
        input.selection ??
        preferred ??
        (first
          ? {
              instanceId: first.instance.id,
              modelId: first.model.id,
              adapterId:
                models
                  .listModelAdapters()
                  .find((a) => a.protocols.includes(first.model.protocol))
                  ?.id ?? first.model.protocol,
              parameters: {},
            }
          : undefined);
      if (!selection)
        throw new DomainError(
          "validation",
          "model.configuration_required",
          "Configure a model before creating a Thread.",
        );
      models.resolve(selection);
      const inheritedMetadata = input.parentThreadId
        ? state.threadMetadata.get(input.parentThreadId)
        : undefined;
      let validatedWorkspace: WorkspaceTargetRef | undefined =
        inheritedMetadata?.validatedWorkspace;
      const workspacePath =
        inheritedMetadata?.workspacePath ??
        (input.executorKind === "runtime"
          ? ""
          : input.executorKind === "remote"
            ? (input.remoteWorkspacePath ?? project?.workspacePath ?? "")
            : resolve(
                project?.workspacePath ??
                  join(
                    dataDirectory,
                    "workspaces",
                    project?.id ?? input.threadId,
                  ),
              ));
      let frozenWorkspacePath = workspacePath;
      const bindingId =
        input.inheritBinding ??
        (project
          ? `project-${project.id}-${input.executorKind}${
              remoteProfile
                ? `-${remoteProfile.id}-profile-${remoteProfile.revision}`
                : ""
            }`
          : `thread-${input.threadId}`);
      let binding = state.bindings.get(bindingId);
      if (!binding) {
        let envId: string | undefined;
        if (input.executorKind === "runtime") {
          envId = undefined;
        } else if (input.executorKind === "remote") {
          const connection = remoteProfile;
          if (!connection)
            throw new DomainError(
              "not_found",
              "connection.missing",
              "Executor connection not found.",
            );
          const token = connection.secretRef
            ? await this.dependencies.resolveSecret?.(
                connection.secretRef,
                connection.credentialRevision,
              )
            : undefined;
          const client = new ExecutorClient(
            connection.endpointUrl,
            token,
            this.dependencies.executorFetch ?? fetch,
          );
          let info: any;
          try {
            info = await client.info();
          } catch {
            throw new DomainError(
              "unavailable",
              "executor.connection_unavailable",
              "Remote Executor is unavailable.",
            );
          }
          if (
            info?.protocol?.name !== "pico.executor" ||
            info.protocol.major !== 1
          )
            throw new DomainError(
              "unsupported",
              "executor.protocol",
              "Remote Executor protocol is incompatible.",
            );
          const defaultWorkspace = info.defaultWorkspace;
          if (
            !defaultWorkspace ||
            typeof defaultWorkspace.rootPath !== "string" ||
            !defaultWorkspace.rootPath ||
            !["posix", "windows"].includes(defaultWorkspace.pathFlavor) ||
            !["host", "scoped"].includes(defaultWorkspace.filesystemMode) ||
            typeof defaultWorkspace.workspaceId !== "string" ||
            typeof defaultWorkspace.configurationRevision !== "string"
          )
            throw new DomainError(
              "unsupported",
              "executor.default_workspace_missing",
              "Remote Executor did not provide a default workspace.",
            );
          const requestedPath = workspacePath || defaultWorkspace.rootPath;
          let validated: WorkspaceTargetRef;
          try {
            validated = await client.validateWorkspace({
              authority: info.authority,
              workspaceId: defaultWorkspace.workspaceId,
              configurationRevision: defaultWorkspace.configurationRevision,
              location: {
                pathFlavor: defaultWorkspace.pathFlavor,
                rootPath: requestedPath,
              },
              filesystemMode: defaultWorkspace.filesystemMode,
              relativeWorkingDirectory: ".",
            });
          } catch {
            throw new DomainError(
              "validation",
              "executor.workspace_invalid",
              "Remote workspace path is invalid or outside the allowed workspace.",
            );
          }
          if (
            !validated ||
            validated.authority.executorInstallationId !==
              info.authority?.executorInstallationId ||
            validated.authority.recoveryEpoch !==
              info.authority?.recoveryEpoch ||
            validated.workspaceId !== defaultWorkspace.workspaceId ||
            validated.configurationRevision !==
              defaultWorkspace.configurationRevision ||
            validated.location?.pathFlavor !== defaultWorkspace.pathFlavor ||
            typeof validated.location?.rootPath !== "string" ||
            !validated.location.rootPath ||
            validated.filesystemMode !== defaultWorkspace.filesystemMode ||
            validated.relativeWorkingDirectory !== "."
          )
            throw new DomainError(
              "unsupported",
              "executor.workspace_response_invalid",
              "Remote Executor returned an incompatible workspace reference.",
            );
          validatedWorkspace = validated;
          frozenWorkspacePath = validated.location.rootPath;
          envId = `remote-${connection.id}-profile-${connection.revision}`;
          if (!environments.configs.get(envId))
            environments.createRemote(child(ctx, "environment"), {
              id: envId,
              label: connection.name,
              endpoint: connection.endpointUrl,
              ...(connection.secretRef
                ? { tokenRef: connection.secretRef }
                : {}),
              workspaceRoot: defaultWorkspace.rootPath,
              workspaceId: defaultWorkspace.workspaceId,
              pathFlavor: validated.location.pathFlavor,
              filesystemMode: validated.filesystemMode,
            });
        } else if (input.executorKind === "host") {
          mkdirSync(workspacePath, { recursive: true, mode: 0o700 });
          envId = "managed-host";
          await this.ensureManagedHost(ctx, envId, dataDirectory);
        } else {
          if (!this.dependencies.containerImage)
            throw new DomainError(
              "validation",
              "container.image_required",
              "Configure the Executor container image before creating a container Thread.",
            );
          mkdirSync(workspacePath, { recursive: true, mode: 0o700 });
          envId = bindingId;
          const credential = this.dependencies.putSecretIfAbsent?.(
            `managed-container/${sha256(bindingId).value}`,
            randomBytes(32).toString("base64url"),
          );
          if (!credential)
            throw new DomainError(
              "unavailable",
              "secret.store_unavailable",
              "The Executor credential store is unavailable.",
            );
          await environments.createContainer(child(ctx, "environment"), {
            id: envId,
            label: project?.name ?? "Container",
            image: this.dependencies.containerImage,
            workspacePath,
            workspaceId: envId,
            tokenRef: credential.ref,
            credentialRevision: credential.revision,
            updateCommand: [],
            versionCommand: ["node", "/opt/pico/main.mjs", "--version"],
          });
        }
        binding = {
          id: bindingId,
          kind:
            input.executorKind === "runtime"
              ? "runtime"
              : input.executorKind === "remote"
                ? "remote-host"
                : input.executorKind,
          label:
            input.executorKind === "runtime"
              ? "Chat"
              : input.executorKind === "remote"
                ? "Remote Executor"
                : input.executorKind === "host"
                  ? "Host"
                  : (project?.name ?? "Container"),
          workspacePath: frozenWorkspacePath,
          ...(input.remoteConnectionId
            ? { connectionId: input.remoteConnectionId }
            : {}),
          revision: "0" as Revision,
        };
        // The environment identifier is a stable public binding field; no owner reads another owner's rows.
        if (envId) binding = { ...binding, environmentId: envId };
      }
      return this.dependencies.persistence.transaction(() => {
        const savedBinding =
          state.bindings.get(bindingId) ??
          value(state.bindings.put(child(ctx, "binding"), binding!));
        const created = runtime.create(child(ctx, "thread"), {
          threadId: input.threadId,
          title: input.title,
          modelSelection: selection,
          ...(input.projectId ? { projectId: input.projectId } : {}),
          bindingRef: savedBinding.id,
        });
        const thread = value(created);
        value(
          state.threadMetadata.put(child(ctx, "metadata"), {
            threadId: thread.threadId,
            projectId: input.projectId ?? null,
            workspacePath: frozenWorkspacePath,
            ...(validatedWorkspace ? { validatedWorkspace } : {}),
            bindingRef: savedBinding.id,
            parentThreadId: input.parentThreadId ?? null,
            ownerPrincipalId:
              inheritedMetadata?.ownerPrincipalId ?? ctx.actor.principalId,
            createdByAgent: ctx.actor.kind === "agent",
            revision: "0" as Revision,
          }),
        );
        if (input.parentThreadId) {
          const inheritedTools = state.get<Record<string, boolean>>(
            `thread-tools:${input.parentThreadId}`,
          );
          if (inheritedTools)
            value(
              state.set(
                child(ctx, `inherit-tools:${thread.threadId}`),
                `thread-tools:${thread.threadId}`,
                inheritedTools,
              ),
            );
        }
        return { ...created, value: thread } as CommandReply<ThreadView>;
      });
    } catch (error) {
      return { kind: "rejected", error: asContractError(error) };
    }
  }
  async spawn(
    ctx: CommandContext,
    input: {
      parentThreadId: string;
      title: string;
      message?: string;
      threadId?: string;
    },
  ): Promise<CommandReply<ThreadView>> {
    const parent = this.dependencies.state.threadMetadata.get(
        input.parentThreadId,
      ),
      runtimeParent = this.dependencies.runtime.get(input.parentThreadId);
    if (!parent || runtimeParent.kind !== "found" || parent.hiddenAt)
      return {
        kind: "rejected",
        error: {
          category: "not_found",
          code: "parent.missing",
          message: "Parent Thread not found.",
        },
      };
    if (
      ctx.actor.kind === "agent" &&
      (ctx.actor.originOwner?.moduleId !== "runtime" ||
        ctx.actor.originOwner.entityId !== input.parentThreadId)
    )
      return {
        kind: "rejected",
        error: {
          category: "forbidden",
          code: "thread.parent_scope",
          message: "The Agent cannot spawn outside its own Thread.",
        },
      };
    const binding = this.dependencies.state.bindings.get(parent.bindingRef);
    if (!binding)
      return {
        kind: "rejected",
        error: {
          category: "not_found",
          code: "parent.binding_missing",
          message: "Parent Thread Executor binding not found.",
        },
      };
    const result = await this.create(ctx, {
      threadId:
        input.threadId ?? `child-${sha256(ctx.operationId).value.slice(0, 32)}`,
      title: input.title,
      executorKind:
        binding.kind === "runtime"
          ? "runtime"
          : binding.kind === "container"
            ? "container"
            : binding.kind === "remote-host"
              ? "remote"
              : "host",
      ...(parent.projectId ? { projectId: parent.projectId } : {}),
      parentThreadId: input.parentThreadId,
      inheritBinding: parent.bindingRef,
      selection: runtimeParent.value.modelSelection,
    });
    if (result.kind === "committed" && input.message) {
      const accepted = this.dependencies.runtime.submit(
        child(ctx, "first-message"),
        {
          threadId: result.value.threadId,
          messageId: `spawn-${ctx.operationId}`,
          text: input.message,
          origin: { source: "agent", senderThreadId: input.parentThreadId },
        },
      );
      if (accepted.kind === "rejected") return accepted;
    }
    return result;
  }

  async delete(
    ctx: CommandContext,
    input: { threadId: string; expectedRevision?: Revision },
  ): Promise<CommandReply<{ deleted: true }>> {
    const { persistence, state, runtime } = this.dependencies;
    return state.command(ctx, { kind: "delete_thread", input }, () =>
      persistence.transaction(() => {
        const all = state.threadMetadata.list();
        const root = state.threadMetadata.get(input.threadId);
        if (!root || root.hiddenAt)
          throw new DomainError(
            "not_found",
            "thread.missing",
            "Thread not found.",
          );
        if (
          input.expectedRevision !== undefined &&
          input.expectedRevision !== root.revision
        )
          throw new DomainError(
            "conflict",
            "thread.revision_conflict",
            "Thread changed before deletion.",
          );
        const subtree = new Set([root.threadId]);
        let expanded = true;
        while (expanded) {
          expanded = false;
          for (const row of all) {
            if (
              row.parentThreadId &&
              subtree.has(row.parentThreadId) &&
              !subtree.has(row.threadId)
            ) {
              subtree.add(row.threadId);
              expanded = true;
            }
          }
        }
        const threads = [...subtree].map((threadId) => {
          const metadata = state.threadMetadata.get(threadId);
          const view = runtime.get(threadId);
          if (!metadata || view.kind !== "found")
            throw new DomainError(
              "conflict",
              "thread.subtree_inconsistent",
              "Thread subtree changed during deletion.",
            );
          this.assertDeletable(threadId, view.value);
          return metadata;
        });

        // Runtime and application metadata share this Persistence transaction.
        // Any archive/hide failure rolls back the entire subtree.
        for (const metadata of threads) {
          const archived = runtime.archive(
            child(ctx, `archive:${metadata.threadId}`),
            metadata.threadId,
          );
          value(archived);
          value(
            state.threadMetadata.put(
              child(ctx, `hide:${metadata.threadId}`),
              { ...metadata, hiddenAt: new Date().toISOString() },
              metadata.revision,
            ),
          );
        }
        return { deleted: true as const };
      }),
    );
  }

  private assertDeletable(threadId: string, view: ThreadView): void {
    const { runtime } = this.dependencies;
    if (
      view.displayState === "running" ||
      view.displayState === "waiting" ||
      view.activeStepId ||
      view.blockers.length > 0 ||
      runtime.inboxPendingIds(threadId).length > 0
    )
      throw new DomainError(
        "busy",
        "thread.subtree_busy",
        "Active work blocks Thread deletion.",
      );
    let before: string | undefined;
    for (;;) {
      const page = runtime.executionViews(threadId, {
        limit: 200,
        ...(before ? { before } : {}),
      });
      for (const execution of page) {
        if (
          execution.state === "pending" ||
          execution.state === "running" ||
          execution.state === "unknown" ||
          execution.outcome?.effectCertainty === "unknown"
        )
          throw new DomainError(
            "busy",
            "thread.subtree_effect_unknown",
            "Unresolved execution effects block Thread deletion.",
          );
      }
      if (page.length < 200) return;
      const next = page[page.length - 1]?.executionId;
      if (!next || next === before)
        throw new DomainError(
          "internal",
          "thread.execution_cursor_invalid",
          "Could not inspect Thread executions safely.",
        );
      before = next;
    }
  }

  private async ensureManagedHost(
    ctx: CommandContext,
    environmentId: string,
    dataDirectory: string,
  ): Promise<void> {
    const { environments, state } = this.dependencies;
    if (
      environments.configs.get(environmentId) &&
      state.get<string>("executor-target-version")
    )
      return;
    const existing = this.environmentBootstraps.get(environmentId);
    if (existing) return existing;
    const bootstrap = (async () => {
      if (environments.configs.get(environmentId)) return;
      const release = await prepareManagedExecutor({
        stateDirectory: dataDirectory,
        environmentId,
        sourceArtifact: this.dependencies.agentPath,
        ...(this.dependencies.releaseCatalog
          ? { releaseCatalog: this.dependencies.releaseCatalog }
          : {}),
      });
      if (!environments.configs.get(environmentId)) {
        environments.createHost(child(ctx, "environment"), {
          id: environmentId,
          label: "Host",
          endpoint: `http://127.0.0.1:${this.dependencies.hostPort}`,
          agentCommand: process.execPath,
          agentArgs: [release.agentPath],
          cwd: process.cwd(),
          workspaceRoot: process.platform === "win32" ? resolve("/") : "/",
          workspaceId: environmentId,
          updateCommand: release.updateCommand,
          versionCommand: release.versionCommand,
          ledgerPath: join(
            dataDirectory,
            "agents",
            environmentId,
            "ledger.sqlite",
          ),
          logPath: join(dataDirectory, "agents", environmentId, "agent.log"),
          host: "127.0.0.1",
          port: this.dependencies.hostPort,
          filesystemMode: "host",
        });
      }
      value(
        state.set(
          child(ctx, "executor-target"),
          "executor-target-version",
          release.targetVersion,
        ),
      );
    })();
    this.environmentBootstraps.set(environmentId, bootstrap);
    try {
      await bootstrap;
    } finally {
      if (this.environmentBootstraps.get(environmentId) === bootstrap)
        this.environmentBootstraps.delete(environmentId);
    }
  }
  async assignProject(
    ctx: CommandContext,
    input: { threadId: string; name: string; workspacePath?: string },
  ): Promise<CommandReply<{ project: ProjectRecord; threads: ThreadView[] }>> {
    const { state, runtime, persistence } = this.dependencies;
    return state.command(ctx, { kind: "assign_project", input }, () =>
      persistence.transaction(() => {
        const metadata = state.threadMetadata.get(input.threadId);
        if (!metadata)
          throw new DomainError(
            "not_found",
            "thread.missing",
            "Thread not found.",
          );
        if (metadata.projectId)
          throw new DomainError(
            "conflict",
            "thread.assigned",
            "Thread already belongs to a Project.",
          );
        if (
          input.workspacePath &&
          resolve(input.workspacePath) !== resolve(metadata.workspacePath)
        )
          throw new DomainError(
            "conflict",
            "workspace.changed",
            "The Project must retain this Thread workspace.",
          );
        const all = state.threadMetadata.list(),
          ids = new Set([input.threadId]);
        let changed = true;
        while (changed) {
          changed = false;
          for (const row of all)
            if (
              row.parentThreadId &&
              ids.has(row.parentThreadId) &&
              !ids.has(row.threadId)
            ) {
              ids.add(row.threadId);
              changed = true;
            }
        }
        const threads = [...ids].map((id) => {
          const result = runtime.get(id);
          if (result.kind !== "found")
            throw new DomainError(
              "not_found",
              "thread.missing",
              "Child Thread not found.",
            );
          if (
            result.value.displayState === "running" ||
            result.value.displayState === "waiting"
          )
            throw new DomainError(
              "busy",
              "project.thread_busy",
              "Pause active work before assigning a Project.",
            );
          return result.value;
        });
        const project = value(
          state.projects.create(child(ctx, "project"), {
            id: newId("project"),
            name: input.name,
            workspacePath: metadata.workspacePath,
          }),
        );
        for (const row of all.filter((row) => ids.has(row.threadId)))
          value(
            state.threadMetadata.put(
              child(ctx, `move-${row.threadId}`),
              { ...row, projectId: project.id },
              row.revision,
            ),
          );
        return { project, threads };
      }),
    );
  }
}
