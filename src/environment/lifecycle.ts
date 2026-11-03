import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
  EnvironmentAccess,
  EnvironmentLifecycle,
  EnvironmentObservation,
  EnvironmentRef,
  EnvironmentUpdateAdapter,
  EnvironmentManagementRequest,
} from "./contracts.js";
import type { ExecutorClient } from "../executor/client.js";
import { EnvironmentOperationJournal } from "./operations.js";

export interface ProcessRunner {
  run(
    command: string,
    args: string[],
    signal?: AbortSignal,
  ): Promise<{ code: number | null; stdout: string; stderr: string }>;
}

export class NodeProcessRunner implements ProcessRunner {
  constructor(
    private readonly maxOutputBytes = 1_048_576,
    private readonly timeoutMs = 30_000,
  ) {}
  run(command: string, args: string[], signal?: AbortSignal) {
    return new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (resolve, reject) => {
        if (signal?.aborted) {
          reject(new DOMException("Aborted", "AbortError"));
          return;
        }
        const child = spawn(command, args, {
          stdio: ["ignore", "pipe", "pipe"],
          detached: process.platform !== "win32",
        });
        const out: Buffer[] = [],
          err: Buffer[] = [];
        let outBytes = 0,
          errBytes = 0,
          timedOut = false;
        const collect =
          (target: Buffer[], which: "out" | "err") => (bytes: Buffer) => {
            const total = outBytes + errBytes,
              keep = bytes.subarray(
                0,
                Math.max(0, this.maxOutputBytes - total),
              );
            if (keep.length) target.push(keep);
            if (which === "out") outBytes += bytes.length;
            else errBytes += bytes.length;
          };
        child.stdout.on("data", collect(out, "out"));
        child.stderr.on("data", collect(err, "err"));
        const killTree = (signalName: NodeJS.Signals) => {
          try {
            if (child.pid && process.platform !== "win32")
              process.kill(-child.pid, signalName);
            else child.kill(signalName);
          } catch {
            /* process already exited */
          }
        };
        const abort = () => {
          killTree("SIGTERM");
          setTimeout(() => killTree("SIGKILL"), 1000).unref();
        };
        signal?.addEventListener("abort", abort, { once: true });
        const timer = setTimeout(() => {
          timedOut = true;
          killTree("SIGKILL");
        }, this.timeoutMs);
        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
        };
        child.once("error", (error) => {
          cleanup();
          reject(error);
        });
        child.once("close", (code) => {
          cleanup();
          resolve({
            code: timedOut ? 124 : code,
            stdout: Buffer.concat(out).toString("utf8"),
            stderr: `${Buffer.concat(err).toString("utf8")}${timedOut ? "\n[command timed out]" : ""}`,
          });
        });
      },
    );
  }
}

