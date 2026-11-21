import type { CommandContext, EnvironmentId } from "../contracts/common.js";
import type { Persistence } from "../contracts/persistence.js";
import { digestJson } from "../codec/digest.js";
import { commandIntentDigest } from "../codec/intent.js";
import { sha256 } from "../codec/digest.js";
import { isAbsolute, join, resolve } from "node:path";
import type {
  EnvironmentConfig,
  EnvironmentConfigInput,
  EnvironmentConfigRepository,
  EnvironmentConfigView,
} from "./config.js";
import { EnvironmentConfigRepository as ConfigRepository } from "./config.js";
import {
  createEnvironmentRuntime,
  type EnvironmentFactoryDependencies,
  type EnvironmentRuntime,
} from "./factory.js";
import {
  NodeProcessRunner,
  PodmanAdapter,
  type ProcessRunner,
} from "./lifecycle.js";
import { EnvironmentOperationJournal } from "./operations.js";
import type { EnvironmentRef } from "./contracts.js";

interface ProvisionRecord {
  operationId: string;
  digest: string;
  config: EnvironmentConfigInput;
  state: "accepted" | "provisioning" | "ready" | "failed";
  containerId?: string;
  endpoint?: string;
  errorCode?: string;
}
interface RuntimeEntry {
  runtime: EnvironmentRuntime;
  revision: string;
  lastUsedAt: number;
  active: number;
}
export interface EnvironmentManagerDependencies {
  persistence: Persistence;
  resolveSecret(ref: string, revision?: string): Promise<string | undefined>;
  operationJournalPath(environmentId: string): string;
  dataDirectory?: string;
  podmanRoot?: string;
  runner?: ProcessRunner;
  releaseCatalogPath?: string;
  runtimeCacheMax?: number;
  runtimeIdleTtlMs?: number;
  executorFetch?: typeof fetch;
}
export interface CreateManagedContainer {
  id?: EnvironmentId;
  label: string;
  image: string;
  workspacePath: string;
  workspaceId: string;
  tokenRef?: string;
  credentialRevision?: string;
  updateCommand: string[];
  versionCommand: string[];
}
export interface CreateManagedHost {
  id?: EnvironmentId;
  label: string;
  endpoint: string;
  host?: string;
  port?: number;
  filesystemMode?: "host" | "scoped";
  ledgerPath?: string;
  logPath?: string;
  tokenRef?: string;
  credentialRevision?: string;
  expectedAgentInstallationId?: string;
  agentCommand: string;
  agentArgs: string[];
  cwd: string;
  workspaceRoot: string;
  workspaceId: string;
  updateCommand: string[];
  versionCommand: string[];
}
export interface CreateRemoteEnvironment {
  id?: EnvironmentId;
  label: string;
  endpoint: string;
  tokenRef?: string;
  credentialRevision?: string;
  workspaceRoot: string;
  workspaceId: string;
  pathFlavor: "posix" | "windows";
  filesystemMode: "host" | "scoped";
}

/** Owner of config CRUD, recoverable managed provisioning, and environment lifecycle factories. */
export class EnvironmentManager {
  readonly configs: EnvironmentConfigRepository;
  private readonly provisions;
  private readonly podman: PodmanAdapter;
  private readonly runtimes = new Map<string, RuntimeEntry>();
  private readonly loading = new Map<string, Promise<RuntimeEntry>>();
  private closed = false;
  private readonly factoryDependencies: EnvironmentFactoryDependencies;
  private readonly dataDirectory: string;
  constructor(private readonly options: EnvironmentManagerDependencies) {
    this.dataDirectory = resolve(options.dataDirectory ?? "data/runtime");
    this.configs = new ConfigRepository(
      options.persistence.owner("environment.config"),
    );
    this.provisions = options.persistence.owner("environment.provisions");
    this.podman = new PodmanAdapter(
      options.runner ?? new NodeProcessRunner(),
      undefined,
      undefined,
      options.podmanRoot,
    );
    this.factoryDependencies = {
      persistence: options.persistence,
      resolveSecret: options.resolveSecret,
      ...(options.executorFetch
        ? { executorFetch: options.executorFetch }
        : {}),
      operationJournalPath: "",
      ...(options.podmanRoot ? { podmanRoot: options.podmanRoot } : {}),
      ...(options.runner ? { runner: options.runner } : {}),
    };
  }

  secretReferences(): string[] {
    return [
      ...this.configs
        .list()
        .flatMap((item) => (item.value.tokenRef ? [item.value.tokenRef] : [])),
      ...this.provisions
        .list<ProvisionRecord>()
        .flatMap((item) =>
          item.value.config.tokenRef ? [item.value.config.tokenRef] : [],
        ),
    ];
  }

