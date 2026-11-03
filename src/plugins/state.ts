import type {
  CommandContext,
  CommandReply,
  Revision,
} from "../contracts/common.js";
import type { Persistence, OwnerRepository } from "../contracts/persistence.js";
import { digestJson } from "../codec/digest.js";
import { commandIntentDigest } from "../codec/intent.js";
import { assertTrustedSchema } from "../codec/schema.js";
import { DomainError, asContractError } from "../codec/errors.js";
import type { PluginManifest, PluginStatePort } from "./contracts.js";

type StateRow = {
  pluginId: string;
  key: string;
  schemaId: string;
  value: unknown;
  revision: Revision;
};
const next = (x: Revision) => (BigInt(x) + 1n).toString() as Revision;
const owner = (pluginId: string, key: string) => ({
  moduleId: `plugin.${pluginId}`,
  entityType: "state",
  entityId: key,
});

/** Row-scoped plugin state. Each plugin gets an isolated namespace and schema allowlist. */
export class PluginStateStore implements PluginStatePort {
  private readonly repo: OwnerRepository;
  private readonly schemas = new Map<
    string,
    Map<string, PluginManifest["stateSchemas"][number]>
  >();
  constructor(private readonly persistence: Persistence) {
    this.repo = persistence.owner("plugins");
  }
  register(manifest: PluginManifest): void {
    const map = new Map<string, PluginManifest["stateSchemas"][number]>();
    for (const schema of manifest.stateSchemas) {
      if (map.has(schema.schemaId))
        throw new DomainError(
          "conflict",
          "plugin.schema_duplicate",
          "Plugin state schema IDs must be unique.",
        );
      map.set(schema.schemaId, schema);
    }
    for (const row of this.repo.list<StateRow>(`state/${manifest.pluginId}/`)) {
      const schema = map.get(row.value.schemaId);
      if (!schema)
        throw new DomainError(
          "unsupported",
          "plugin.state_schema_removed",
          "Plugin cannot be loaded while it owns state under an unregistered schema.",
        );
      const result = validateState(schema.schema, row.value.value);
      if (!result)
        throw new DomainError(
          "unsupported",
          "plugin.state_migration_required",
          "Plugin state does not satisfy the registered schema; an explicit migration is required.",
        );
    }
    this.schemas.set(manifest.pluginId, map);
  }
  unregister(pluginId: string): void {
    this.schemas.delete(pluginId);
  }
  get<T>(pluginId: string, key: string) {
    const row = this.repo.get<StateRow>(this.key(pluginId, key))?.value;
    return row
      ? {
          value: structuredClone(row.value) as T,
          revision: row.revision,
          schemaId: row.schemaId,
        }
      : undefined;
  }
  list<T>(pluginId: string, prefix = "") {
    return this.repo.list<StateRow>(`state/${pluginId}/${prefix}`).map((x) => ({
      key: x.value.key,
      value: structuredClone(x.value.value) as T,
      revision: x.value.revision,
      schemaId: x.value.schemaId,
    }));
  }
  put<T>(
    ctx: CommandContext,
    input: {
      pluginId: string;
      key: string;
      schemaId: string;
      value: T;
      expectedRevision?: Revision | null;
    },
  ): CommandReply<{ revision: Revision }> {
    return this.command(ctx, { kind: "put", input }, () => {
      this.validateKey(input.pluginId, input.key);
      const schema = this.schemas.get(input.pluginId)?.get(input.schemaId);
      if (!schema)
        throw new DomainError(
          "unsupported",
          "plugin.state_schema",
          "State schema is not registered.",
        );
      assertTrustedSchema(schema.schema, input.value);
      const key = this.key(input.pluginId, input.key);
      const old = this.repo.get<StateRow>(key);
      if (
        (input.expectedRevision === null && old) ||
        (input.expectedRevision !== null &&
          input.expectedRevision !== undefined &&
          old?.value.revision !== input.expectedRevision)
      )
        throw new DomainError(
          "conflict",
          "plugin.state_revision",
          "Plugin state changed.",
        );
      const revision = old ? next(old.value.revision) : ("1" as Revision);
      this.repo.put(
        key,
        {
          pluginId: input.pluginId,
          key: input.key,
          schemaId: input.schemaId,
          value: structuredClone(input.value),
          revision,
        },
        old?.revision ?? null,
      );
      const threadId = input.key.startsWith("thread/")
        ? input.key.slice("thread/".length)
        : undefined;
      this.persistence.audit.record({
        owner: owner(input.pluginId, input.key),
        eventType: "plugin.state.updated",
        operationId: ctx.operationId,
        actor: ctx.actor,
        inputDigest: digestJson(input.value),
        summary: { schemaId: input.schemaId, revision },
        notification: threadId
          ? { type: "thread.invalidated", threadId }
          : { type: "plugin.updated", pluginId: input.pluginId },
        usageClass: "control",
      });
      return { revision };
    });
  }
  delete(
    ctx: CommandContext,
    input: { pluginId: string; key: string; expectedRevision: Revision },
  ): CommandReply<{ deleted: boolean }> {
    return this.command(ctx, { kind: "delete", input }, () => {
      this.validateKey(input.pluginId, input.key);
      const key = this.key(input.pluginId, input.key);
      const old = this.repo.get<StateRow>(key);
      if (!old) return { deleted: false };
      if (old.value.revision !== input.expectedRevision)
        throw new DomainError(
          "conflict",
          "plugin.state_revision",
          "Plugin state changed.",
        );
      this.repo.delete(key, old.revision);
      const threadId = input.key.startsWith("thread/")
        ? input.key.slice("thread/".length)
        : undefined;
      this.persistence.audit.record({
        owner: owner(input.pluginId, input.key),
        eventType: "plugin.state.deleted",
        operationId: ctx.operationId,
        actor: ctx.actor,
        notification: threadId
          ? { type: "thread.invalidated", threadId }
          : { type: "plugin.updated", pluginId: input.pluginId },
        usageClass: "control",
      });
      return { deleted: true };
    });
  }
  private key(pluginId: string, key: string) {
    return `state/${pluginId}/${key}`;
  }
  private validateKey(pluginId: string, key: string) {
    if (!this.schemas.has(pluginId))
      throw new DomainError(
        "unavailable",
        "plugin.state_unavailable",
        "Plugin state is unavailable.",
      );
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,159}$/.test(key) || key.includes(".."))
      throw new DomainError(
        "validation",
        "plugin.state_key",
        "Invalid plugin state key.",
      );
  }
  private command<T>(
    ctx: CommandContext,
    intent: unknown,
    run: () => T,
  ): CommandReply<T> {
    const key = `receipt/${ctx.operationId}`;
    try {
      const digest = commandIntentDigest(
        ctx,
        intent,
        this.persistence.authority,
      ).value;
      return this.persistence.transaction(() => {
        const old = this.repo.get<{ digest: string; reply: CommandReply<T> }>(
          key,
        )?.value;
        if (old) {
          if (old.digest !== digest)
            throw new DomainError(
              "conflict",
              "operation.intent_conflict",
              "Operation ID was used for a different request.",
            );
          return { ...old.reply, duplicate: true } as CommandReply<T>;
        }
        try {
          const value = this.persistence.transaction(run);
          const reply: CommandReply<T> = {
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
          this.repo.put(key, { digest, reply }, null);
          return reply;
        } catch (e) {
          const reply: CommandReply<T> = {
            kind: "rejected",
            error: asContractError(e),
          };
          this.repo.put(key, { digest, reply }, null);
          return reply;
        }
      });
    } catch (e) {
      return { kind: "rejected", error: asContractError(e) };
    }
  }
}

function validateState(
  schema: import("../contracts/common.js").JsonObject,
  value: unknown,
) {
  try {
    assertTrustedSchema(schema, value);
    return true;
  } catch {
    return false;
  }
}