/** Podman commands are injectable so adapter behavior can be tested without a daemon. */
export class PodmanAdapter {
  private readonly root?: string;
  constructor(
    private readonly runner: ProcessRunner = new NodeProcessRunner(),
    private readonly updateCommand?: string[],
    private readonly versionCommand?: string[],
    podmanRoot?: string,
  ) {
    if (podmanRoot) this.root = resolve(podmanRoot);
  }
  private args(args: string[]) {
    return this.root ? ["--root", this.root, ...args] : args;
  }
  async inspect(container: string) {
    const result = await this.runner.run(
      "podman",
      this.args(["inspect", "--format", "{{.State.Running}}", container]),
    );
    if (result.code !== 0) throw new Error("environment.podman_inspect");
    return result.stdout.trim() === "true";
  }
  async start(container: string) {
    const result = await this.runner.run(
      "podman",
      this.args(["start", container]),
    );
    if (result.code !== 0) throw new Error("environment.podman_start");
  }
  async stop(container: string) {
    const result = await this.runner.run(
      "podman",
      this.args(["stop", "--time", "30", container]),
    );
    if (result.code !== 0) throw new Error("environment.podman_stop");
  }
  async restart(container: string) {
    const result = await this.runner.run(
      "podman",
      this.args(["restart", "--time", "30", container]),
    );
    if (result.code !== 0) throw new Error("environment.podman_restart");
  }
  async version(container: string) {
    if (!this.versionCommand?.length)
      throw new Error("environment.version_command_missing");
    const result = await this.runner.run(
      "podman",
      this.args(["exec", container, ...this.versionCommand]),
    );
    if (result.code !== 0)
      throw new Error("environment.version_observation_failed");
    return result.stdout.trim();
  }
  async apply(container: string, target: string) {
    if (!this.updateCommand?.length)
      throw new Error("environment.update_command_missing");
    const result = await this.runner.run(
      "podman",
      this.args(["exec", container, ...this.updateCommand, target]),
    );
    if (result.code !== 0) throw new Error("environment.update_apply_failed");
  }
  async findByOperation(operationId: string): Promise<string | undefined> {
    const result = await this.runner.run(
      "podman",
      this.args([
        "ps",
        "--all",
        "--filter",
        `label=io.pico.operation-id=${operationId}`,
        "--format",
        "{{.ID}}",
      ]),
    );
    if (result.code !== 0)
      throw new Error("environment.podman_reconcile_failed");
    return result.stdout.trim().split(/\s+/).filter(Boolean)[0];
  }
  async create(input: {
    image: string;
    workspaceRoot: string;
    operationId: string;
    name: string;
    token: string;
    containerWorkspacePath?: string;
    releaseCatalogRoot?: string;
    updateCommand?: string[];
    versionCommand?: string[];
    port?: number;
  }) {
    if (!input.image.trim() || !input.workspaceRoot.trim())
      throw new Error("environment.provision_input_required");
    const containerPath = input.containerWorkspacePath ?? "/workspace",
      port = input.port ?? 8787;
    const existing = await this.findByOperation(input.operationId);
    let secretDirectory: string | undefined;
    let created: { code: number | null; stdout: string; stderr: string };
    if (existing) created = { code: 0, stdout: existing, stderr: "" };
    else {
      secretDirectory = mkdtempSync(join(tmpdir(), "pico-agent-env-"));
      const envFile = join(secretDirectory, "agent.env");
      writeFileSync(
        envFile,
        `PICO_EXECUTOR_HOST=0.0.0.0\nPICO_EXECUTOR_TOKEN=${input.token.replace(/[\r\n]/g, "")}\nPICO_EXECUTOR_LEDGER=/opt/pico/state/executor.sqlite\nPICO_EXECUTOR_LOG=/opt/pico/state/executor.log\nPICO_EXECUTOR_PORT=${port}\nPICO_WORKSPACE_ROOT=${containerPath}\nPICO_FILESYSTEM_MODE=scoped\nPICO_EXECUTOR_UPDATE_COMMAND=${JSON.stringify(input.updateCommand ?? this.updateCommand ?? [])}\nPICO_EXECUTOR_VERSION_COMMAND=${JSON.stringify(input.versionCommand ?? this.versionCommand ?? [])}\n`,
        { mode: 0o600 },
      );
      chmodSync(envFile, 0o600);
      const mounts = [
        "--mount",
        `type=bind,source=${input.workspaceRoot},destination=${containerPath}`,
      ];
      if (input.releaseCatalogRoot)
        mounts.push(
          "--mount",
          `type=bind,source=${input.releaseCatalogRoot},destination=/opt/pico/releases,ro=true`,
        );
      try {
        created = await this.runner.run(
          "podman",
          this.args([
            "create",
            "--env-file",
            envFile,
            "--name",
            input.name,
            "--label",
            `io.pico.operation-id=${input.operationId}`,
            "--publish",
            `127.0.0.1::${port}`,
            ...mounts,
            input.image,
          ]),
        );
      } finally {
        rmSync(secretDirectory, { recursive: true, force: true });
      }
    }
    if (created.code !== 0 || !created.stdout.trim())
      throw new Error("environment.podman_create_failed");
    const containerId = created.stdout.trim().split(/\s+/)[0]!;
    try {
      if (!(await this.inspect(containerId))) await this.start(containerId);
      const mapped = await this.runner.run(
        "podman",
        this.args(["port", containerId, `${port}/tcp`]),
      );
      if (mapped.code !== 0) throw new Error("environment.podman_port_failed");
      const match = mapped.stdout.match(
        /(?:127\.0\.0\.1|0\.0\.0\.0|\[::\]):(\d+)/,
      );
      if (!match) throw new Error("environment.podman_port_invalid");
      return { containerId, endpoint: `http://127.0.0.1:${match[1]}` };
    } catch (error) {
      await this.remove(containerId).catch(() => undefined);
      throw error;
    }
  }
  async remove(container: string) {
    const result = await this.runner.run(
      "podman",
      this.args(["rm", "--force", container]),
    );
    if (result.code !== 0) throw new Error("environment.podman_remove_failed");
  }
  updater(container: string): EnvironmentUpdateAdapter {
    return {
      currentVersion: () => this.version(container),
      apply: (_operationId, version) => this.apply(container, version),
      rollback: (_operationId, version) => this.apply(container, version),
      restart: () => this.restart(container),
      observedVersion: () => this.version(container),
    };
  }
}

