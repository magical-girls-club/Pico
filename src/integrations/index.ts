import type { Persistence } from "../contracts/persistence.js";
import type { ThreadCoordinatorPort } from "../runtime/contracts.js";
import type { McpPort, QqPort } from "../plugins/contracts.js";
import type { McpServicePort } from "../server/contracts.js";
import type { IntegrationSecrets, McpOptions } from "./mcp.js";
import { McpManager } from "./mcp.js";
import { QqAdapter, type QqAdapterOptions, type QqSocket } from "./qq.js";

export interface IntegrationFactoryOptions {
  persistence: Persistence;
  secrets: IntegrationSecrets;
  dispatcher: McpOptions["dispatcher"];
  threads: () => ThreadCoordinatorPort;
  spawnOrResolveChat: (
    config: import("./qq.js").QqConfig,
    chatId: string,
  ) => Promise<{
    threadId: import("../contracts/common.js").ThreadId;
    projectId: string;
  }>;
  commandContext: (
    operationId: string,
    actor: import("../contracts/common.js").ActorRef,
  ) => import("../contracts/common.js").CommandContext;
  leases: NonNullable<QqAdapterOptions["leases"]>;
  mcpTransportFactory?: McpOptions["transportFactory"];
  webSocketFactory?: QqAdapterOptions["webSocketFactory"];
}
export interface IntegrationsService {
  mcp: McpPort &
    McpServicePort & {
      callFrozen(
        serverId: string,
        tool: string,
        args: import("../contracts/common.js").JsonObject,
        revision: string,
        signal?: AbortSignal,
      ): Promise<unknown>;
      listResources(serverId: string): Promise<unknown>;
      readResource(serverId: string, uri: string): Promise<unknown>;
      releaseResource(serverId: string, uri: string): void;
    };
  qq: QqPort & {
    configureWithContext: QqAdapter["configureWithContext"];
    configuration: QqAdapter["configuration"];
    promptAddition: QqAdapter["promptAddition"];
    allowsMcpTool: QqAdapter["allowsMcpTool"];
    close(): Promise<void>;
  };
  status(): unknown;
  secretReferences(): string[];
  close(): Promise<void>;
}
export function createIntegrations(
  options: IntegrationFactoryOptions,
): IntegrationsService {
  const mcp = new McpManager({
    persistence: options.persistence,
    secrets: options.secrets,
    dispatcher: options.dispatcher,
    ...(options.mcpTransportFactory
      ? { transportFactory: options.mcpTransportFactory }
      : {}),
  });
  const qq = new QqAdapter({
    persistence: options.persistence,
    threads: options.threads,
    resolveRoute: options.spawnOrResolveChat,
    commandContext: options.commandContext,
    secrets: options.secrets,
    leases: options.leases,
    ...(options.webSocketFactory
      ? { webSocketFactory: options.webSocketFactory }
      : {}),
  });
  for (const row of options.persistence
    .owner("integration-mcp")
    .list<import("./mcp.js").McpConfig>("server/"))
    if (row.value.autoStart && row.value.desiredRunning !== false)
      void mcp
        .start(
          options.commandContext(
            `mcp-autostart:${row.value.id}:${crypto.randomUUID()}`,
            {
              kind: "runtime",
              principalId: "pico",
            },
          ),
          row.value.id,
          row.value.transport === "stdio"
            ? {
                confirmExecutionFingerprint:
                  row.value.executionFingerprint ?? "",
              }
            : {},
        )
        .catch(() => {});
  void qq.start();
  return {
    mcp,
    qq,
    status: () => ({ mcp: mcp.status(), qq: qq.status() }),
    secretReferences: () =>
      [
        ...new Set([...mcp.secretReferences(), ...qq.secretReferences()]),
      ].sort(),
    async close() {
      await Promise.all([mcp.close(), qq.close()]);
    },
  };
}
