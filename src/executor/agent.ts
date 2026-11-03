import { createServer, type Server } from "node:http";
import { isAbsolute, relative, resolve } from "node:path";
import { realpath, stat } from "node:fs/promises";
import type {
  AgentOptions,
  ExecutionIdentity,
  ExecutionReceipt,
  SubmitRequest,
  ToolContext,
  ToolDefinition,
} from "./contracts.js";
import { ExecutorLedger } from "./ledger.js";
import { builtInTools } from "./tools.js";
import type { ToolOutcome } from "../contracts/tool.js";
import { assertJsonObject, canonicalJson, parseJson } from "../codec/json.js";
import { counter } from "../codec/id.js";
import { assertTrustedSchema as assertSchema } from "../codec/schema.js";
import { executionIntentDigest } from "./codec.js";
import { sha256 } from "../codec/digest.js";
import {
  LeaseCoordinator,
  SqliteLeasePersistence,
} from "../environment/lease.js";
import type { LeaseKey } from "../environment/contracts.js";
import {
  processIdentityProof,
  terminateVerifiedProcess,
} from "./process-identity.js";
import { AgentUpdateCoordinator, type AgentUpdateAdapter } from "./update.js";
import { basename, extname } from "node:path";
import { open } from "node:fs/promises";
import { constants } from "node:fs";