export interface HostSupervisor {
  start(): Promise<void>;
  stop(): Promise<void>;
  observe(): Promise<boolean>;
  client: ExecutorClient;
}
/** Owns only the child launched here; it never adopts or kills an arbitrary PID. */
export class ProcessHostSupervisor implements HostSupervisor {
  private child: ChildProcess | undefined;
  constructor(
    readonly client: ExecutorClient,
    private readonly command: string,
    private readonly args: string[],
    private readonly cwd: string,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly startupMs = 30_000,
    private readonly expectedAgentInstallationId?: string,
  ) {}
  async observe() {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        this.client
          .info()
          .then(
            (info: any) =>
              !this.expectedAgentInstallationId ||
              info.authority?.executorInstallationId ===
                this.expectedAgentInstallationId,
          )
          .catch(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(false), 1000);
        }),
      ]);
    } catch {
      return false;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  async start() {
    if (
      this.child &&
      this.child.exitCode === null &&
      this.child.signalCode === null
    )
      throw new Error("environment.host_already_managed");
    const child = (this.child = spawn(this.command, this.args, {
      cwd: this.cwd,
      env: this.env,
      detached: process.platform !== "win32",
      stdio: "ignore",
    }));
    child.once("exit", () => {
      if (this.child === child) this.child = undefined;
    });
    let failure: Error | undefined;
    child.once("error", (error) => {
      failure = error;
    });
    const deadline = Date.now() + this.startupMs;
    while (Date.now() < deadline) {
      if (failure) throw new Error("environment.host_start");
      if (child.exitCode !== null) throw new Error("environment.host_exit");
      if (await this.observe()) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    try {
      if (child.pid && process.platform !== "win32")
        process.kill(-child.pid, "SIGTERM");
      else child.kill("SIGTERM");
    } catch {
      /* already exited */
    }
    throw new Error("environment.host_start_timeout");
  }
  async stop() {
    const child = this.child;
    if (!child) return;
    const exit = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) resolve();
      else child.once("exit", () => resolve());
    });
    try {
      if (child.pid && process.platform !== "win32")
        process.kill(-child.pid, "SIGTERM");
      else child.kill("SIGTERM");
    } catch {
      /* already exited */
    }
    if (
      !(await Promise.race([
        exit.then(() => true),
        new Promise<boolean>((resolve) =>
          setTimeout(() => resolve(false), 30_000),
        ),
      ]))
    ) {
      try {
        if (child.pid && process.platform !== "win32")
          process.kill(-child.pid, "SIGKILL");
        else child.kill("SIGKILL");
      } catch {
        /* already exited */
      }
      await exit;
    }
    this.child = undefined;
  }
}

export interface LocalLifecycleOptions {
  kind: "host" | "container";
  clientFactory(ref: EnvironmentRef): ExecutorClient;
  host?: HostSupervisor;
  podman?: PodmanAdapter;
  containerId?: string;
  journal: EnvironmentOperationJournal;
  updater?: EnvironmentUpdateAdapter;
  updateReadyWithinMs?: number;
  updateSupported?: boolean;
  expectedAgentInstallationId?: string;
  stopConfirmationMs?: number;
}

