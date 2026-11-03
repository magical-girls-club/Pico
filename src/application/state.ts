import { resolve } from "node:path";
import type {
  CommandContext,
  CommandReply,
  Revision,
} from "../contracts/common.js";
import type { Persistence, OwnerRepository } from "../contracts/persistence.js";
import type {
  ApplicationState,
  ExecutorBindingRecord,
  ExecutorConnectionRecord,
  ProjectRecord,
  ThreadMetadata,
} from "../server/contracts.js";
import { DomainError, asContractError } from "../codec/errors.js";
import { commandIntentDigest } from "../codec/intent.js";
import { counter } from "../codec/id.js";

function validateContext(persistence: Persistence, ctx: CommandContext): void {
  if (
    ctx.receiverAuthority.installationId !==
      persistence.authority.installationId ||
    ctx.receiverAuthority.recoveryEpoch !== persistence.authority.recoveryEpoch
  )
    throw new DomainError(
      "conflict",
      "authority.changed",
      "The Runtime authority has changed.",
    );
  if (
    !ctx.operationId ||
    ctx.operationId.length > 256 ||
    !ctx.actor.principalId
  )
    throw new DomainError(
      "validation",
      "command.context",
      "Invalid command context.",
    );
}
export class ApplicationStateOwner implements ApplicationState {
  private readonly repo: OwnerRepository;
  constructor(readonly persistence: Persistence) {
    this.repo = persistence.owner("application");
  }
  command<T>(
    ctx: CommandContext,
    intent: unknown,
    action: () => T,
  ): CommandReply<T> {
    try {
      validateContext(this.persistence, ctx);
      return this.persistence.transaction(() => {
        const key = `receipt/${ctx.operationId}`;
        const digest = commandIntentDigest(
          ctx,
          intent,
          this.persistence.authority,
        ).value;
        const previous = this.repo.get<{
          digest: string;
          reply: CommandReply<T>;
        }>(key)?.value;
        if (previous) {
          if (previous.digest !== digest)
            throw new DomainError(
              "conflict",
              "operation.intent",
              "Operation ID has a different intent.",
            );
          return { ...previous.reply, duplicate: true } as CommandReply<T>;
        }
        const value = this.persistence.transaction(action);
        const operation = {
          owner: {
            moduleId: "application",
            entityType: "command",
            entityId: ctx.operationId,
          },
          operationId: ctx.operationId,
        };
        const reply: CommandReply<T> = {
          kind: "committed",
          value,
          operation,
          duplicate: false,
        };
        this.repo.put(key, { digest, reply }, null);
        this.persistence.audit.record({
          owner: operation.owner,
          eventType: "application.command.committed",
          operationId: ctx.operationId,
          actor: ctx.actor,
          inputDigest: { algorithm: "sha256", value: digest },
          notification: { type: "application.changed" },
          usageClass: "control",
        });
        return reply;
      });
    } catch (error) {
      return { kind: "rejected", error: asContractError(error) };
    }
  }
  get<T = unknown>(key: string): T | undefined {
    return this.repo.get<T>(`settings/${key}`)?.value;
  }
  set<T>(
    ctx: CommandContext,
    key: string,
    value: T,
    expectedRevision?: Revision,
  ): CommandReply<{ revision: Revision }> {
    return this.command(
      ctx,
      {
        kind: "setting",
        key,
        value,
        ...(expectedRevision ? { expectedRevision } : {}),
      },
      () => ({
        revision: this.repo.put(`settings/${key}`, value, expectedRevision)
          .revision,
      }),
    );
  }
  private row<T>(prefix: string, id: string): T | undefined {
    return this.repo.get<T>(`${prefix}/${id}`)?.value;
  }
  private rows<T>(prefix: string): T[] {
    return this.repo.list<T>(`${prefix}/`).map((r) => r.value);
  }
  private put<T extends { id?: string; threadId?: string; revision: Revision }>(
    prefix: string,
    value: T,
    expectedRevision?: Revision,
  ): T {
    const id = value.id ?? value.threadId;
    if (!id || id.length > 256 || id.includes("/"))
      throw new DomainError("validation", "entity.id", "Invalid entity ID.");
    const existing = this.repo.get<T>(`${prefix}/${id}`);
    if (
      expectedRevision !== undefined &&
      existing?.value.revision !== expectedRevision
    )
      throw new DomainError(
        "conflict",
        "entity.revision",
        "The entity has changed.",
      );
    const next = {
      ...value,
      revision: counter<"revision">(
        BigInt(existing?.value.revision ?? "0") + 1n,
      ),
    };
    this.repo.put(`${prefix}/${id}`, next, existing?.revision ?? null);
    return next;
  }
  readonly projects = {
    list: (): ProjectRecord[] => this.rows("project"),
    get: (id: string): ProjectRecord | undefined => this.row("project", id),
    create: (
      ctx: CommandContext,
      input: { id: string; name: string; workspacePath?: string },
    ): CommandReply<ProjectRecord> =>
      this.command(ctx, { kind: "create_project", input }, () => {
        if (this.projects.get(input.id))
          throw new DomainError(
            "conflict",
            "project.exists",
            "Project already exists.",
          );
        if (!input.name.trim() || input.name.length > 256)
          throw new DomainError(
            "validation",
            "project.name",
            "Invalid project name.",
          );
        const value: ProjectRecord = {
          id: input.id,
          name: input.name.trim(),
          createdAt: new Date().toISOString(),
          revision: counter<"revision">(0),
          ...(input.workspacePath
            ? { workspacePath: resolve(input.workspacePath) }
            : {}),
        };
        return this.put("project", value);
      }),
    setWorkspace: (
      ctx: CommandContext,
      input: {
        projectId: string;
        workspacePath: string;
        expectedRevision?: Revision;
      },
    ): CommandReply<ProjectRecord> =>
      this.command(ctx, { kind: "project_workspace", input }, () => {
        const value = this.projects.get(input.projectId);
        if (!value)
          throw new DomainError(
            "not_found",
            "project.missing",
            "Project not found.",
          );
        if (!input.workspacePath.trim())
          throw new DomainError(
            "validation",
            "workspace.path",
            "A workspace path is required.",
          );
        return this.put(
          "project",
          { ...value, workspacePath: resolve(input.workspacePath) },
          input.expectedRevision,
        );
      }),
  };
  readonly threadMetadata = {
    get: (id: string): ThreadMetadata | undefined =>
      this.row("thread_metadata", id),
    list: (): ThreadMetadata[] => this.rows("thread_metadata"),
    put: (
      ctx: CommandContext,
      value: ThreadMetadata,
      expectedRevision?: Revision,
    ): CommandReply<ThreadMetadata> =>
      this.command(
        ctx,
        {
          kind: "thread_metadata",
          value,
          ...(expectedRevision ? { expectedRevision } : {}),
        },
        () => {
          if (value.projectId && !this.projects.get(value.projectId))
            throw new DomainError(
              "not_found",
              "project.missing",
              "Project not found.",
            );
          if (!this.bindings.get(value.bindingRef))
            throw new DomainError(
              "not_found",
              "binding.missing",
              "Executor binding not found.",
            );
          return this.put("thread_metadata", value, expectedRevision);
        },
      ),
    hide: (
      ctx: CommandContext,
      id: string,
      expectedRevision?: Revision,
    ): CommandReply<ThreadMetadata> =>
      this.command(ctx, { kind: "hide_thread", id }, () => {
        const value = this.threadMetadata.get(id);
        if (!value)
          throw new DomainError(
            "not_found",
            "thread.missing",
            "Thread not found.",
          );
        return this.put(
          "thread_metadata",
          { ...value, hiddenAt: new Date().toISOString() },
          expectedRevision,
        );
      }),
  };
  readonly bindings = {
    list: (): ExecutorBindingRecord[] => this.rows("binding"),
    get: (id: string): ExecutorBindingRecord | undefined =>
      this.row("binding", id),
    put: (
      ctx: CommandContext,
      value: ExecutorBindingRecord,
      expectedRevision?: Revision,
    ): CommandReply<ExecutorBindingRecord> =>
      this.command(ctx, { kind: "binding", value }, () => {
        if (
          value.connectionId &&
          !this.executorConnections.get(value.connectionId)
        )
          throw new DomainError(
            "not_found",
            "connection.missing",
            "Executor connection not found.",
          );
        return this.put("binding", value, expectedRevision);
      }),
    remove: (
      ctx: CommandContext,
      id: string,
      expectedRevision?: Revision,
    ): CommandReply<{ removed: boolean }> =>
      this.command(ctx, { kind: "remove_binding", id }, () => {
        if (
          this.threadMetadata
            .list()
            .some((x) => !x.hiddenAt && x.bindingRef === id)
        )
          throw new DomainError(
            "busy",
            "binding.referenced",
            "A Thread still references this binding.",
          );
        const existing = this.repo.get<ExecutorBindingRecord>(`binding/${id}`);
        if (expectedRevision && existing?.value.revision !== expectedRevision)
          throw new DomainError(
            "conflict",
            "binding.revision",
            "The binding has changed.",
          );
        return {
          removed: this.repo.delete(`binding/${id}`, existing?.revision),
        };
      }),
  };
  readonly executorConnections = {
    list: (): ExecutorConnectionRecord[] => this.rows("connection"),
    get: (id: string): ExecutorConnectionRecord | undefined =>
      this.row("connection", id),
    put: (
      ctx: CommandContext,
      value: ExecutorConnectionRecord,
      expectedRevision?: Revision,
    ): CommandReply<ExecutorConnectionRecord> =>
      this.command(ctx, { kind: "connection", value }, () => {
        let url: URL;
        try {
          url = new URL(value.endpointUrl);
        } catch {
          throw new DomainError(
            "validation",
            "connection.url",
            "Invalid Executor URL.",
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
            "connection.url",
            "Executor URL must be HTTP(S) without embedded credentials.",
          );
        if (!value.name.trim())
          throw new DomainError(
            "validation",
            "connection.fields",
            "Connection name is required.",
          );
        return this.put(
          "connection",
          { ...value, endpointUrl: url.toString() },
          expectedRevision,
        );
      }),
    remove: (
      ctx: CommandContext,
      id: string,
      expectedRevision?: Revision,
    ): CommandReply<{ removed: boolean }> =>
      this.command(ctx, { kind: "remove_connection", id }, () => {
        if (this.bindings.list().some((x) => x.connectionId === id))
          throw new DomainError(
            "busy",
            "connection.referenced",
            "An Executor binding still references this connection.",
          );
        const existing = this.repo.get<ExecutorConnectionRecord>(
          `connection/${id}`,
        );
        if (expectedRevision && existing?.value.revision !== expectedRevision)
          throw new DomainError(
            "conflict",
            "connection.revision",
            "The connection has changed.",
          );
        return {
          removed: this.repo.delete(`connection/${id}`, existing?.revision),
        };
      }),
  };
}