  async createContainer(
    context: CommandContext,
    input: CreateManagedContainer,
  ): Promise<EnvironmentConfigView> {
    if (
      !context.operationId ||
      !input.image.trim() ||
      !isAbsolute(input.workspacePath) ||
      !input.label.trim() ||
      !input.tokenRef ||
      !input.workspaceId
    )
      throw new Error("environment.provision_input_required");
    const updateCommand = input.updateCommand.length
      ? [...input.updateCommand]
      : [
          "node",
          "/opt/pico/scripts/executor-release.mjs",
          "--directory=/opt/pico/state",
          "--catalog=/opt/pico/releases",
        ];
    const versionCommand = input.versionCommand.length
      ? [...input.versionCommand]
      : [...updateCommand, "version"];
    const operationId = `environment-create:${context.operationId}`;
    const intent = {
      ...(input.id ? { id: input.id } : {}),
      label: input.label,
      image: input.image,
      workspacePath: input.workspacePath,
      workspaceId: input.workspaceId,
      ...(input.tokenRef ? { tokenRef: input.tokenRef } : {}),
      ...(input.credentialRevision
        ? { credentialRevision: input.credentialRevision }
        : {}),
      updateCommand,
      versionCommand,
    };
    const digest = commandIntentDigest(
      context,
      intent,
      this.options.persistence.authority,
    ).value;
    let row = this.provisions.get<ProvisionRecord>(operationId);
    if (row && row.value.digest !== digest)
      throw new Error("environment.provision_conflict");
    const id =
      input.id ??
      (row?.value.config.id as EnvironmentId | undefined) ??
      idForOperation(operationId);
    if (!row) {
      const config: EnvironmentConfigInput = {
        id,
        label: input.label,
        kind: "container",
        endpoint: "",
        containerId: "",
        workspaceRoot: input.workspacePath,
        workspaceId: input.workspaceId,
        enabled: true,
        updateCommand,
        versionCommand,
        ...(input.tokenRef ? { tokenRef: input.tokenRef } : {}),
        ...(input.credentialRevision
          ? { credentialRevision: input.credentialRevision }
          : {}),
      };
      try {
        row = this.provisions.put(
          operationId,
          { operationId, digest, config, state: "accepted" },
          null,
        );
      } catch {
        row = this.provisions.get<ProvisionRecord>(operationId);
        if (!row || row.value.digest !== digest)
          throw new Error("environment.provision_conflict");
      }
    }
    if (row.value.state === "ready")
      return this.configs.get(id) ?? this.finalize(row.value);
    this.provisions.put(
      operationId,
      { ...row.value, state: "provisioning" },
      row.revision,
    );
    const name = `pico-${safeName(id)}`;
    try {
      const token = await this.options.resolveSecret(
        input.tokenRef,
        input.credentialRevision,
      );
      if (!token) throw new Error("environment.executor_token_missing");
      const result = await this.podman.create({
        image: input.image,
        workspaceRoot: input.workspacePath,
        operationId,
        name,
        token,
        updateCommand,
        versionCommand,
        releaseCatalogRoot: resolve(
          this.options.releaseCatalogPath ?? "dist/executor/releases",
        ),
      });
      const latest = this.provisions.get<ProvisionRecord>(operationId)!;
      const config = {
        ...latest.value.config,
        endpoint: result.endpoint,
        containerId: result.containerId,
      } as EnvironmentConfigInput;
      const saved = this.configs.get(id) ?? this.configs.create(config);
      const current = this.provisions.get<ProvisionRecord>(operationId)!;
      this.provisions.put(
        operationId,
        {
          ...current.value,
          config,
          containerId: result.containerId,
          endpoint: result.endpoint,
          state: "ready",
        },
        current.revision,
      );
      return saved;
    } catch (error) {
      const current = this.provisions.get<ProvisionRecord>(operationId)!;
      this.provisions.put(
        operationId,
        {
          ...current.value,
          state: "failed",
          errorCode:
            error instanceof Error
              ? error.message.split(":")[0]
              : "environment.provision_failed",
        },
        current.revision,
      );
      throw error;
    }
  }