export class LocalEnvironmentLifecycle implements EnvironmentLifecycle {
  private readonly busy = new Set<string>();
  constructor(private readonly options: LocalLifecycleOptions) {}
  async observe(ref: EnvironmentRef): Promise<EnvironmentObservation> {
    try {
      const info = await this.handshake(ref);
      const protocolCompatible =
        info.protocol?.name === "pico.executor" && info.protocol?.major === 1;
      return {
        ref,
        observedAt: new Date().toISOString(),
        availability: "available",
        authority: info.authority,
        capabilities: Array.isArray(info.capabilities) ? info.capabilities : [],
        ...(typeof info.agentVersion === "string"
          ? { agentVersion: info.agentVersion }
          : {}),
        protocolCompatible,
        updateSupported:
          this.options.updateSupported ?? Boolean(this.options.updater),
      };
    } catch {
      return {
        ref,
        observedAt: new Date().toISOString(),
        availability: "unavailable",
        safeReason: this.options.expectedAgentInstallationId
          ? "environment.unreachable_or_identity_mismatch"
          : "environment.unreachable",
        capabilities: [],
        protocolCompatible: false,
        updateSupported:
          this.options.updateSupported ?? Boolean(this.options.updater),
      };
    }
  }
  async ensureAvailable(ref: EnvironmentRef): Promise<EnvironmentAccess> {
    const unfinished = this.options.journal.listOpen(ref.environmentId);
    if (unfinished.length) throw new Error("environment.management_busy");
    let available = true;
    try {
      await this.handshake(ref);
    } catch {
      available = false;
    }
    if (!available) {
      await this.withBusy(ref, async () => {
        if (this.options.kind === "host") {
          if (!this.options.host)
            throw new Error("environment.host_supervisor_missing");
          if (!(await this.options.host.observe()))
            await this.options.host.start();
        } else {
          const podman = this.options.podman,
            id = this.options.containerId;
          if (!podman || !id)
            throw new Error("environment.container_adapter_missing");
          if (!(await podman.inspect(id))) await podman.start(id);
        }
      });
    }
    const client = this.options.clientFactory(ref);
    await this.handshake(ref, client);
    await this.resumeCompletedStopFence(ref, client);
    return { client, release: async () => undefined };
  }

  private async handshake(
    ref: EnvironmentRef,
    client = this.options.clientFactory(ref),
  ) {
    const info = await client.info();
    const expected = this.options.expectedAgentInstallationId;
    if (expected && info.authority?.executorInstallationId !== expected)
      throw new Error("environment.agent_identity_mismatch");
    return info;
  }

