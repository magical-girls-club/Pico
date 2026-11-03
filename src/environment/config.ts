import type { OwnerRepository } from "../contracts/persistence.js";
import type {
  EnvironmentId,
  Revision,
  StateAuthorityRef,
} from "../contracts/common.js";
import { counter, newId } from "../codec/id.js";
import type { EnvironmentKind, EnvironmentRef } from "./contracts.js";

interface ConfigBase {
  id: EnvironmentId;
  label: string;
  revision: Revision;
  enabled: boolean;
  credentialRevision?: string;
}
export type EnvironmentConfig =
  | (ConfigBase & {
      kind: "host";
      endpoint: string;
      host: string;
      port: number;
      filesystemMode: "host" | "scoped";
      ledgerPath: string;
      logPath: string;
      tokenRef?: string;
      expectedAgentInstallationId?: string;
      agentCommand: string;
      agentArgs: string[];
      cwd: string;
      workspaceRoot: string;
      workspaceId: string;
      updateCommand: string[];
      versionCommand: string[];
    })
  | (ConfigBase & {
      kind: "container";
      endpoint: string;
      tokenRef?: string;
      containerId: string;
      workspaceRoot: string;
      workspaceId: string;
      updateCommand: string[];
      versionCommand: string[];
    })
  | (ConfigBase & {
      kind: "remote-host";
      endpoint: string;
      tokenRef?: string;
      workspaceRoot: string;
      workspaceId: string;
      pathFlavor: "posix" | "windows";
      filesystemMode: "host" | "scoped";
    });
export type EnvironmentConfigInput = EnvironmentConfig extends infer C
  ? C extends EnvironmentConfig
    ? Omit<C, "revision" | "id"> & { id?: EnvironmentId; revision?: Revision }
    : never
  : never;
export interface EnvironmentConfigView {
  value: EnvironmentConfig;
  revision: Revision;
}

/** Configuration belongs to this module and persists through the root owner repository. */
export class EnvironmentConfigRepository {
  constructor(private readonly owner: OwnerRepository) {}
  create(input: EnvironmentConfigInput): EnvironmentConfigView {
    const id = input.id || (newId("env") as EnvironmentId);
    if (!input.label.trim() || !input.endpoint)
      throw new Error("environment.config_invalid");
    const value = {
      ...structuredClone(input),
      id,
      revision: counter("1") as Revision,
    } as EnvironmentConfig;
    const row = this.owner.put<EnvironmentConfig>(id, value, null);
    return { value: row.value, revision: row.revision as Revision };
  }
  get(id: EnvironmentId): EnvironmentConfigView | undefined {
    const row = this.owner.get<EnvironmentConfig>(id);
    return row
      ? { value: row.value, revision: row.revision as Revision }
      : undefined;
  }
  list(): EnvironmentConfigView[] {
    return this.owner
      .list<EnvironmentConfig>()
      .map((row) => ({ value: row.value, revision: row.revision as Revision }));
  }
  update(
    id: EnvironmentId,
    expectedRevision: Revision,
    patch: Partial<
      Omit<
        EnvironmentConfig,
        "id" | "kind" | "revision" | "tokenRef" | "credentialRevision"
      >
    > & { tokenRef?: string | null; credentialRevision?: string | null },
  ): EnvironmentConfigView {
    const current = this.owner.get<EnvironmentConfig>(id);
    if (!current) throw new Error("environment.config_not_found");
    if (current.revision !== expectedRevision)
      throw new Error("environment.configuration_revision_conflict");
    const value = {
      ...current.value,
      ...structuredClone(patch),
      revision: counter((BigInt(expectedRevision) + 1n).toString()),
    } as EnvironmentConfig;
    if (value.tokenRef === null) delete value.tokenRef;
    if (value.credentialRevision === null) delete value.credentialRevision;
    const row = this.owner.put(id, value, expectedRevision);
    return { value: row.value, revision: row.revision as Revision };
  }
  delete(id: EnvironmentId, expectedRevision: Revision) {
    if (!this.owner.delete(id, expectedRevision))
      throw new Error("environment.config_not_found");
  }
}

export type ResolvedEnvironmentConfig = EnvironmentConfig & {
  authority?: StateAuthorityRef;
};
export function environmentRef(config: EnvironmentConfigView): EnvironmentRef {
  return {
    environmentId: config.value.id,
    configurationRevision: config.revision,
  };
}
export function isManagedKind(
  kind: EnvironmentKind,
): kind is "host" | "container" {
  return kind === "host" || kind === "container";
}
