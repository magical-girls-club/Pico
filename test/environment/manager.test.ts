import { afterEach, expect, it, vi } from "vitest";
import { SQLitePersistence } from "../../src/persistence/index.js";
import { commandIntentDigest } from "../../src/codec/intent.js";
import { EnvironmentManager } from "../../src/environment/manager.js";
import type { ProcessRunner } from "../../src/environment/lifecycle.js";

const stores: SQLitePersistence[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});
const context = (operationId: string, persistence: SQLitePersistence) =>
  ({
    operationId,
    actor: { principalId: "test", kind: "user" },
    receiverAuthority: persistence.authority,
    requiredContract: { name: "environment", major: 1 },
  }) as any;

it("persists the fixed provision intent before Podman effects and adopts a labeled container after restart", async () => {
  const persistence = new SQLitePersistence(":memory:");
  stores.push(persistence);
  const id = "env-reconciled" as any,
    operationId = "environment-create:create-1";
  const input = {
    id,
    label: "Workspace",
    image: "pico-agent:dev",
    workspacePath: "/tmp/pico-work",
    workspaceId: "workspace-1",
    tokenRef: "agent-token-ref",
    updateCommand: ["agent-update"],
    versionCommand: ["agent-version"],
  };
  const config = {
    id,
    label: input.label,
    kind: "container" as const,
    endpoint: "",
    containerId: "",
    workspaceRoot: input.workspacePath,
    workspaceId: input.workspaceId,
    enabled: true,
    updateCommand: input.updateCommand,
    versionCommand: input.versionCommand,
  };
  const digest = commandIntentDigest(
    context("create-1", persistence),
    {
      id,
      label: input.label,
      image: input.image,
      workspacePath: input.workspacePath,
      workspaceId: input.workspaceId,
      tokenRef: input.tokenRef,
      updateCommand: input.updateCommand,
      versionCommand: input.versionCommand,
    },
    persistence.authority,
  ).value;
  persistence
    .owner("environment.provisions")
    .put(
      operationId,
      { operationId, digest, config, state: "provisioning" },
      null,
    );
  const run = vi.fn(async (_command: string, args: string[]) => {
    if (args[0] === "ps")
      return { code: 0, stdout: "container-recovered\n", stderr: "" };
    if (args[0] === "inspect") return { code: 0, stdout: "true", stderr: "" };
    if (args[0] === "port")
      return { code: 0, stdout: "127.0.0.1:49152\n", stderr: "" };
    return { code: 0, stdout: "ok", stderr: "" };
  });
  const manager = new EnvironmentManager({
    persistence,
    resolveSecret: async () => "secret-token",
    operationJournalPath: () => ":memory:",
    runner: { run } as ProcessRunner,
  });
  const saved = await manager.createContainer(
    context("create-1", persistence),
    input,
  );
  expect(saved.value.kind === "container" && saved.value.containerId).toBe(
    "container-recovered",
  );
  expect(saved.value.endpoint).toBe("http://127.0.0.1:49152");
  expect(run.mock.calls.map((call) => call[1][0])).toEqual([
    "ps",
    "inspect",
    "port",
  ]);
  expect(
    persistence.owner("environment.provisions").get<any>(operationId)?.value
      .state,
  ).toBe("ready");
  await manager.close();
});

it("persists a stable Host Agent installation identity and resolves a frozen credential revision", async () => {
  const persistence = new SQLitePersistence(":memory:");
  stores.push(persistence);
  const resolved: Array<[string, string | undefined]> = [];
  const manager = new EnvironmentManager({
    persistence,
    resolveSecret: async (ref, revision) => {
      resolved.push([ref, revision]);
      return "test-token";
    },
    operationJournalPath: () => ":memory:",
  });
  const hostInput = {
    id: "managed-host" as any,
    label: "Host",
    endpoint: "http://127.0.0.1:8787",
    tokenRef: "immutable-token-ref",
    credentialRevision: "credential-revision-4",
    agentCommand: process.execPath,
    agentArgs: ["src/executor/main.ts"],
    cwd: process.cwd(),
    workspaceRoot: process.cwd(),
    workspaceId: "managed-host",
    updateCommand: ["node", "scripts/executor-release.mjs", "apply"],
    versionCommand: ["node", "scripts/executor-release.mjs", "version"],
  };
  const config = manager.createHost(
    context("host-config", persistence),
    hostInput,
  );
  const retriedConfig = manager.createHost(
    context("host-config", persistence),
    hostInput,
  );
  expect(retriedConfig.value).toEqual(config.value);
  expect(
    config.value.kind === "host" && config.value.expectedAgentInstallationId,
  ).toMatch(/^[0-9a-f-]{36}$/);
  await manager.lifecycle({
    environmentId: config.value.id,
    configurationRevision: config.revision,
  });
  expect(resolved).toEqual([["immutable-token-ref", "credential-revision-4"]]);
  await manager.close();
});

it("bounds cached environment resources across one thousand fixed-size visits and never wakes for client-only scope", async () => {
  const persistence = new SQLitePersistence(":memory:");
  stores.push(persistence);
  const fetcher = vi.fn(async () => Response.json({ leases: [], inFlight: 0 }));
  const manager = new EnvironmentManager({
    persistence,
    resolveSecret: async () => undefined,
    operationJournalPath: () => ":memory:",
    runtimeCacheMax: 8,
    runtimeIdleTtlMs: 0,
    executorFetch: fetcher,
  });
  try {
    for (let i = 0; i < 1000; i++) {
      const row = manager.createRemote(context(`remote-${i}`, persistence), {
        id: `r-${i}`,
        label: `Remote ${i}`,
        endpoint: "http://127.0.0.1:1",
        workspaceRoot: "/work",
        workspaceId: "w",
        pathFlavor: "posix",
        filesystemMode: "scoped",
      });
      await manager.withClient(
        { environmentId: row.value.id, configurationRevision: row.revision },
        async (client) => {
          expect(client.fetcher).toBe(fetcher);
        },
      );
      expect(manager.resourceUsage.cachedRuntimes).toBeLessThanOrEqual(8);
      expect(manager.resourceUsage.activeScopes).toBe(0);
    }
    expect(fetcher).not.toHaveBeenCalled();
    await manager.maintenance();
    expect(manager.resourceUsage).toEqual({
      cachedRuntimes: 0,
      loadingRuntimes: 0,
      activeScopes: 0,
    });
  } finally {
    await manager.close();
  }
});
