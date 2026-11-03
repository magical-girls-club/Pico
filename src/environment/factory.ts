import type { Persistence } from "../contracts/persistence.js";
import type {
  EnvironmentConfig,
  EnvironmentConfigRepository,
  EnvironmentConfigView,
} from "./config.js";
import { EnvironmentConfigRepository as ConfigRepository } from "./config.js";
import {
  LocalEnvironmentLifecycle,
  NodeProcessRunner,
  PodmanAdapter,
  ProcessHostSupervisor,
  RemoteEnvironmentLifecycle,
  type ProcessRunner,
} from "./lifecycle.js";
import { EnvironmentOperationJournal } from "./operations.js";
import { ExecutorClient } from "../executor/client.js";
import type { EnvironmentLifecycle } from "./contracts.js";

export interface EnvironmentFactoryDependencies {
  persistence: Persistence;
  resolveSecret(ref: string, revision?: string): Promise<string | undefined>;
  operationJournalPath: string;
  podmanRoot?: string;
  runner?: ProcessRunner;
  executorFetch?: typeof fetch;
}
export interface EnvironmentRuntime {
  configs: EnvironmentConfigRepository;
  lifecycle: EnvironmentLifecycle;
  operations: EnvironmentOperationJournal;
  clientFor(ref: { environmentId: string }): ExecutorClient;
  close(): void;
}

/** Builds the environment module without reading legacy runtime state. */
export async function createEnvironmentRuntime(
  configView: EnvironmentConfigView,
  deps: EnvironmentFactoryDependencies,
): Promise<EnvironmentRuntime> {
  const config: EnvironmentConfig = configView.value;
  const token = config.tokenRef
    ? await deps.resolveSecret(config.tokenRef, config.credentialRevision)
    : undefined;
  const client = new ExecutorClient(config.endpoint, token, deps.executorFetch);
  const journal = new EnvironmentOperationJournal(deps.operationJournalPath);
  let lifecycle: EnvironmentLifecycle;
  if (config.kind === "remote-host") {
    lifecycle = new RemoteEnvironmentLifecycle(
      new Map([[config.id, client]]),
      new Map(),
      journal,
    );
  } else if (config.kind === "container") {
    const podman = new PodmanAdapter(
      deps.runner,
      config.updateCommand,
      config.versionCommand,
      deps.podmanRoot,
    );
    const commandUpdater = podman.updater(config.containerId);
    const liveVersion = async () => {
      const response = (await client.info()) as { agentVersion?: unknown };
      if (typeof response.agentVersion !== "string" || !response.agentVersion)
        throw new Error("environment.agent_version_unavailable");
      return response.agentVersion;
    };
    lifecycle = new LocalEnvironmentLifecycle({
      kind: "container",
      clientFactory: () => client,
      podman,
      containerId: config.containerId,
      journal,
      updater: {
        ...commandUpdater,
        currentVersion: liveVersion,
        observedVersion: liveVersion,
      },
      updateSupported:
        config.updateCommand.length > 0 && config.versionCommand.length > 0,
    });
  } else {
    if (!config.expectedAgentInstallationId)
      throw new Error("environment.agent_identity_required");
    const flags = [
      `--ledger=${config.ledgerPath}`,
      `--workspace-root=${config.workspaceRoot}`,
      `--host=${config.host}`,
      `--port=${config.port}`,
      `--log=${config.logPath}`,
      `--filesystem-mode=${config.filesystemMode}`,
      `--installation-id=${config.expectedAgentInstallationId}`,
    ];
    const supervisor = new ProcessHostSupervisor(
      client,
      config.agentCommand,
      [...config.agentArgs, ...flags],
      config.cwd,
      {
        ...process.env,
        PICO_EXECUTOR_UPDATE_COMMAND: JSON.stringify(config.updateCommand),
        PICO_EXECUTOR_VERSION_COMMAND: JSON.stringify(config.versionCommand),
        ...(token ? { PICO_EXECUTOR_TOKEN: token } : {}),
      },
      30_000,
      config.expectedAgentInstallationId,
    );
    const runner = deps.runner ?? new NodeProcessRunner();
    const runConfigured = async (command: string[], extra: string[] = []) => {
      if (!command.length)
        throw new Error("environment.update_command_missing");
      const result = await runner.run(command[0]!, [
        ...command.slice(1),
        ...extra,
      ]);
      if (result.code !== 0)
        throw new Error("environment.update_command_failed");
      return result.stdout.trim();
    };
    const liveVersion = async () => {
      const response = (await client.info()) as { agentVersion?: unknown };
      if (typeof response.agentVersion !== "string" || !response.agentVersion)
        throw new Error("environment.agent_version_unavailable");
      return response.agentVersion;
    };
    lifecycle = new LocalEnvironmentLifecycle({
      kind: "host",
      clientFactory: () => client,
      host: supervisor,
      journal,
      updater: {
        currentVersion: liveVersion,
        apply: async (operationId, version) => {
          await runConfigured(config.updateCommand, [
            "apply",
            operationId,
            version,
          ]);
        },
        rollback: async (operationId, version) => {
          await runConfigured(config.updateCommand, [
            "rollback",
            operationId,
            version,
          ]);
        },
        restart: async () => {
          await supervisor.stop();
          await supervisor.start();
        },
        observedVersion: liveVersion,
      },
      updateSupported:
        config.updateCommand.length > 0 && config.versionCommand.length > 0,
      expectedAgentInstallationId: config.expectedAgentInstallationId,
    });
  }
  return {
    configs: new ConfigRepository(deps.persistence.owner("environment.config")),
    lifecycle,
    operations: journal,
    clientFor: () => client,
    close: () => journal.close(),
  };
}

export interface EnvironmentHttpCrud {
  create(
    input: Parameters<EnvironmentConfigRepository["create"]>[0],
  ): ReturnType<EnvironmentConfigRepository["create"]>;
  get(
    id: Parameters<EnvironmentConfigRepository["get"]>[0],
  ): ReturnType<EnvironmentConfigRepository["get"]>;
  list(): ReturnType<EnvironmentConfigRepository["list"]>;
  update(
    id: Parameters<EnvironmentConfigRepository["update"]>[0],
    expectedRevision: Parameters<EnvironmentConfigRepository["update"]>[1],
    patch: Parameters<EnvironmentConfigRepository["update"]>[2],
  ): ReturnType<EnvironmentConfigRepository["update"]>;
  delete(
    id: Parameters<EnvironmentConfigRepository["delete"]>[0],
    expectedRevision: Parameters<EnvironmentConfigRepository["delete"]>[1],
  ): void;
}

export function environmentCrud(
  repository: EnvironmentConfigRepository,
): EnvironmentHttpCrud {
  return repository;
}