  createHost(
    context: CommandContext,
    input: CreateManagedHost,
  ): EnvironmentConfigView {
    if (
      !context.operationId ||
      !input.label.trim() ||
      !input.agentCommand ||
      !input.cwd ||
      !input.workspaceRoot ||
      !input.workspaceId ||
      !input.updateCommand.length ||
      !input.versionCommand.length
    )
      throw new Error("environment.host_config_invalid");
    const id = input.id ?? idForOperation(context.operationId);
    const { id: _id, ...rest } = input;
    const parsed = requireEndpoint(input.endpoint);
    const directory = join(this.dataDirectory, "environments", safeName(id));
    return this.idempotentConfig(context, input, {
      ...rest,
      id,
      kind: "host",
      enabled: true,
      expectedAgentInstallationId:
        input.expectedAgentInstallationId ??
        idForOperation(`host-agent:${context.operationId}`),
      host: input.host ?? parsed.hostname,
      port: input.port ?? (parsed.port ? Number(parsed.port) : 8787),
      filesystemMode: input.filesystemMode ?? "scoped",
      ledgerPath: input.ledgerPath ?? join(directory, "executor.sqlite"),
      logPath: input.logPath ?? join(directory, "executor.log"),
    } as EnvironmentConfigInput);
  }
  createRemote(
    context: CommandContext,
    input: CreateRemoteEnvironment,
  ): EnvironmentConfigView {
    if (
      !context.operationId ||
      !input.label.trim() ||
      !input.workspaceId ||
      !input.workspaceRoot
    )
      throw new Error("environment.remote_config_invalid");
    const parsed = requireEndpoint(input.endpoint);
    if (
      input.tokenRef &&
      parsed.protocol !== "https:" &&
      !["localhost", "127.0.0.1", "::1"].includes(parsed.hostname)
    )
      throw new Error("environment.remote_token_requires_https");
    const id = input.id ?? idForOperation(context.operationId);
    const { id: _id, ...rest } = input;
    return this.idempotentConfig(context, input, {
      ...rest,
      id,
      kind: "remote-host",
      enabled: true,
    } as EnvironmentConfigInput);
  }

  /** A finite client scope that observes/releases existing state without starting an environment. */
  async withClient<T>(
    ref: EnvironmentRef,
    action: (
      client: import("../executor/client.js").ExecutorClient,
    ) => Promise<T>,
  ): Promise<T> {
    const entry = await this.loadRuntime(ref);
    entry.active++;
    try {
      return await action(entry.runtime.clientFor(ref));
    } finally {
      entry.active--;
      entry.lastUsedAt = Date.now();
    }
  }
  get resourceUsage() {
    return {
      cachedRuntimes: this.runtimes.size,
      loadingRuntimes: this.loading.size,
      activeScopes: [...this.runtimes.values()].reduce(
        (sum, entry) => sum + entry.active,
        0,
      ),
    };
  }
  async lifecycle(
    ref: EnvironmentRef,
  ): Promise<EnvironmentRuntime["lifecycle"]> {
    await this.loadRuntime(ref);
    const withScope = async <T>(
      target: EnvironmentRef,
      action: (lifecycle: EnvironmentRuntime["lifecycle"]) => Promise<T>,
    ): Promise<T> => {
      const entry = await this.loadRuntime(target);
      entry.active++;
      try {
        return await action(entry.runtime.lifecycle);
      } finally {
        entry.active--;
        entry.lastUsedAt = Date.now();
      }
    };
    return {
      observe: (target) =>
        withScope(target, (lifecycle) => lifecycle.observe(target)),
      ensureAvailable: async (target) => {
        const entry = await this.loadRuntime(target);
        entry.active++;
        entry.lastUsedAt = Date.now();
        let access;
        try {
          access = await entry.runtime.lifecycle.ensureAvailable(target);
        } catch (error) {
          entry.active--;
          throw error;
        }
        let released = false;
        return {
          client: access.client,
          release: async () => {
            if (released) return;
            released = true;
            try {
              await access.release();
            } finally {
              entry.active--;
              entry.lastUsedAt = Date.now();
            }
          },
        };
      },
      stop: (target, management) =>
        withScope(target, (lifecycle) => lifecycle.stop(target, management)),
      restart: (target, management) =>
        withScope(target, (lifecycle) => lifecycle.restart(target, management)),
      update: (operationId, target, expectedRevision, targetVersion) =>
        withScope(target, (lifecycle) =>
          lifecycle.update(
            operationId,
            target,
            expectedRevision,
            targetVersion,
          ),
        ),
    };
  }

  async operation(ref: { environmentId: string }, operationId: string) {
    const cached = this.runtimes.get(ref.environmentId);
    if (cached) {
      cached.lastUsedAt = Date.now();
      return cached.runtime.operations.get(operationId);
    }
    const view = this.configs.get(ref.environmentId as EnvironmentId);
    if (!view) throw new Error("environment.config_not_found");
    const reader = new EnvironmentOperationJournal(
      this.options.operationJournalPath(view.value.id),
    );
    try {
      return reader.get(operationId);
    } finally {
      reader.close();
    }
  }

