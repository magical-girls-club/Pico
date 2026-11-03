import { createServer } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, expect, it } from "vitest";
import { SQLitePersistence } from "../../src/persistence/index.js";
import { EnvironmentManager } from "../../src/environment/manager.js";
import { ExecutorClient } from "../../src/executor/client.js";

const enabled = process.env.PICO_EXECUTOR_HTTP_TESTS === "1";
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function availablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("test.port_unavailable");
  await new Promise<void>((resolveClose, reject) =>
    server.close((error) => (error ? reject(error) : resolveClose())),
  );
  return address.port;
}

async function waitOffline(client: ExecutorClient): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      await client.info();
    } catch {
      return;
    }
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  throw new Error("test.agent_remained_online");
}

it.skipIf(!enabled)(
  "a cached-runtime eviction and a new manager can observe and stop the same managed Host Agent",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "pico-managed-host-stop-"));
    dirs.push(root);
    const persistence = new SQLitePersistence({
      path: join(root, "runtime.sqlite"),
    });
    const port = await availablePort();
    const id = "managed-host-stop-test";
    const endpoint = `http://127.0.0.1:${port}`;
    const client = new ExecutorClient(endpoint);
    const managerOptions = {
      persistence,
      resolveSecret: async () => undefined,
      operationJournalPath: (environmentId: string) =>
        join(root, "operations", `${environmentId}.sqlite`),
      runtimeIdleTtlMs: 0,
    };
    const managerA = new EnvironmentManager(managerOptions);
    let managerB: EnvironmentManager | undefined;
    const ctx = (operationId: string) => ({
      operationId,
      actor: { principalId: "test-user", kind: "user" as const },
      receiverAuthority: persistence.authority,
      requiredContract: { name: "pico.application", major: 1 },
    });
    try {
      const config = managerA.createHost(ctx("host-config"), {
        id,
        label: "Test Host",
        endpoint,
        host: "127.0.0.1",
        port,
        filesystemMode: "scoped",
        ledgerPath: join(root, "agent", "ledger.sqlite"),
        logPath: join(root, "agent", "agent.log"),
        agentCommand: process.execPath,
        agentArgs: ["--import", "tsx", resolve("src/executor/main.ts")],
        cwd: process.cwd(),
        workspaceRoot: root,
        workspaceId: id,
        updateCommand: [
          process.execPath,
          resolve("scripts/executor-release.mjs"),
          `--directory=${join(root, "agent-release")}`,
          `--catalog=${join(root, "release-catalog")}`,
        ],
        versionCommand: [
          process.execPath,
          resolve("scripts/executor-release.mjs"),
          `--directory=${join(root, "agent-release")}`,
          `--catalog=${join(root, "release-catalog")}`,
          "version",
        ],
      });
      const ref = {
        environmentId: id as any,
        configurationRevision: config.revision,
      };
      const expectedInstallationId =
        config.value.kind === "host"
          ? config.value.expectedAgentInstallationId
          : undefined;
      expect(expectedInstallationId).toBeTruthy();

      const firstLifecycle = await managerA.lifecycle(ref);
      const firstAccess = await firstLifecycle.ensureAvailable(ref);
      expect(
        (await firstAccess.client.info()).authority.executorInstallationId,
      ).toBe(expectedInstallationId);
      await firstAccess.release();

      // Closing an EnvironmentRuntime detaches its journal/client wrappers; the Agent remains serving.
      await new Promise((resolveWait) => setTimeout(resolveWait, 5));
      await managerA.maintenance();
      const afterEviction = await managerA.lifecycle(ref);
      expect(await afterEviction.observe(ref)).toMatchObject({
        availability: "available",
        agentVersion: expect.any(String),
      });
      expect((await client.info()).authority.executorInstallationId).toBe(
        expectedInstallationId,
      );
      await afterEviction.stop(ref, {
        operationId: "evicted-runtime-stop",
        reason: "idle",
      });
      await waitOffline(client);

      // Start it again, evict the runtime, then let a fresh manager stop the existing process.
      const restartedAccess = await (
        await managerA.lifecycle(ref)
      ).ensureAvailable(ref);
      expect(
        (await restartedAccess.client.info()).authority.executorInstallationId,
      ).toBe(expectedInstallationId);
      await restartedAccess.release();
      await new Promise((resolveWait) => setTimeout(resolveWait, 5));
      await managerA.maintenance();
      managerB = new EnvironmentManager(managerOptions);
      const rebootLifecycle = await managerB.lifecycle(ref);
      expect(await rebootLifecycle.observe(ref)).toMatchObject({
        availability: "available",
      });
      await rebootLifecycle.stop(ref, {
        operationId: "rebooted-runtime-stop",
        reason: "idle",
      });
      await waitOffline(client);
    } finally {
      // Keep the gated test self-cleaning if an assertion fails after a process starts.
      try {
        const operationId = "integration-cleanup-stop";
        await client.lease({
          action: "drain",
          environmentId: id,
          management: true,
          operationId,
          reason: "idle",
        });
        await client.shutdown(operationId);
        await waitOffline(client);
      } catch {
        /* No serving test Agent remains, or cleanup already completed. */
      }
      await managerB?.close();
      await managerA.close();
      persistence.close();
    }
  },
  45_000,
);
