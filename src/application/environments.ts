import type { Persistence } from "../contracts/persistence.js";
import type { CommandContext } from "../contracts/common.js";
import type { FixedToolCall } from "../contracts/tool.js";
import type { ApplicationState } from "../server/contracts.js";
import type { EnvironmentManager } from "../environment/manager.js";
import type {
  EnvironmentRef,
  LeaseKey,
  LeaseView,
} from "../environment/contracts.js";
import type { WorkspaceTargetRef } from "../executor/contracts.js";
import { ExecutorClient } from "../executor/client.js";
import { DomainError } from "../codec/errors.js";
import { newId } from "../codec/id.js";
import type { SecretStore } from "./secrets.js";
interface HeldLease {
  key: LeaseKey;
  view: LeaseView;
  threadId: string;
  updatedAt: number;
}
export class EnvironmentBridge {
  private readonly leases;
  private readonly demands = new Map<string, number>();
  private readonly idleStops = new Map<string, Promise<void>>();
  constructor(
    private readonly persistence: Persistence,
    readonly manager: EnvironmentManager,
    private readonly state: ApplicationState,
    private readonly secrets: SecretStore,
  ) {
    this.leases = persistence.owner("application.leases");
  }
  resolve(threadId: string): EnvironmentRef | undefined {
    const metadata = this.state.threadMetadata.get(threadId);
    const binding = metadata && this.state.bindings.get(metadata.bindingRef);
    const config =
      binding && this.manager.configs.get(binding.environmentId ?? binding.id);
    return config
      ? {
          environmentId: config.value.id,
          configurationRevision: config.revision,
        }
      : undefined;
  }
  private requireRef(threadId: string): EnvironmentRef {
    const ref = this.resolve(threadId);
    if (!ref)
      throw new DomainError(
        "not_found",
        "environment.missing",
        "Thread Executor environment not found.",
      );
    return ref;
  }
  async withDemand<T>(threadId: string, action: () => Promise<T>): Promise<T> {
    const ref = this.requireRef(threadId);
    while (true) {
      const waiting = this.idleStops.get(ref.environmentId);
      if (!waiting) break;
      await waiting;
    }
    this.demands.set(
      ref.environmentId,
      (this.demands.get(ref.environmentId) ?? 0) + 1,
    );
    try {
      return await action();
    } finally {
      const remaining = (this.demands.get(ref.environmentId) ?? 1) - 1;
      if (remaining) this.demands.set(ref.environmentId, remaining);
      else this.demands.delete(ref.environmentId);
    }
  }
  async withClient<T>(
    threadId: string,
    purpose: "execute" | "recover" | "ack" | "file" | "presence",
    action: (client: ExecutorClient) => Promise<T>,
  ): Promise<T> {
    return this.withDemand(threadId, async () => {
      const ref = this.requireRef(threadId);
      const lifecycle = await this.manager.lifecycle(ref);
      const access = await lifecycle.ensureAvailable(ref);
      try {
        return await action(access.client);
      } finally {
        await access.release();
      }
    });
  }
  async probe(threadId: string) {
    const ref = this.requireRef(threadId);
    return (await this.manager.lifecycle(ref)).observe(ref);
  }
  async client(
    threadId: string,
    purpose: "execute" | "recover" | "ack" | "file" | "presence",
  ): Promise<ExecutorClient> {
    const ref = this.requireRef(threadId),
      lifecycle = await this.manager.lifecycle(ref);
    // Every caller here represents explicit execution, finite recovery, file access or active presence.
    // Pure status queries use probe(), which does not wake environments.
    const access = await lifecycle.ensureAvailable(ref);
    await access.release();
    return access.client;
  }
  async workspace(
    threadId: string,
    client?: ExecutorClient,
  ): Promise<WorkspaceTargetRef> {
    const ref = this.requireRef(threadId),
      metadata = this.state.threadMetadata.get(threadId)!,
      config = this.manager.configs.get(ref.environmentId)!.value;
    const transport = client ?? (await this.client(threadId, "execute"));
    const info = await transport.info();
    if (info.protocol?.name !== "pico.executor" || info.protocol?.major !== 1)
      throw new DomainError(
        "unsupported",
        "executor.protocol",
        "Executor protocol is incompatible.",
      );
    if (config.kind === "remote-host") {
      const frozen = metadata.validatedWorkspace;
      if (!frozen)
        throw new DomainError(
          "unsupported",
          "executor.workspace_reference_missing",
          "Remote Thread has no frozen workspace reference.",
        );
      const announced = info.defaultWorkspace;
      if (
        !announced ||
        info.authority?.executorInstallationId !==
          frozen.authority.executorInstallationId ||
        info.authority?.recoveryEpoch !== frozen.authority.recoveryEpoch ||
        announced.workspaceId !== frozen.workspaceId ||
        announced.configurationRevision !== frozen.configurationRevision ||
        announced.pathFlavor !== frozen.location.pathFlavor ||
        announced.filesystemMode !== frozen.filesystemMode ||
        announced.rootPath !== config.workspaceRoot ||
        config.workspaceId !== frozen.workspaceId ||
        config.pathFlavor !== frozen.location.pathFlavor ||
        config.filesystemMode !== frozen.filesystemMode
      )
        throw new DomainError(
          "conflict",
          "executor.workspace_authority_changed",
          "Remote Executor workspace identity changed after Thread creation.",
        );
      let validated: WorkspaceTargetRef;
      try {
        validated = await transport.validateWorkspace(frozen);
      } catch {
        throw new DomainError(
          "unavailable",
          "executor.workspace_validation_failed",
          "Remote Executor could not validate the Thread's frozen workspace.",
        );
      }
      if (
        validated.authority.executorInstallationId !==
          frozen.authority.executorInstallationId ||
        validated.authority.recoveryEpoch !== frozen.authority.recoveryEpoch ||
        validated.workspaceId !== frozen.workspaceId ||
        validated.configurationRevision !== frozen.configurationRevision ||
        validated.location.pathFlavor !== frozen.location.pathFlavor ||
        validated.location.rootPath !== frozen.location.rootPath ||
        validated.filesystemMode !== frozen.filesystemMode ||
        validated.relativeWorkingDirectory !== frozen.relativeWorkingDirectory
      )
        throw new DomainError(
          "conflict",
          "executor.workspace_reference_changed",
          "Remote Executor changed the Thread's frozen workspace reference.",
        );
      return frozen;
    }
    const pathFlavor = process.platform === "win32" ? "windows" : "posix";
    const filesystemMode =
      config.kind === "container" ? "scoped" : config.filesystemMode;
    const rootPath =
      config.kind === "container" ? "/workspace" : metadata.workspacePath;
    return transport.validateWorkspace({
      authority: info.authority,
      workspaceId: config.workspaceId,
      configurationRevision: ref.configurationRevision,
      location: { pathFlavor, rootPath },
      filesystemMode,
      relativeWorkingDirectory: ".",
    });
  }
  async renew(input: {
    threadId: string;
    ownerId: string;
    leaseId: string;
    source: "viewer" | "plugin";
  }): Promise<void> {
    const ref = this.requireRef(input.threadId),
      id = `${ref.environmentId}:${input.source}:${input.ownerId}:${input.leaseId}`;
    if (id.length > 512)
      throw new DomainError(
        "validation",
        "lease.id",
        "Invalid lease identity.",
      );
    const existing = this.leases.get<HeldLease>(id);
    if (existing && Date.now() - existing.value.updatedAt < 5_000) return;
    if (!existing && this.leases.list().length >= 1024)
      throw new DomainError(
        "quota",
        "lease.capacity",
        "Presence capacity is busy.",
      );
    const key: LeaseKey = {
      environmentId: ref.environmentId,
      leaseId: id,
      source: input.source,
      owner: {
        moduleId: input.source === "plugin" ? input.ownerId : "web",
        entityType: input.source,
        entityId: input.ownerId,
      },
    };
    await this.withClient(input.threadId, "presence", async (client) => {
      const acquired = (await client.lease({
        action: "acquire",
        key,
      })) as LeaseView;
      const renewed = (await client.lease({
        action: "renew",
        key,
        generation: acquired.revision.generation,
        renewalSeq: String(BigInt(acquired.revision.renewalSeq) + 1n),
      })) as LeaseView;
      this.leases.put(id, {
        key,
        view: renewed,
        threadId: input.threadId,
        updatedAt: Date.now(),
      });
    });
  }
  async release(input: {
    threadId: string;
    ownerId: string;
    leaseId: string;
    source: "viewer" | "plugin";
  }): Promise<void> {
    const ref = this.requireRef(input.threadId),
      id = `${ref.environmentId}:${input.source}:${input.ownerId}:${input.leaseId}`,
      row = this.leases.get<HeldLease>(id);
    if (!row) return;
    this.leases.delete(id, row.revision);
    await this.manager
      .withClient(ref, async (client) => {
        await client
          .lease({
            action: "release",
            key: row.value.key,
            generation: row.value.view.revision.generation,
            renewalSeq: String(BigInt(row.value.view.revision.renewalSeq) + 1n),
          })
          .catch(() => undefined);
      })
      .catch(() => undefined);
  }
  async presence(input: {
    connectionId: string;
    threadId: string;
    active: boolean;
  }): Promise<void> {
    const metadata = this.state.threadMetadata.get(input.threadId);
    if (
      metadata &&
      this.state.bindings.get(metadata.bindingRef)?.kind === "runtime"
    )
      return;
    const demand = {
      threadId: input.threadId,
      ownerId: input.connectionId,
      leaseId: input.connectionId,
      source: "viewer" as const,
    };
    if (input.active) await this.renew(demand);
    else await this.release(demand);
  }
  async restart(threadId: string, ctx: CommandContext) {
    const ref = this.requireRef(threadId);
    this.persistence.audit.record({
      owner: {
        moduleId: "environment",
        entityType: "environment",
        entityId: ref.environmentId,
      },
      eventType: "environment.restart.requested",
      operationId: ctx.operationId,
      actor: ctx.actor,
      usageClass: "control",
    });
    await (
      await this.manager.lifecycle(ref)
    ).restart(ref, { operationId: ctx.operationId, reason: "user" });
    return this.probe(threadId);
  }
  async update(threadId: string, ctx: CommandContext) {
    const ref = this.requireRef(threadId);
    const version = this.state.get<string>("executor-target-version");
    if (!version)
      throw new DomainError(
        "validation",
        "executor.version_required",
        "No Executor update target is configured.",
      );
    return (await this.manager.lifecycle(ref)).update(
      ctx.operationId,
      ref,
      ref.configurationRevision,
      version,
    );
  }
  async readThreadFile(
    threadId: string,
    input: { path: string; signal?: AbortSignal },
  ) {
    return this.withClient(threadId, "file", async (client) => {
      const workspace = await this.workspace(threadId, client);
      const file = await client.readWorkspaceFile(
        workspace,
        input.path,
        input.signal,
      );
      this.persistence.audit.record({
        owner: {
          moduleId: "application",
          entityType: "thread",
          entityId: threadId,
        },
        eventType: "workspace.file.read",
        summary: {
          workspaceId: workspace.workspaceId,
          byteLength: file.byteLength,
          digest: file.digest,
        },
        usageClass: "control",
      });
      return {
        bytes: file.bytes,
        mediaType: file.mimeType,
        fileName: file.filename,
      };
    });
  }
  async maintenance(): Promise<void> {
    const cutoff = Date.now() - 60_000;
    for (const row of this.leases.list<HeldLease>())
      if (row.value.updatedAt <= cutoff)
        this.leases.delete(row.key, row.revision);
    // Expiry, rather than a second idle timeout, decides whether a managed environment can drain.
    for (const config of this.manager.configs.list()) {
      if (
        config.value.kind === "remote-host" ||
        this.demands.has(config.value.id) ||
        this.idleStops.has(config.value.id)
      )
        continue;
      let finish!: () => void;
      const gate = new Promise<void>((resolve) => {
        finish = resolve;
      });
      this.idleStops.set(config.value.id, gate);
      try {
        const ref = {
          environmentId: config.value.id,
          configurationRevision: config.revision,
        };
        const status = await this.manager.withClient(ref, (client) =>
          client.lease({ environmentId: config.value.id }),
        );
        if (status.inFlight > 0 || status.leases?.length) continue;
        if (this.demands.has(config.value.id)) continue;
        await (
          await this.manager.lifecycle(ref)
        ).stop(ref, {
          operationId: newId("idle-stop"),
          reason: "idle",
        });
      } catch {
        /* Unreachable idle environments stay stopped; a later explicit demand reconciles them. */
      } finally {
        if (this.idleStops.get(config.value.id) === gate)
          this.idleStops.delete(config.value.id);
        finish();
      }
    }
    await this.manager.maintenance();
  }
}
