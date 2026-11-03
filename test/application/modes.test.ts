import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { ExecutorAgent } from "../../src/executor/agent.js";
import { SQLitePersistence } from "../../src/persistence/index.js";
import { EnvironmentBridge } from "../../src/application/environments.js";
import type { WorkspaceTargetRef } from "../../src/executor/contracts.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

it("publishes the Agent-local default workspace metadata from handshake", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-agent-workspace-"));
  roots.push(root);
  const workspaceRoot = join(root, "work");
  await mkdir(workspaceRoot);
  const agent = new ExecutorAgent({
    ledgerPath: join(root, "ledger.sqlite"),
    workspaceRoot,
    workspaceId: "workspace-remote",
    configurationRevision: "cfg-9",
    filesystemMode: "scoped",
  });
  try {
    expect(agent.handshake().defaultWorkspace).toMatchObject({
      workspaceId: "workspace-remote",
      rootPath: workspaceRoot,
      pathFlavor: process.platform === "win32" ? "windows" : "posix",
      filesystemMode: "scoped",
      configurationRevision: "cfg-9",
    });
  } finally {
    await agent.close();
  }
});

it("reuses a frozen remote workspace after same-authority restart and rejects authority changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-bridge-workspace-"));
  roots.push(root);
  const persistence = new SQLitePersistence({
    path: join(root, "runtime.sqlite"),
  });
  const frozen: WorkspaceTargetRef = {
    authority: {
      executorInstallationId: "remote-install",
      recoveryEpoch: "epoch-1",
    },
    workspaceId: "workspace-remote",
    configurationRevision: "remote-cfg-9",
    location: { pathFlavor: "posix", rootPath: "/agent/work/project" },
    filesystemMode: "scoped",
    relativeWorkingDirectory: ".",
  };
  const metadata = {
    threadId: "remote-thread",
    projectId: null,
    workspacePath: frozen.location.rootPath,
    validatedWorkspace: frozen,
    bindingRef: "binding-remote",
  };
  const binding = {
    id: "binding-remote",
    kind: "remote-host",
    environmentId: "remote-profile-2",
  };
  const config = {
    id: "remote-profile-2",
    kind: "remote-host",
    workspaceRoot: "/agent/work",
    workspaceId: frozen.workspaceId,
    pathFlavor: "posix",
    filesystemMode: "scoped",
  };
  const state: any = {
    threadMetadata: { get: () => metadata },
    bindings: { get: () => binding },
  };
  const manager: any = {
    configs: {
      get: () => ({ value: config, revision: "local-environment-revision-44" }),
    },
  };
  let authority = { ...frozen.authority };
  const received: WorkspaceTargetRef[] = [];
  const client: any = {
    info: async () => ({
      protocol: { name: "pico.executor", major: 1 },
      authority,
      defaultWorkspace: {
        workspaceId: frozen.workspaceId,
        rootPath: config.workspaceRoot,
        pathFlavor: config.pathFlavor,
        filesystemMode: config.filesystemMode,
        configurationRevision: frozen.configurationRevision,
      },
    }),
    validateWorkspace: async (target: WorkspaceTargetRef) => {
      received.push(structuredClone(target));
      return structuredClone(target);
    },
  };
  const bridge = new EnvironmentBridge(persistence, manager, state, {} as any);
  try {
    await expect(bridge.workspace(metadata.threadId, client)).resolves.toEqual(
      frozen,
    );
    expect(received[0]).toEqual(frozen);
    // The local EnvironmentRef revision is intentionally distinct from the remote workspace revision.
    expect(received[0]?.configurationRevision).toBe("remote-cfg-9");
    authority = { ...authority, recoveryEpoch: "epoch-after-recovery" };
    await expect(
      bridge.workspace(metadata.threadId, client),
    ).rejects.toMatchObject({ code: "executor.workspace_authority_changed" });
    expect(received).toHaveLength(1);
  } finally {
    persistence.close();
  }
});