  async maintenance(): Promise<void> {
    const cutoff = Date.now() - (this.options.runtimeIdleTtlMs ?? 5 * 60_000);
    for (const [id, entry] of this.runtimes) {
      entry.runtime.operations.prune();
      if (entry.active === 0 && entry.lastUsedAt <= cutoff) {
        entry.runtime.close();
        this.runtimes.delete(id);
      }
    }
  }
  async close() {
    this.closed = true;
    await Promise.allSettled(this.loading.values());
    for (const entry of this.runtimes.values()) entry.runtime.close();
    this.runtimes.clear();
  }

  private async loadRuntime(ref: EnvironmentRef): Promise<RuntimeEntry> {
    if (this.closed) throw new Error("environment.manager_closed");
    const pending = this.loading.get(ref.environmentId);
    if (pending) {
      const entry = await pending;
      if (entry.revision !== ref.configurationRevision)
        throw new Error("environment.configuration_revision_conflict");
      return entry;
    }
    const task = this.createRuntimeEntry(ref);
    this.loading.set(ref.environmentId, task);
    try {
      return await task;
    } finally {
      if (this.loading.get(ref.environmentId) === task)
        this.loading.delete(ref.environmentId);
    }
  }
  private async createRuntimeEntry(ref: EnvironmentRef): Promise<RuntimeEntry> {
    const view = this.configs.get(ref.environmentId as EnvironmentId);
    if (!view) throw new Error("environment.config_not_found");
    if (view.revision !== ref.configurationRevision)
      throw new Error("environment.configuration_revision_conflict");
    const cached = this.runtimes.get(ref.environmentId);
    if (cached && cached.revision === ref.configurationRevision) {
      cached.lastUsedAt = Date.now();
      return cached;
    }
    if (cached) {
      if (cached.active) throw new Error("environment.management_busy");
      cached.runtime.close();
      this.runtimes.delete(ref.environmentId);
    }
    const limit = this.options.runtimeCacheMax ?? 128;
    if (this.runtimes.size + this.loading.size >= limit) {
      const candidate = [...this.runtimes.entries()]
        .filter(([, entry]) => entry.active === 0)
        .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt)[0];
      if (!candidate) throw new Error("environment.runtime_cache_full");
      candidate[1].runtime.close();
      this.runtimes.delete(candidate[0]);
    }
    const dependencies = {
      ...this.factoryDependencies,
      operationJournalPath: this.options.operationJournalPath(view.value.id),
    };
    const runtime = await createEnvironmentRuntime(view, dependencies);
    const entry: RuntimeEntry = {
      runtime,
      revision: view.revision,
      lastUsedAt: Date.now(),
      active: 0,
    };
    this.runtimes.set(view.value.id, entry);
    return entry;
  }

  private idempotentConfig(
    context: CommandContext,
    intent: unknown,
    config: EnvironmentConfigInput,
  ): EnvironmentConfigView {
    const operations = this.options.persistence.owner(
        "environment.config-operations",
      ),
      digest = commandIntentDigest(
        context,
        intent,
        this.options.persistence.authority,
      ).value;
    const operationId = context.operationId;
    const prior = operations.get<{ id: EnvironmentId; digest: string }>(
      operationId,
    );
    if (prior) {
      if (prior.value.digest !== digest)
        throw new Error("environment.operation_conflict");
      const existing = this.configs.get(prior.value.id);
      if (!existing) throw new Error("environment.config_missing_after_accept");
      return existing;
    }
    return this.options.persistence.transaction(() => {
      const saved = this.configs.create(config);
      operations.put(operationId, { id: saved.value.id, digest }, null);
      return saved;
    });
  }

  private finalize(row: ProvisionRecord): EnvironmentConfigView {
    const existing = this.configs.get(row.config.id! as EnvironmentId);
    if (existing) return existing;
    if (!row.containerId || !row.endpoint)
      throw new Error("environment.provision_recovery_required");
    return this.configs.create({
      ...row.config,
      containerId: row.containerId,
      endpoint: row.endpoint,
    } as EnvironmentConfigInput);
  }
}

function idForOperation(operationId: string): EnvironmentId {
  const h = sha256(`pico-environment:${operationId}`)
    .value.slice(0, 32)
    .split("");
  h[12] = "5";
  h[16] = ["8", "9", "a", "b"][parseInt(h[16]!, 16) % 4]!;
  const value = h.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}` as EnvironmentId;
}
function requireEndpoint(value: string) {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("environment.endpoint_invalid");
  }
  if (!["http:", "https:"].includes(parsed.protocol) || !parsed.hostname)
    throw new Error("environment.endpoint_invalid");
  return parsed;
}
function safeName(value: string) {
  return (
    value
      .toLowerCase()
      .replace(/[^a-z0-9_.-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "environment"
  );
}
export function createEnvironmentManager(
  options: EnvironmentManagerDependencies,
) {
  return new EnvironmentManager(options);
}