  private async resumeCompletedStopFence(
    ref: EnvironmentRef,
    client: ExecutorClient,
  ): Promise<void> {
    const status = (await client.lease({
      action: "status",
      environmentId: ref.environmentId,
    })) as {
      draining?: unknown;
      managementOperationId?: unknown;
      managementReason?: unknown;
    };
    if (status.draining !== true) return;
    const operationId = status.managementOperationId;
    const reason = status.managementReason;
    if (
      typeof operationId !== "string" ||
      !["idle", "stop"].includes(String(reason))
    )
      throw new Error("environment.management_busy");
    const operation = this.options.journal.get(operationId);
    if (
      !operation ||
      operation.kind !== "stop" ||
      operation.phase !== "succeeded" ||
      operation.environment.environmentId !== ref.environmentId
    )
      throw new Error("environment.management_busy");
    await client.lease({
      action: "resume",
      environmentId: ref.environmentId,
      operationId,
    });
  }
  async stop(ref: EnvironmentRef, management?: EnvironmentManagementRequest) {
    const operationId =
      management?.operationId ??
      `stop:${ref.environmentId}:${ref.configurationRevision}`;
    const fenceReason = management?.reason === "idle" ? "idle" : "stop";
    let operation = this.options.journal.get(operationId);
    if (!operation)
      operation = this.options.journal.accept({
        operationId,
        environment: ref,
        kind: "stop",
      });
    if (operation.phase === "recovery_required")
      throw new Error("environment.stop_recovery_required");
    if (operation.phase === "succeeded") return;
    await this.withBusy(ref, async () => {
      try {
        await this.fence(ref, operationId, fenceReason);
        if (this.options.journal.get(operationId)?.phase === "accepted")
          this.options.journal.advance(operationId, "draining");
        await this.stopManaged(ref, operationId);
        if (this.options.journal.get(operationId)?.phase === "draining")
          this.options.journal.advance(operationId, "succeeded");
      } catch (error) {
        if (this.options.journal.get(operationId)?.phase === "draining")
          this.options.journal.advance(
            operationId,
            "recovery_required",
            this.safeError(error),
          );
        throw error;
      }
    });
  }
  async restart(
    ref: EnvironmentRef,
    management?: EnvironmentManagementRequest,
  ) {
    const operationId =
      management?.operationId ?? `restart:${ref.environmentId}:${randomUUID()}`;
    let operation = this.options.journal.get(operationId);
    if (!operation)
      operation = this.options.journal.accept({
        operationId,
        environment: ref,
        kind: "restart",
      });
    if (operation.phase === "succeeded") return;
    const fenceReason = management?.reason === "idle" ? "idle" : "restart";
    try {
      await this.withBusy(ref, async () => {
        const stopped = this.options.journal.get(
          `stop:${ref.environmentId}:${ref.configurationRevision}`,
        );
        let fenceId: string;
        if (stopped?.phase === "succeeded") {
          fenceId = stopped.operationId;
          await this.startManaged();
          const existing = await this.managementFence(ref);
          if (existing && existing !== fenceId)
            throw new Error("environment.management_fence_conflict");
          if (existing !== fenceId) await this.fence(ref, fenceId, fenceReason);
        } else {
          await this.startManaged();
          const existing = await this.managementFence(ref);
          const prior = existing
            ? this.options.journal.get(existing)
            : undefined;
          if (
            existing &&
            (!prior || prior.kind !== "stop" || prior.phase !== "succeeded")
          )
            throw new Error("environment.management_fence_conflict");
          fenceId = existing ?? operationId;
          if (existing !== fenceId) await this.fence(ref, fenceId, fenceReason);
        }
        if (this.options.journal.get(operationId)?.phase === "accepted")
          this.options.journal.advance(operationId, "draining");
        await this.stopManaged(ref, fenceId);
        this.options.journal.advance(operationId, "restarting");
        await this.startManaged();
        await this.handshake(ref);
        await this.options.clientFactory(ref).lease({
          action: "resume",
          environmentId: ref.environmentId,
          operationId: fenceId,
        });
        this.options.journal.advance(operationId, "succeeded");
      });
    } catch (error) {
      if (this.options.journal.get(operationId)?.phase !== "accepted")
        this.options.journal.advance(
          operationId,
          "recovery_required",
          this.safeError(error),
        );
      throw error;
    }
  }
  async update(
    operationId: string,
    ref: EnvironmentRef,
    expectedRevision: string,
    targetVersion: string,
  ) {
    if (!operationId || !targetVersion)
      throw new Error("environment.update_intent_required");
    if (ref.configurationRevision !== expectedRevision)
      throw new Error("environment.configuration_revision_conflict");
    const adapter =
      this.options.updater ??
      (this.options.kind === "container" &&
      this.options.podman &&
      this.options.containerId
        ? this.options.podman.updater(this.options.containerId)
        : undefined);
    if (!adapter) throw new Error("environment.update_adapter_missing");
    const access = await this.ensureAvailable(ref);
    await access.release();
    let record = this.options.journal.get(operationId);
    if (!record)
      record = this.options.journal.accept({
        operationId,
        environment: ref,
        kind: "update",
        targetVersion,
      });
    if (
      record.environment.environmentId !== ref.environmentId ||
      record.targetVersion !== targetVersion ||
      record.environment.configurationRevision !== expectedRevision
    )
      throw new Error("environment.operation_conflict");
    if (
      ["succeeded", "rolled_back", "failed", "recovery_required"].includes(
        record.phase,
      )
    )
      return record;
    return this.withBusy(ref, async () => {
      let fenced = false,
        fenceId = operationId;
      try {
        const client = this.options.clientFactory(ref),
          existingFence = await this.managementFence(ref),
          prior =
            existingFence && existingFence !== operationId
              ? this.options.journal.get(existingFence)
              : undefined;
        if (
          existingFence &&
          existingFence !== operationId &&
          (!prior || prior.kind !== "stop" || prior.phase !== "succeeded")
        )
          throw new Error("environment.management_fence_conflict");
        fenceId = existingFence ?? operationId;
        if (existingFence !== fenceId) {
          const fence = await client.lease({
            action: "drain",
            environmentId: ref.environmentId,
            management: true,
            operationId: fenceId,
            reason: "update",
          });
          if (fence?.draining !== true)
            throw new Error("environment.drain_unconfirmed");
        }
        fenced = true;
        record = this.options.journal.get(operationId)!;
        if (!record.previousVersion)
          record = this.options.journal.setPreviousVersion(
            operationId,
            await adapter.currentVersion(),
          );
        if (record.phase === "accepted")
          record = this.options.journal.advance(operationId, "draining");
        if (record.phase === "draining") {
          this.options.journal.advance(operationId, "applying");
          await adapter.apply(operationId, targetVersion);
          this.options.journal.advance(operationId, "restarting");
        }
        if (this.options.journal.get(operationId)?.phase === "applying") {
          await adapter.apply(operationId, targetVersion);
          this.options.journal.advance(operationId, "restarting");
        }
        if (this.options.journal.get(operationId)?.phase === "restarting") {
          await adapter.restart();
          this.options.journal.advance(operationId, "verifying");
        }
        if (this.options.journal.get(operationId)?.phase === "verifying") {
          const deadline =
            Date.now() + (this.options.updateReadyWithinMs ?? 30_000);
          while (Date.now() < deadline) {
            try {
              const version = await adapter.observedVersion();
              if (version === targetVersion) break;
            } catch {
              /* agent is restarting */
            }
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          if ((await adapter.observedVersion()) !== targetVersion)
            throw new Error("environment.update_version_unverified");
          this.options.journal.advance(operationId, "succeeded");
        }
        await this.options.clientFactory(ref).lease({
          action: "resume",
          environmentId: ref.environmentId,
          operationId: fenceId,
        });
        return this.options.journal.get(operationId)!;
      } catch (error) {
        const current = this.options.journal.get(operationId);
        if (!fenced && current?.phase === "accepted") {
          /* Busy admission leaves the fixed update intent retryable. */
        } else if (current && current.phase === "accepted") {
          this.options.journal.advance(
            operationId,
            "failed",
            this.safeError(error),
          );
        } else if (
          current &&
          current.phase !== "rolling_back" &&
          current.phase !== "rolled_back" &&
          current.phase !== "succeeded" &&
          current.phase !== "recovery_required" &&
          current.phase !== "failed"
        ) {
          try {
            this.options.journal.advance(
              operationId,
              "rolling_back",
              this.safeError(error),
            );
            await adapter.rollback(
              operationId,
              current.previousVersion ?? (await adapter.currentVersion()),
            );
            await adapter.restart();
            if ((await adapter.observedVersion()) !== current.previousVersion)
              throw new Error("environment.rollback_unverified");
            this.options.journal.advance(
              operationId,
              "rolled_back",
              this.safeError(error),
            );
          } catch (rollbackError) {
            this.options.journal.advance(
              operationId,
              "recovery_required",
              this.safeError(rollbackError),
            );
          }
        }
        if (
          fenced &&
          this.options.journal.get(operationId)?.phase !== "recovery_required"
        )
          await this.options
            .clientFactory(ref)
            .lease({
              action: "resume",
              environmentId: ref.environmentId,
              operationId: fenceId,
            })
            .catch(() => undefined);
        throw error;
      }
    });
  }
  private async withBusy<T>(
    ref: EnvironmentRef,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = ref.environmentId;
    if (this.busy.has(key)) throw new Error("environment.management_busy");
    this.busy.add(key);
    try {
      return await fn();
    } finally {
      this.busy.delete(key);
    }
  }
  private async fence(
    ref: EnvironmentRef,
    operationId: string,
    reason: string,
  ) {
    const result = await this.options.clientFactory(ref).lease({
      action: "drain",
      environmentId: ref.environmentId,
      management: true,
      operationId,
      reason,
    });
    if (result?.draining !== true)
      throw new Error("environment.drain_unconfirmed");
  }
  private async managementFence(
    ref: EnvironmentRef,
  ): Promise<string | undefined> {
    const status = await this.options
      .clientFactory(ref)
      .lease({ action: "status", environmentId: ref.environmentId });
    return typeof status?.managementOperationId === "string"
      ? status.managementOperationId
      : undefined;
  }
  private async stopManaged(ref: EnvironmentRef, operationId: string) {
    if (this.options.kind === "host") {
      const client = this.options.clientFactory(ref);
      let shutdownError: unknown;
      try {
        await client.shutdown(operationId);
      } catch (error) {
        shutdownError = error;
      }
      const deadline = Date.now() + (this.options.stopConfirmationMs ?? 10_000);
      while (Date.now() < deadline) {
        try {
          await this.handshake(ref, client);
        } catch {
          if (this.options.host) await this.options.host.stop();
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      if (shutdownError instanceof Error)
        throw new Error(
          `environment.agent_shutdown_unconfirmed:${shutdownError.message}`,
        );
      throw new Error("environment.agent_shutdown_timeout");
    }
    if (!this.options.podman || !this.options.containerId)
      throw new Error("environment.container_adapter_missing");
    await this.options.podman.stop(this.options.containerId);
  }
  private async startManaged() {
    if (this.options.kind === "host") {
      if (!this.options.host)
        throw new Error("environment.host_supervisor_missing");
      if (!(await this.options.host.observe())) await this.options.host.start();
    } else {
      if (!this.options.podman || !this.options.containerId)
        throw new Error("environment.container_adapter_missing");
      if (!(await this.options.podman.inspect(this.options.containerId)))
        await this.options.podman.start(this.options.containerId);
    }
  }
  private safeError(error: unknown) {
    const code =
      error instanceof Error
        ? error.message.split(":")[0]!.slice(0, 96)
        : "environment.operation_failed";
    return { code, message: "Environment operation did not complete." };
  }
}

export class RemoteEnvironmentLifecycle implements EnvironmentLifecycle {
  constructor(
    private readonly clients: Map<string, ExecutorClient>,
    private readonly updaters: Map<
      string,
      EnvironmentUpdateAdapter
    > = new Map(),
    private readonly journal?: EnvironmentOperationJournal,
  ) {}
  private client(ref: EnvironmentRef) {
    const client = this.clients.get(ref.environmentId);
    if (!client) throw new Error("environment.connection_not_found");
    return client;
  }
  async observe(ref: EnvironmentRef): Promise<EnvironmentObservation> {
    try {
      const info = await this.client(ref).info();
      return {
        ref,
        observedAt: new Date().toISOString(),
        availability: "available",
        authority: info.authority,
        capabilities: info.capabilities,
        ...(typeof info.agentVersion === "string"
          ? { agentVersion: info.agentVersion }
          : {}),
        protocolCompatible:
          info.protocol?.name === "pico.executor" && info.protocol?.major === 1,
        updateSupported: this.updaters.has(ref.environmentId),
      };
    } catch {
      return {
        ref,
        observedAt: new Date().toISOString(),
        availability: "unavailable",
        safeReason: "environment.unreachable",
        capabilities: [],
        protocolCompatible: false,
        updateSupported: this.updaters.has(ref.environmentId),
      };
    }
  }
  async ensureAvailable(ref: EnvironmentRef) {
    const client = this.client(ref);
    await client.info();
    return { client, release: async () => undefined };
  }
  async stop(_ref: EnvironmentRef) {
    /* Remote lifecycle releases this client's stateless HTTP session only. */
  }
  async restart(_ref: EnvironmentRef) {
    /* Remote service lifecycle remains under its remote management policy. */
  }
  async update(
    operationId: string,
    ref: EnvironmentRef,
    expectedRevision: string,
    targetVersion: string,
  ) {
    if (ref.configurationRevision !== expectedRevision)
      throw new Error("environment.configuration_revision_conflict");
    const accepted = await this.client(ref).update(
      operationId,
      targetVersion,
      expectedRevision,
    );
    return {
      operationId: accepted.operationId,
      environment: ref,
      kind: "update" as const,
      targetVersion: accepted.targetVersion,
      ...(accepted.previousVersion
        ? { previousVersion: accepted.previousVersion }
        : {}),
      phase: accepted.phase,
      startedAt: accepted.startedAt,
      updatedAt: accepted.updatedAt,
      ...(accepted.errorCode
        ? {
            safeError: {
              code: accepted.errorCode,
              message: "Remote Agent update did not complete.",
            },
          }
        : {}),
    };
  }
}