export class ExecutorAgent {
  readonly ledger: ExecutorLedger;
  readonly tools = new Map<string, ToolDefinition>();
  readonly ready: Promise<void>;
  private readonly leases: LeaseCoordinator;
  private readonly updates?: AgentUpdateCoordinator;
  private leaseTimer: ReturnType<typeof setInterval>;
  private server?: Server;
  private aborters = new Map<string, AbortController>();
  private draining = false;
  private active = 0;
  private closed = false;
  private closePromise?: Promise<void>;
  private shutdownRequested = false;
  readonly options: AgentOptions;
  constructor(
    options: AgentOptions,
    tools: ToolDefinition[] = builtInTools(),
    updateAdapter?: AgentUpdateAdapter,
  ) {
    this.options = options;
    this.ledger = new ExecutorLedger(
      options.ledgerPath,
      options.installationId as
        `${string}-${string}-${string}-${string}-${string}` | undefined,
    );
    this.leases = new LeaseCoordinator(
      60_000,
      Date.now,
      new SqliteLeasePersistence(this.ledger.db),
    );
    if (updateAdapter)
      this.updates = new AgentUpdateCoordinator(this.ledger.db, updateAdapter, {
        acquire: (id) => this.ledger.fenceManagement(id, "update"),
        release: (id) => this.ledger.releaseManagement(id),
      });
    this.draining = this.ledger.isDraining();
    this.ledger.recoverPending();
    for (const t of tools) this.tools.set(t.name, t);
    this.ready = this.recoverRunning();
    this.leaseTimer = setInterval(() => {
      try {
        this.ledger.renewExecutionLeases();
        this.leases.prune();
      } catch {}
    }, 20_000);
    this.leaseTimer.unref();
  }
  handshake() {
    const pathFlavor = process.platform === "win32" ? "windows" : "posix";
    return {
      protocol: { name: "pico.executor", major: 1 },
      agentVersion: this.options.agentVersion ?? "0.1.0",
      authority: this.ledger.authority,
      bootId: this.ledger.bootId,
      recoveryRequired: this.ledger.isRecoveryRequired(),
      capabilities: [
        { name: "execution-ledger", version: 1 },
        { name: "output-byte-stream", version: 1 },
        {
          name: "process-tree-recovery",
          version: process.platform === "linux" ? 1 : 0,
        },
      ],
      toolCatalogRevision: "1",
      contentStoreId: `agent:${this.ledger.authority.executorInstallationId}`,
      defaultWorkspace: {
        workspaceId:
          this.options.workspaceId ??
          `workspace:${this.ledger.authority.executorInstallationId}`,
        rootPath: this.options.workspaceRoot,
        pathFlavor,
        filesystemMode: this.options.filesystemMode,
        configurationRevision: this.options.configurationRevision ?? "1",
      },
    };
  }
  private async recoverRunning() {
    let blocked = false;
    try {
      for (const row of this.ledger.runningAtRestart()) {
        const identity = JSON.parse(row.identity) as ExecutionIdentity;
        if (
          row.pid === null ||
          row.bootId === null ||
          row.startToken === null ||
          row.processGroupId === null
        ) {
          blocked = true;
          continue;
        }
        const expected = {
          pid: row.pid,
          bootId: row.bootId,
          startToken: row.startToken,
          processGroupId: row.processGroupId,
          state: "running",
        };
        try {
          const current = await processIdentityProof(expected.pid);
          if (
            current.bootId === expected.bootId &&
            current.startToken === expected.startToken &&
            current.processGroupId === expected.processGroupId
          )
            await terminateVerifiedProcess(expected);
          this.ledger.resolveRecovered(
            identity,
            "agent-recovery",
            `agent_restart:${this.ledger.bootId}`,
          );
        } catch (error) {
          if (
            error instanceof Error &&
            ["ENOENT", "ESRCH"].includes(
              (error as NodeJS.ErrnoException).code ?? "",
            )
          ) {
            this.ledger.resolveRecovered(
              identity,
              "agent-recovery",
              `process_gone:${this.ledger.bootId}`,
            );
          } else blocked = true;
        }
      }
    } catch {
      blocked = true;
    }
    this.ledger.setRecoveryRequired(blocked);
  }
  async validateWorkspace(work: SubmitRequest["workspace"]) {
    if (
      JSON.stringify(work.authority) !== JSON.stringify(this.ledger.authority)
    )
      throw new Error("executor.workspace_authority");
    if (work.filesystemMode !== this.options.filesystemMode)
      throw new Error("executor.filesystem_mode_mismatch");
    if (
      work.location.pathFlavor !==
      (process.platform === "win32" ? "windows" : "posix")
    )
      throw new Error("executor.path_flavor_mismatch");
    if (
      !work.workspaceId ||
      !work.configurationRevision ||
      !isAbsolute(work.location.rootPath)
    )
      throw new Error("executor.workspace_reference_invalid");
    const root = await realpath(work.location.rootPath),
      cwd = await realpath(resolve(root, work.relativeWorkingDirectory));
    if (!(await stat(root)).isDirectory() || !(await stat(cwd)).isDirectory())
      throw new Error("executor.workspace_not_directory");
    if (work.filesystemMode === "scoped") {
      const configured = await realpath(this.options.workspaceRoot),
        within = (base: string, target: string) => {
          const rel = relative(base, target);
          return (
            !isAbsolute(rel) &&
            rel !== ".." &&
            !rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)
          );
        };
      if (!within(configured, root) || !within(root, cwd))
        throw new Error("executor.workspace_escape");
    }
    return {
      ...work,
      location: { ...work.location, rootPath: root },
      relativeWorkingDirectory: relative(root, cwd) || ".",
    };
  }
  async readWorkspaceFile(work: SubmitRequest["workspace"], path: string) {
    await this.ready;
    if (typeof path !== "string" || !path || path.includes("\0"))
      throw new Error("executor.workspace_path_invalid");
    const normalized = path.replace(/\\/g, "/");
    if (
      normalized.startsWith("/") ||
      /^[A-Za-z]:/.test(normalized) ||
      normalized.split("/").some((part) => part === "..")
    )
      throw new Error("executor.workspace_path_escape");
    const checked = await this.validateWorkspace(work),
      root = await realpath(checked.location.rootPath),
      candidate = resolve(root, normalized),
      target = await realpath(candidate),
      rel = relative(root, target);
    if (
      isAbsolute(rel) ||
      rel === ".." ||
      rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)
    )
      throw new Error("executor.workspace_path_escape");
    const before = await stat(target);
    if (!before.isFile())
      throw new Error("executor.workspace_file_not_regular");
    if (before.size > 32 * 1024 * 1024)
      throw new Error("executor.workspace_file_too_large");
    const handle = await open(
      target,
      constants.O_RDONLY | constants.O_NONBLOCK,
    );
    try {
      const info = await handle.stat();
      if (!info.isFile())
        throw new Error("executor.workspace_file_not_regular");
      if (info.size > 32 * 1024 * 1024)
        throw new Error("executor.workspace_file_too_large");
      const data = Buffer.alloc(32 * 1024 * 1024 + 1);
      let length = 0;
      while (length < data.length) {
        const result = await handle.read(
          data,
          length,
          data.length - length,
          length,
        );
        if (result.bytesRead === 0) break;
        length += result.bytesRead;
        if (length > 32 * 1024 * 1024)
          throw new Error("executor.workspace_file_too_large");
      }
      const bytes = data.subarray(0, length),
        digest = sha256(bytes);
      const filename = basename(target),
        extension = extname(filename).toLowerCase(),
        mimeType =
          (
            {
              ".png": "image/png",
              ".jpg": "image/jpeg",
              ".jpeg": "image/jpeg",
              ".webp": "image/webp",
              ".txt": "text/plain",
              ".md": "text/markdown",
              ".json": "application/json",
              ".pdf": "application/pdf",
            } as Record<string, string>
          )[extension] ?? "application/octet-stream";
      this.ledger.auditWorkspaceRead(
        checked.workspaceId,
        filename,
        length,
        digest.value,
      );
      return {
        workspaceId: checked.workspaceId,
        filename,
        mimeType,
        byteLength: String(length),
        digest,
        base64: bytes.toString("base64"),
      };
    } finally {
      await handle.close();
    }
  }
  async submit(req: SubmitRequest) {
    await this.ready;
    if (this.ledger.isRecoveryRequired())
      throw new Error("executor.recovery_required");
    if (this.draining || this.ledger.isDraining())
      throw new Error("executor.draining");
    if (
      JSON.stringify(req.identity.authority) !==
      JSON.stringify(this.ledger.authority)
    )
      throw new Error("executor.wrong_authority");
    const tool = this.tools.get(req.tool);
    if (!tool) throw new Error("executor.tool_not_found");
    if (tool.schemaId !== req.schemaId)
      throw new Error("executor.schema_identity_mismatch");
    if (
      !req.operationId ||
      !Number.isSafeInteger(req.limits.startWithinMs) ||
      req.limits.startWithinMs < 1 ||
      !Number.isSafeInteger(req.limits.runWithinMs) ||
      req.limits.runWithinMs < 1
    )
      throw new Error("executor.invalid_limits");
    counter(req.limits.semanticResultMaxBytes);
    counter(req.limits.diagnosticOutputMaxBytes);
    if (
      BigInt(req.limits.semanticResultMaxBytes) < 1n ||
      BigInt(req.limits.diagnosticOutputMaxBytes) < 1n ||
      BigInt(req.limits.semanticResultMaxBytes) > 64n * 1024n * 1024n ||
      BigInt(req.limits.diagnosticOutputMaxBytes) > 16n * 1024n * 1024n
    )
      throw new Error("executor.invalid_limits");
    canonicalJson(req, {
      maxBytes: 8 * 1024 * 1024,
      maxDepth: 48,
      maxNodes: 100_000,
    });
    const args = assertJsonObject(req.actualArguments);
    assertSchema(tool.inputSchema, args);
    const { inputDigest: _digest, ...intent } = req;
    if (executionIntentDigest(intent).value !== req.inputDigest.value)
      throw new Error("executor.input_digest_mismatch");
    await this.validateWorkspace(req.workspace);
    const r = this.ledger.submit(req);
    this.dispatch(req.identity);
    return r;
  }
  async resume(
    identity: ExecutionIdentity,
    inputDigest: string,
    expectedRevision: string,
  ) {
    await this.ready;
    if (this.ledger.isRecoveryRequired())
      throw new Error("executor.recovery_required");
    const q = this.ledger.query(identity);
    if (
      !q ||
      q.receipt.inputDigest.value !== inputDigest ||
      q.receipt.receiptRevision !== expectedRevision
    )
      throw new Error("executor.resume_conflict");
    this.dispatch(identity);
    return this.ledger.query(identity)?.receipt;
  }
  private dispatch(identity: ExecutionIdentity) {
    const k = this.ledger.key(identity);
    if (this.aborters.has(k)) return;
    const claimed = this.ledger.claim(identity);
    if (!claimed) return;
    const controller = new AbortController();
    this.aborters.set(k, controller);
    this.active++;
    const req = claimed.request,
      def = this.tools.get(req.tool)!;
    const timeout = setTimeout(
      () => controller.abort("run_deadline"),
      req.limits.runWithinMs,
    );
    const context: ToolContext = {
      executionId: req.executionId,
      workspace: req.workspace,
      cwd: resolve(
        req.workspace.location.rootPath,
        req.workspace.relativeWorkingDirectory,
      ),
      signal: controller.signal,
      emit: (channel, bytes) => {
        try {
          this.ledger.addOutput(
            identity,
            channel,
            bytes,
            Number(req.limits.diagnosticOutputMaxBytes),
          );
        } catch {
          controller.abort("output_limit");
        }
      },
      registerProcess: async (pid) =>
        this.ledger.registerProcess(identity, await processIdentityProof(pid)),
    };
    const run = Promise.resolve()
      .then(() => def.run(context, req.actualArguments))
      .catch((e): ToolOutcome => ({
        status: "failed",
        error: {
          category: "internal",
          code: "executor.tool_error",
          message: e instanceof Error ? e.message : String(e),
        },
        effectCertainty: "unknown",
      }));
    run
      .then((out) => {
        clearTimeout(timeout);
        const q = this.ledger.query(identity)?.receipt;
        if (q?.status === "running" && controller.signal.aborted) {
          const why = String(controller.signal.reason ?? "cancelled");
          out =
            out.status === "completed"
              ? {
                  status: "interrupted",
                  reason: why,
                  effectCertainty: "partial",
                  partialResult: out.result,
                }
              : {
                  status: "interrupted",
                  reason: why,
                  effectCertainty: "partial",
                };
        }
        if (
          Buffer.byteLength(JSON.stringify(out)) >
          Number(req.limits.semanticResultMaxBytes)
        )
          out = {
            status: "failed",
            error: {
              category: "quota",
              code: "executor.semantic_result_limit",
              message: "Semantic result exceeded its byte budget",
            },
            effectCertainty: out.effectCertainty,
          };
        this.ledger.settle(identity, out, req.operationId);
        this.aborters.delete(k);
        this.active--;
        this.pump();
      })
      .catch(() => {
        clearTimeout(timeout);
        this.aborters.delete(k);
        this.active--;
        this.pump();
      });
  }
  private pump() {
    if (this.closed) return;
    for (const row of this.ledger.listPending()) {
      try {
        this.dispatch(JSON.parse(row.request).identity);
      } catch {
        break;
      }
    }
  }
  query(identity: ExecutionIdentity) {
    return this.ledger.query(identity);
  }
  async resolveRecovery(
    operationId: string,
    identity: ExecutionIdentity,
    reason: string,
    confirmNoProcess: boolean,
  ) {
    await this.ready;
    if (!operationId || !reason || !confirmNoProcess)
      throw new Error("executor.recovery_confirmation_required");
    const proof = this.ledger.processProof(identity);
    if (proof) {
      try {
        const current = await processIdentityProof(proof.pid);
        if (
          current.bootId === proof.bootId &&
          current.startToken === proof.startToken &&
          current.processGroupId === proof.processGroupId
        )
          await terminateVerifiedProcess(proof);
      } catch (error) {
        if (
          !["ENOENT", "ESRCH"].includes(
            (error as NodeJS.ErrnoException).code ?? "",
          )
        )
          throw error;
      }
    }
    const receipt = this.ledger.resolveRecovered(identity, operationId, reason);
    return receipt;
  }
  cancel(identity: ExecutionIdentity, inputDigest: string, reason?: string) {
    const k = this.ledger.key(identity);
    this.aborters.get(k)?.abort(reason ?? "cancelled");
    return this.ledger.cancel(identity, inputDigest, reason);
  }
  async requestShutdown(operationId: string) {
    await this.ready;
    return this.ledger.authorizeShutdown(operationId);
  }
  async listen(
    host = this.options.host ?? "127.0.0.1",
    port = this.options.port ?? 0,
  ) {
    if (this.server) throw new Error("executor.already_listening");
    await this.ready;
    if (
      !this.options.token &&
      !["127.0.0.1", "::1", "localhost"].includes(host)
    )
      throw new Error("executor.remote_auth_required");
    this.server = createServer(async (req, res) => {
      try {
        if (
          this.options.token &&
          req.headers.authorization !== `Bearer ${this.options.token}`
        ) {
          res.writeHead(401).end();
          return;
        }
        const url = new URL(
            req.url ?? "/",
            `http://${req.headers.host ?? "localhost"}`,
          ),
          path = url.pathname;
        const send = (v: unknown, status = 200) => {
          const b = Buffer.from(JSON.stringify(v));
          res.writeHead(status, {
            "content-type": "application/json",
            "content-length": b.length,
          });
          res.end(b);
        };
        if (req.method === "GET" && path === "/info") {
          await this.ready;
          send(this.handshake());
          return;
        }
        if (req.method === "GET" && path === "/capabilities") {
          await this.ready;
          send(this.handshake().capabilities);
          return;
        }
        if (req.method === "POST" && path === "/producer/register") {
          const b = await body(req);
          send(
            this.ledger.openProducer(
              String(b.operationId),
              b.runtimeAuthority,
              b.previousFenceReceipt,
            ),
          );
          return;
        }
        if (req.method === "POST" && path === "/producer/fence") {
          const b = await body(req);
          send(
            this.ledger.fenceProducer(
              String(b.operationId),
              String(b.producerSlot),
              String(b.producerEpoch),
              b.newRuntimeAuthority,
              String(b.reason),
            ),
          );
          return;
        }
        if (req.method === "POST" && path === "/producer/retire") {
          const b = await body(req);
          send(
            this.ledger.retireProducer(
              String(b.operationId),
              String(b.producerSlot),
              String(b.producerEpoch),
            ),
          );
          return;
        }
        if (req.method === "POST" && path === "/workspace/validate") {
          send(await this.validateWorkspace((await body(req)) as any));
          return;
        }
        if (req.method === "POST" && path === "/workspace/read-file") {
          await this.ready;
          const b = await body(req);
          send(await this.readWorkspaceFile(b.workspace, String(b.path ?? "")));
          return;
        }
        if (req.method === "POST" && path === "/submit") {
          send(await this.submit((await body(req)) as any), 202);
          return;
        }
        if (req.method === "POST" && path === "/resume") {
          const b = await body(req);
          if (!b.operationId) throw new Error("executor.operation_id_required");
          send(
            await this.resume(b.identity, b.inputDigest, b.expectedRevision),
          );
          return;
        }
        if (req.method === "POST" && path === "/recovery/resolve") {
          const b = await body(req);
          send(
            await this.resolveRecovery(
              String(b.operationId),
              b.identity,
              String(b.reason),
              b.confirmNoProcess === true,
            ),
          );
          return;
        }
        if (req.method === "POST" && path === "/cancel") {
          const b = await body(req);
          if (!b.operationId) throw new Error("executor.operation_id_required");
          send(this.cancel(b.identity, b.inputDigest, b.reason));
          return;
        }
        if (req.method === "GET" && path === "/query") {
          await this.ready;
          const identity = JSON.parse(
            url.searchParams.get("identity") ?? "null",
          );
          const reply = this.ledger.queryResult(identity);
          send(
            reply,
            reply.kind === "found" ? 200 : reply.kind === "expired" ? 410 : 404,
          );
          return;
        }
        if (req.method === "GET" && path === "/read-output") {
          await this.ready;
          const identity = JSON.parse(
              url.searchParams.get("identity") ?? "null",
            ),
            stream = url.searchParams.get("stream") ?? "stdout";
          send(
            this.ledger.readOutput(
              identity,
              stream,
              Number(url.searchParams.get("offset") ?? 0),
              Number(url.searchParams.get("limit") ?? 65536),
            ),
          );
          return;
        }
        if (req.method === "POST" && path === "/acknowledge") {
          const b = await body(req);
          if (!b.operationId) throw new Error("executor.operation_id_required");
          send(this.ledger.acknowledge(b.identity, b.terminal));
          return;
        }
        if (req.method === "POST" && path === "/lease") {
          const b = await body(req);
          if (b.action === "acquire") {
            const key = b.key as LeaseKey;
            if (!key || !["viewer", "plugin"].includes(key.source))
              throw new Error("executor.lease_invalid");
            send(this.leases.acquire(key));
            return;
          }
          if (b.action === "renew") {
            const key = b.key as LeaseKey;
            if (key?.source === "execution")
              throw new Error("executor.lease_source_forbidden");
            send(
              this.leases.renew(
                key,
                String(b.generation),
                String(b.renewalSeq),
              ),
            );
            return;
          }
          if (b.action === "release") {
            const key = b.key as LeaseKey;
            if (key?.source === "execution")
              throw new Error("executor.lease_source_forbidden");
            send(
              this.leases.release(
                key,
                String(b.generation),
                String(b.renewalSeq),
              ),
            );
            return;
          }
          if (b.action === "observe") {
            send(
              this.leases.observe(b.key as LeaseKey) ?? { kind: "not_found" },
            );
            return;
          }
          if (b.action === "drain") {
            const result = this.ledger.fenceManagement(
              String(b.operationId ?? ""),
              b.reason === "idle"
                ? "idle"
                : b.reason === "update"
                  ? "update"
                  : b.reason === "restart"
                    ? "restart"
                    : b.reason === "stop"
                      ? "stop"
                      : "management",
            );
            this.draining = true;
            send(result);
            return;
          }
          if (b.action === "resume") {
            const result = this.ledger.releaseManagement(
              String(b.operationId ?? ""),
            );
            this.draining = this.ledger.isDraining();
            send(result);
            return;
          }
          if (b.action === "shutdown") {
            const result = await this.requestShutdown(
              String(b.operationId ?? ""),
            );
            send(result, 202);
            if (!this.shutdownRequested) {
              this.shutdownRequested = true;
              setTimeout(() => {
                void this.close().finally(() => this.options.onShutdown?.());
              }, 25).unref();
            }
            return;
          }
          const activeLeases = this.leases.active();
          send({
            active: this.active,
            inFlight: this.ledger.inFlightCount(),
            draining: this.ledger.isDraining(),
            managementOperationId: this.ledger.managementOperationId(),
            managementReason: this.ledger.managementReason(),
            totalActiveLeases: activeLeases.length,
            leases: activeLeases,
            environmentLeases: this.leases.active(String(b.environmentId)),
          });
          return;
        }
        if (req.method === "POST" && path === "/update") {
          await this.ready;
          if (!this.updates) throw new Error("executor.update_unavailable");
          const b = await body(req);
          const result = await this.updates.execute(
            String(b.operationId ?? ""),
            String(b.targetVersion ?? ""),
            String(b.expectedRevision ?? ""),
          );
          this.draining = this.ledger.isDraining();
          send(result);
          return;
        }
        if (req.method === "GET" && path === "/update") {
          await this.ready;
          if (!this.updates) throw new Error("executor.update_unavailable");
          const operationId = url.searchParams.get("operationId");
          send(
            operationId
              ? (this.updates.get(operationId) ?? { kind: "not_found" })
              : this.updates.list(),
          );
          return;
        }
        res.writeHead(404).end();
      } catch (e) {
        const raw = e instanceof Error ? e.message : "executor.internal",
          code = raw.split(":")[0]!,
          status = code.includes("not_found")
            ? 404
            : code.includes("conflict") ||
                code.includes("sequence_gap") ||
                code.includes("fenced") ||
                code.includes("authority")
              ? 409
              : code.includes("limit") || code.includes("too_large")
                ? 413
                : code.includes("busy") || code.includes("draining")
                  ? 503
                  : code.includes("unsupported")
                    ? 501
                    : code.includes("unavailable")
                      ? 503
                      : 400,
          category =
            status === 409
              ? "conflict"
              : status === 404
                ? "not_found"
                : status === 413
                  ? "quota"
                  : status === 503
                    ? code.includes("unavailable")
                      ? "unavailable"
                      : "busy"
                    : status === 501
                      ? "unsupported"
                      : "validation";
        res
          .writeHead(status, { "content-type": "application/json" })
          .end(JSON.stringify({ category, code, message: code }));
      }
    });
    await new Promise<void>((ok, fail) =>
      this.server!.once("error", fail).listen(port, host, ok),
    );
    const addr = this.server.address();
    return typeof addr === "object" && addr ? { host, port: addr.port } : null;
  }
  async close() {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.closePromise = (async () => {
      clearInterval(this.leaseTimer);
      for (const c of this.aborters.values()) c.abort("agent_shutdown");
      if (this.server)
        await new Promise<void>((r) => this.server!.close(() => r()));
      while (this.active > 0) await new Promise((r) => setTimeout(r, 25));
      this.ledger.close();
    })();
    return this.closePromise;
  }
}
async function body(req: import("node:http").IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let n = 0;
  for await (const chunk of req) {
    n += chunk.length;
    if (n > 8 * 1024 * 1024) throw new Error("executor.request_too_large");
    chunks.push(Buffer.from(chunk));
  }
  return assertJsonObject(
    parseJson(Buffer.concat(chunks).toString("utf8"), {
      maxBytes: 8 * 1024 * 1024,
      maxDepth: 48,
      maxNodes: 100_000,
    }),
  );
}
