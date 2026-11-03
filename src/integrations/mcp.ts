import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable } from "node:stream";
import { isIP } from "node:net";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type {
  CommandContext,
  JsonObject,
  JsonValue,
  Revision,
} from "../contracts/common.js";
import type { Persistence, OwnerRepository } from "../contracts/persistence.js";
import type { ToolDescriptor } from "../contracts/tool.js";
import type { McpPort } from "../plugins/contracts.js";
import type { McpServicePort } from "../server/contracts.js";
import { digestJson } from "../codec/digest.js";
import { commandIntentDigest } from "../codec/intent.js";
import { DomainError, asContractError } from "../codec/errors.js";
import { validateSchemaIsolated } from "../codec/schema.js";

export interface IntegrationSecrets {
  put(key: string, value: string): { ref: string; revision: string };
  resolve(
    ref: string,
    revision?: string,
  ): Promise<{ value: string; revision: string } | undefined>;
  replace?(
    ref: string,
    expectedRevision: string,
    value: string,
  ): { ref: string; revision: string } | undefined;
  remove(ref: string): void;
}
export type McpConfig = {
  id: string;
  name: string;
  transport: "stdio" | "streamable-http";
  autoStart: boolean;
  desiredRunning?: boolean;
  visibleByDefault: boolean;
  configRevision: Revision;
  command?: string;
  args?: string[];
  cwd?: string;
  envKeys?: string[];
  envRef?: string;
  envRevision?: string;
  url?: string;
  privateNetworkConfirmed?: boolean;
  credentialRef?: string;
  credentialRevision?: string;
  executionFingerprint?: string;
  catalogRevision: Revision;
  tools: Array<{ name: string; description: string; inputSchema: JsonObject }>;
  status: "stopped" | "starting" | "ready" | "failed" | "stopping";
  lastError: string | null;
};
export interface McpTransportFactory {
  connect(
    config: McpConfig,
    token?: string,
    resolvedAddress?: { address: string; family: 4 | 6 },
    env?: Record<string, string>,
  ): Promise<{
    client: Client;
    close(): Promise<void>;
    onStderr?: (listener: (chunk: Uint8Array) => void) => () => void;
  }>;
}
export interface McpOptions {
  persistence: Persistence;
  secrets: IntegrationSecrets;
  dispatcher: {
    register(descriptor: ToolDescriptor, visible?: boolean): () => void;
  };
  transportFactory?: McpTransportFactory;
  maxConnections?: number;
  maxConcurrentCalls?: number;
  idleConnectionMs?: number;
}
type Active = {
  serverId: string;
  client: Client;
  close(): Promise<void>;
  generation: number;
  calls: Set<Promise<unknown>>;
  stderr: string;
  closing: boolean;
  idleTimer?: ReturnType<typeof setTimeout>;
};
type ResourceEntry = { expiresAt: number; value: unknown };
const owner = {
  moduleId: "integrations",
  entityType: "mcp-server",
  entityId: "default",
} as const;
const text = (v: unknown, max: number) =>
  typeof v === "string" && v.trim().length > 0 && v.length <= max
    ? v.trim()
    : undefined;
const safeError = (error: unknown) => {
  const e = asContractError(error);
  return `${e.code}: ${e.message}`.slice(0, 500);
};
async function schema(input: unknown): Promise<JsonObject> {
  if (input === undefined) return { type: "object", properties: {} };
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new DomainError(
      "validation",
      "mcp.schema_invalid",
      "MCP tool input schema must be a JSON Schema object.",
    );
  const cloned = structuredClone(input) as JsonObject;
  await validateSchemaIsolated(cloned, {});
  return cloned;
}
function exposedToolName(serverId: string, name: string): string {
  const readable =
    name
      .replace(/[^A-Za-z0-9_-]/g, "_")
      .replace(/_+/g, "_")
      .slice(0, 24) || "tool";
  const serverKey = digestJson(serverId).value.slice(0, 10),
    toolKey = digestJson({ serverId, name }).value.slice(0, 10);
  return `mcp_${serverKey}_${readable}_${toolKey}`.slice(0, 64);
}
function privateAddress(address: string) {
  const a = address.toLowerCase().replace(/^\[|\]$/g, "");
  if (a.startsWith("::ffff:")) return privateAddress(a.slice(7));
  if (isIP(a) === 4) {
    const [x, y] = a.split(".").map(Number);
    return (
      x === 0 ||
      x === 10 ||
      x === 127 ||
      x! >= 224 ||
      (x === 169 && y === 254) ||
      (x === 172 && y! >= 16 && y! <= 31) ||
      (x === 192 && (a.startsWith("192.168.") || a.startsWith("192.0.0."))) ||
      (x === 100 && y! >= 64 && y! <= 127) ||
      (x === 198 && (y === 18 || y === 19 || y === 51)) ||
      (x === 203 && y === 0)
    );
  }
  return (
    a === "::" ||
    a === "::1" ||
    a.startsWith("fc") ||
    a.startsWith("fd") ||
    /^fe[89ab]/.test(a) ||
    a.startsWith("ff") ||
    a.startsWith("2001:db8:") ||
    a.startsWith("2001:10:")
  );
}
function fingerprint(
  c: McpConfig & { env?: Record<string, string> },
  exe: string,
) {
  return digestJson({
    command: c.command,
    args: c.args ?? [],
    cwd: c.cwd ?? "",
    env: c.env ?? {},
    executable: exe,
  }).value;
}

export class McpManager implements McpPort, McpServicePort {
  private readonly repo: OwnerRepository;
  private readonly active = new Map<string, Active>();
  private readonly generations = new Map<string, number>();
  private readonly connecting = new Map<string, Promise<void>>();
  private readonly toolRegistrations = new Map<string, Array<() => void>>();
  private readonly resourceCache = new Map<string, ResourceEntry>();
  private readonly observers = new Map<string, Set<(view: unknown) => void>>();
  private closed = false;
  constructor(private readonly options: McpOptions) {
    this.repo = options.persistence.owner("integration-mcp");
    for (const row of this.repo.list<McpConfig>("server/")) {
      if (row.value.status !== "stopped")
        this.setState(row.value.id, "stopped", null);
      if (row.value.desiredRunning === true) this.registerTools(row.value);
    }
  }
  list(): unknown[] {
    return this.repo.list<McpConfig>("server/").map((r) => this.view(r.value));
  }
  secretReferences(): string[] {
    const refs = new Set<string>();
    for (const row of this.repo.list<McpConfig>("server/")) {
      if (row.value.credentialRef) refs.add(row.value.credentialRef);
      if (row.value.envRef) refs.add(row.value.envRef);
    }
    return [...refs].sort();
  }
  async create(ctx: CommandContext, input: JsonObject): Promise<unknown> {
    return this.mutate(ctx, "create", undefined, input);
  }
  async update(
    ctx: CommandContext,
    id: string,
    input: JsonObject,
  ): Promise<unknown> {
    return this.mutate(ctx, "update", id, input);
  }
  async remove(ctx: CommandContext, id: string): Promise<unknown> {
    const intent = { kind: "remove", id },
      replay = this.replayCommand(ctx, intent);
    if (replay.found) return replay.value;
    this.setDesiredRunning(id, false);
    await this.stopInternal(id);
    const before = this.get(id);
    const result = await this.command(ctx, intent, () => {
      const row = this.get(id);
      if (!row)
        throw new DomainError(
          "not_found",
          "mcp.server_not_found",
          "MCP server was not found.",
        );
      this.repo.delete(`server/${id}`, row.revision);
      this.audit(ctx, "mcp.server.deleted", id, {});
      return { ok: true };
    });
    if (before?.value.credentialRef)
      this.options.secrets.remove(before.value.credentialRef);
    if (before?.value.envRef) this.options.secrets.remove(before.value.envRef);
    return result;
  }
  async start(
    ctx: CommandContext,
    id: string,
    input: JsonObject,
  ): Promise<unknown> {
    const key = `action/start/${encodeURIComponent(ctx.operationId)}`;
    const digest = commandIntentDigest(
      ctx,
      {
        kind: "start",
        serverId: id,
        confirmation: input.confirmExecutionFingerprint ?? null,
      },
      this.options.persistence.authority,
    ).value;
    const existing = this.repo.get<{
      digest: string;
      status: "accepted" | "unknown" | "committed";
      value?: unknown;
    }>(key);
    if (existing) {
      if (existing.value.digest !== digest)
        throw new DomainError(
          "conflict",
          "operation.intent_conflict",
          "Operation ID was used for another request.",
        );
      if (existing.value.status === "committed")
        return {
          kind: "committed",
          operation: {
            owner: {
              moduleId: "integrations",
              entityType: "operation",
              entityId: ctx.operationId,
            },
            operationId: ctx.operationId,
          },
          value: existing.value.value,
          duplicate: true,
        };
      return {
        kind: "accepted",
        operation: {
          owner: {
            moduleId: "integrations",
            entityType: "operation",
            entityId: ctx.operationId,
          },
          operationId: ctx.operationId,
        },
        duplicate: true,
      };
    }
    const current = this.get(id);
    if (!current)
      throw new DomainError(
        "not_found",
        "mcp.server_not_found",
        "MCP server was not found.",
      );
    if (current.value.transport === "stdio") {
      const exe = await this.executable(current.value.command!);
      let env: Record<string, string> = {};
      if (current.value.envRef) {
        const stored = await this.options.secrets.resolve(
          current.value.envRef,
          current.value.envRevision,
        );
        if (!stored)
          throw new DomainError(
            "unavailable",
            "mcp.environment_unavailable",
            "Configured local environment is unavailable.",
          );
        env = JSON.parse(stored.value) as Record<string, string>;
      }
      const expected = fingerprint({ ...current.value, env }, exe);
      if (
        !current.value.executionFingerprint ||
        input.confirmExecutionFingerprint !==
          current.value.executionFingerprint ||
        current.value.executionFingerprint !== expected
      )
        throw new DomainError(
          "forbidden",
          "mcp.execution_confirmation_required",
          "Review and confirm this exact local command before starting it.",
        );
    }
    const prior = this.options.persistence.transaction(() => {
      const found = this.repo.get<{
        digest: string;
        status: "accepted" | "unknown" | "committed";
        value?: unknown;
      }>(key);
      if (found) {
        if (found.value.digest !== digest)
          throw new DomainError(
            "conflict",
            "operation.intent_conflict",
            "Operation ID was used for another request.",
          );
        return found.value;
      }
      this.repo.put(
        key,
        {
          digest,
          status: "accepted",
          configRevision: current.value.configRevision,
        },
        null,
      );
      this.options.persistence.audit.record({
        owner: { ...owner, entityId: id },
        eventType: "mcp.server.start.accepted",
        operationId: ctx.operationId,
        actor: ctx.actor,
        summary: {
          transport: current.value.transport,
          configRevision: current.value.configRevision,
        },
        usageClass: "control",
      });
      return undefined;
    });
    if (prior) {
      if (prior.status === "committed")
        return {
          kind: "committed",
          operation: {
            owner: {
              moduleId: "integrations",
              entityType: "operation",
              entityId: ctx.operationId,
            },
            operationId: ctx.operationId,
          },
          value: prior.value,
          duplicate: true,
        };
      return {
        kind: "accepted",
        operation: {
          owner: {
            moduleId: "integrations",
            entityType: "operation",
            entityId: ctx.operationId,
          },
          operationId: ctx.operationId,
        },
        duplicate: true,
      };
    }
    this.setDesiredRunning(id, true);
    try {
      await this.connectServer(this.get(id)!.value);
      const value = { server: this.view(this.get(id)!.value) };
      this.options.persistence.transaction(() => {
        const op = this.repo.get<{
          digest: string;
          status: "accepted" | "unknown" | "committed";
          value?: unknown;
        }>(key);
        if (op)
          this.repo.put(
            key,
            { ...op.value, status: "committed", value },
            op.revision,
          );
        this.options.persistence.audit.record({
          owner: { ...owner, entityId: id },
          eventType: "mcp.server.start.committed",
          operationId: ctx.operationId,
          actor: ctx.actor,
          summary: { transport: current.value.transport },
          usageClass: "control",
        });
      });
      return value;
    } catch (error) {
      this.options.persistence.transaction(() => {
        const op = this.repo.get<{
          digest: string;
          status: "accepted" | "unknown" | "committed";
          errorCode?: string;
        }>(key);
        if (op)
          this.repo.put(
            key,
            {
              ...op.value,
              status: "unknown",
              errorCode: asContractError(error).code,
            },
            op.revision,
          );
        this.options.persistence.audit.record({
          owner: { ...owner, entityId: id },
          eventType: "mcp.server.start.unknown",
          operationId: ctx.operationId,
          actor: ctx.actor,
          summary: { code: asContractError(error).code },
          usageClass: "control",
        });
      });
      throw error;
    }
  }
  async stop(ctx: CommandContext, id: string): Promise<unknown> {
    const intent = { kind: "stop", id },
      replay = this.replayCommand(ctx, intent);
    if (replay.found) return replay.value;
    this.setDesiredRunning(id, false);
    await this.stopInternal(id);
    const row = this.get(id);
    if (row)
      return this.command(ctx, intent, () => {
        this.audit(ctx, "mcp.server.stopped", id, {});
        return { server: this.view(this.get(id)!.value) };
      });
    return this.command(ctx, intent, () => ({ server: null }));
  }
  async setVisibility(
    ctx: CommandContext,
    id: string,
    input: JsonObject,
  ): Promise<unknown> {
    return this.command(ctx, { kind: "visibility", id, input }, () => {
      const row = this.get(id);
      if (!row)
        throw new DomainError(
          "not_found",
          "mcp.server_not_found",
          "MCP server was not found.",
        );
      if (typeof input.visibleByDefault !== "boolean")
        throw new DomainError(
          "validation",
          "mcp.visibility_invalid",
          "visibleByDefault must be boolean.",
        );
      const next = { ...row.value, visibleByDefault: input.visibleByDefault };
      this.repo.put(`server/${id}`, next, row.revision);
      this.refreshTools(next);
      this.audit(ctx, "mcp.server.visibility_changed", id, {
        visibleByDefault: next.visibleByDefault,
      });
      return { server: this.view(next) };
    });
  }
  async connect(input: JsonObject): Promise<unknown> {
    const id = text(input.serverId, 128);
    if (!id)
      throw new DomainError(
        "validation",
        "mcp.server_id_required",
        "Server ID is required.",
      );
    const ctx: CommandContext = {
      operationId: `mcp-connect:${id}`,
      actor: { kind: "user", principalId: "local-user" },
      receiverAuthority: this.options.persistence.authority,
      requiredContract: { name: "pico.mcp", major: 1 },
    };
    return this.start(ctx, id, input);
  }
  async disconnect(id: string): Promise<void> {
    this.setDesiredRunning(id, false);
    await this.stopInternal(id);
  }
  async call(
    serverId: string,
    tool: string,
    args: JsonObject,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const row = this.get(serverId);
    if (!row)
      throw new DomainError(
        "not_found",
        "mcp.server_not_found",
        "MCP server was not found.",
      );
    const active = await this.ensureConnected(serverId);
    return this.performCall(serverId, tool, args, undefined, signal, active);
  }
  private async performCall(
    serverId: string,
    tool: string,
    args: JsonObject,
    revision: string | undefined,
    signal?: AbortSignal,
    ensuredActive?: Active,
  ): Promise<unknown> {
    const active = ensuredActive ?? this.active.get(serverId),
      row = this.get(serverId);
    if (!active || !row || active.closing)
      throw new DomainError(
        "unavailable",
        "mcp.not_ready",
        "MCP server is not connected.",
      );
    if (
      revision !== undefined &&
      (row.value.catalogRevision !== revision ||
        active.generation !== this.generations.get(serverId))
    )
      throw new DomainError(
        "conflict",
        "mcp.frozen_target_unavailable",
        "Frozen MCP target is no longer available at its catalog revision.",
      );
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const descriptor = row.value.tools.find((t) => t.name === tool);
    if (!descriptor)
      throw new DomainError(
        "not_found",
        "mcp.tool_not_found",
        "MCP tool is no longer in the published catalog.",
      );
    if (active.calls.size >= (this.options.maxConcurrentCalls ?? 16))
      throw new DomainError(
        "busy",
        "mcp.call_capacity",
        "MCP call capacity is full.",
      );
    if (active.idleTimer) clearTimeout(active.idleTimer);
    delete active.idleTimer;
    let releaseHold!: () => void;
    const hold = new Promise<void>((resolve) => (releaseHold = resolve));
    active.calls.add(hold);
    try {
      const validation = await validateSchemaIsolated(
        descriptor.inputSchema,
        args,
        { ...(signal ? { signal } : {}), timeoutMs: 250 },
      );
      if (!validation.valid)
        throw new DomainError(
          "validation",
          "mcp.arguments_invalid",
          "MCP tool arguments do not match the published schema.",
        );
      if (
        this.active.get(serverId) !== active ||
        this.get(serverId)?.value.catalogRevision !==
          row.value.catalogRevision ||
        (revision !== undefined &&
          this.get(serverId)?.value.catalogRevision !== revision)
      )
        throw new DomainError(
          "conflict",
          "mcp.frozen_target_unavailable",
          "Frozen MCP target changed while validating arguments.",
        );
      const generation = active.generation;
      const task = active.client.callTool(
        { name: tool, arguments: args },
        { timeout: 60_000, signal: signal ?? AbortSignal.timeout(60_000) },
      );
      const result = await this.trackRequest(active, task);
      if (
        this.active.get(serverId) !== active ||
        generation !== active.generation
      )
        throw new DomainError(
          "unavailable",
          "mcp.connection_changed",
          "MCP connection changed while the call was running.",
        );
      return boundedResult(result, 1_000_000);
    } catch (error) {
      throw new DomainError(
        "unavailable",
        "mcp.call_unobserved",
        `MCP call outcome was not observed: ${safeError(error)}`,
      );
    } finally {
      releaseHold();
      active.calls.delete(hold);
      if (
        this.active.get(serverId) === active &&
        !active.closing &&
        active.calls.size === 0
      )
        this.scheduleIdleClose(active);
    }
  }
  async callFrozen(
    serverId: string,
    tool: string,
    args: JsonObject,
    revision: string,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const row = this.get(serverId);
    if (
      !row ||
      row.value.desiredRunning !== true ||
      row.value.catalogRevision !== revision ||
      !row.value.tools.some((t) => t.name === tool)
    )
      throw new DomainError(
        "conflict",
        "mcp.frozen_target_unavailable",
        "Frozen MCP target is no longer available at its catalog revision.",
      );
    const active = await this.ensureConnected(serverId, revision);
    return this.performCall(serverId, tool, args, revision, signal, active);
  }
  async listResources(serverId: string): Promise<unknown> {
    const active = await this.ensureConnected(serverId);
    const result = await this.trackRequest(
      active,
      active.client.listResources({}, { timeout: 15_000 }),
    );
    return boundedResult(result, 256_000);
  }
  async readResource(serverId: string, uri: string): Promise<unknown> {
    if (typeof uri !== "string" || uri.length > 4096)
      throw new DomainError(
        "validation",
        "mcp.resource_uri_invalid",
        "MCP resource URI is invalid.",
      );
    const key = `${serverId}\u0000${uri}`,
      cached = this.resourceCache.get(key);
    if (cached && cached.expiresAt > Date.now())
      return structuredClone(cached.value);
    this.resourceCache.delete(key);
    const active = await this.ensureConnected(serverId);
    const result = boundedResult(
      await this.trackRequest(
        active,
        active.client.readResource({ uri }, { timeout: 15_000 }),
      ),
      1_000_000,
    );
    this.resourceCache.set(key, {
      expiresAt: Date.now() + 30_000,
      value: result,
    });
    while (this.resourceCache.size > 64) {
      const oldest = [...this.resourceCache.entries()].sort(
        (a, b) => a[1].expiresAt - b[1].expiresAt,
      )[0];
      if (!oldest) break;
      this.resourceCache.delete(oldest[0]);
    }
    return structuredClone(result);
  }
  releaseResource(serverId: string, uri: string): void {
    this.resourceCache.delete(`${serverId}\u0000${uri}`);
  }
  async close(): Promise<void> {
    this.closed = true;
    await Promise.all(
      [...this.active.keys()].map((id) => this.stopInternal(id)),
    );
    for (const id of [...this.toolRegistrations.keys()])
      this.unregisterTools(id);
  }
  private async ensureConnected(
    id: string,
    frozenRevision?: string,
  ): Promise<Active> {
    let row = this.get(id);
    if (!row || row.value.desiredRunning !== true)
      throw new DomainError(
        "unavailable",
        "mcp.not_ready",
        "MCP server is stopped.",
      );
    if (
      frozenRevision !== undefined &&
      row.value.catalogRevision !== frozenRevision
    )
      throw new DomainError(
        "conflict",
        "mcp.frozen_target_unavailable",
        "Frozen MCP target is no longer available at its catalog revision.",
      );
    let active = this.active.get(id);
    if (active && !active.closing) return active;
    await this.connectServer(row.value);
    row = this.get(id);
    active = this.active.get(id);
    if (
      !row ||
      row.value.desiredRunning !== true ||
      (frozenRevision !== undefined &&
        row.value.catalogRevision !== frozenRevision) ||
      !active ||
      active.closing
    )
      throw new DomainError(
        "conflict",
        "mcp.frozen_target_unavailable",
        "Frozen MCP target changed while reconnecting.",
      );
    return active;
  }
  private trackRequest<T>(active: Active, task: Promise<T>): Promise<T> {
    if (active.idleTimer) clearTimeout(active.idleTimer);
    delete active.idleTimer;
    active.calls.add(task);
    return task.finally(() => {
      active.calls.delete(task);
      if (
        this.active.get(active.serverId) === active &&
        !active.closing &&
        active.calls.size === 0
      )
        this.scheduleIdleClose(active);
    });
  }
  private scheduleIdleClose(active: Active) {
    if (active.idleTimer) clearTimeout(active.idleTimer);
    const timeout = Math.max(1, this.options.idleConnectionMs ?? 60_000);
    active.idleTimer = setTimeout(() => {
      delete active.idleTimer;
      if (
        this.active.get(active.serverId) === active &&
        !active.closing &&
        active.calls.size === 0
      )
        void this.releaseIdleConnection(active);
    }, timeout);
    active.idleTimer.unref?.();
  }
  private async releaseIdleConnection(active: Active) {
    if (
      this.active.get(active.serverId) !== active ||
      active.closing ||
      active.calls.size > 0
    )
      return;
    active.closing = true;
    this.active.delete(active.serverId);
    await active.close().catch(() => {});
    this.options.persistence.audit.record({
      owner: { ...owner, entityId: active.serverId },
      eventType: "mcp.server.idle_disconnected",
      summary: { generation: active.generation },
      usageClass: "control",
    });
    this.publish(active.serverId);
  }
  private setDesiredRunning(id: string, desiredRunning: boolean) {
    const row = this.get(id);
    if (!row || row.value.desiredRunning === desiredRunning) return;
    this.repo.put(
      `server/${id}`,
      { ...row.value, desiredRunning },
      row.revision,
    );
  }
  status(): unknown {
    return { servers: this.list(), activeConnections: this.active.size };
  }
  private async mutate(
    ctx: CommandContext,
    kind: string,
    id: string | undefined,
    input: JsonObject,
  ): Promise<unknown> {
    const bearer = text(input.bearerToken, 8192);
    if (input.bearerToken !== undefined && !bearer)
      throw new DomainError(
        "validation",
        "mcp.bearer_invalid",
        "Bearer credential is invalid.",
      );
    const intentInput = bearer
      ? { ...input, bearerToken: digestJson(bearer) }
      : input;
    const intent = { kind, ...(id ? { id } : {}), input: intentInput },
      replay = this.replayCommand(ctx, intent);
    if (replay.found) return replay.value;
    const config = this.parse(input, id);
    if (config.transport === "stdio") {
      let env: Record<string, string> = {};
      if (input.env !== undefined) env = input.env as Record<string, string>;
      else if (id) {
        const previous = this.get(id)?.value;
        if (previous?.envRef) {
          config.envKeys = previous.envKeys ?? [];
          const stored = await this.options.secrets.resolve(
            previous.envRef,
            previous.envRevision,
          );
          if (stored) env = JSON.parse(stored.value) as Record<string, string>;
        }
      }
      config.executionFingerprint = fingerprint(
        { ...config, env },
        await this.executable(config.command!),
      );
    }
    let newSecrets: Array<{ ref: string; oldRef?: string }> = [];
    if (kind === "update" && id) {
      this.setDesiredRunning(id, false);
      await this.stopInternal(id);
    }
    let output: unknown;
    try {
      output = this.command(ctx, intent, () => {
        const old = id ? this.get(id) : undefined;
        if (id && !old)
          throw new DomainError(
            "not_found",
            "mcp.server_not_found",
            "MCP server was not found.",
          );
        if (
          old?.value.url &&
          config.url &&
          new URL(old.value.url).origin !== new URL(config.url).origin &&
          old.value.credentialRef &&
          !bearer &&
          input.clearBearerToken !== true
        )
          throw new DomainError(
            "forbidden",
            "mcp.credential_origin_change",
            "Changing the remote MCP origin requires replacing or clearing its saved bearer credential.",
          );
        if (config.transport === "streamable-http" && bearer) {
          const secret = this.options.secrets.put(
            `mcp/${config.id}/bearer/stage/${digestJson({ operationId: ctx.operationId, value: digestJson(bearer) }).value}`,
            bearer,
          );
          newSecrets.push({
            ref: secret.ref,
            ...(old?.value.credentialRef
              ? { oldRef: old.value.credentialRef }
              : {}),
          });
          config.credentialRef = secret.ref;
          config.credentialRevision = secret.revision;
        } else if (old?.value.credentialRef && !input.clearBearerToken) {
          config.credentialRef = old.value.credentialRef;
          if (old.value.credentialRevision)
            config.credentialRevision = old.value.credentialRevision;
        }
        const envInput = input.env;
        if (config.transport === "stdio" && envInput !== undefined) {
          const secret = this.options.secrets.put(
            `mcp/${config.id}/env/stage/${digestJson({ operationId: ctx.operationId, value: digestJson(envInput) }).value}`,
            JSON.stringify(envInput),
          );
          newSecrets.push({
            ref: secret.ref,
            ...(old?.value.envRef ? { oldRef: old.value.envRef } : {}),
          });
          config.envRef = secret.ref;
          config.envRevision = secret.revision;
        } else if (config.transport === "stdio" && old?.value.envRef) {
          config.envRef = old.value.envRef;
          if (old.value.envRevision) config.envRevision = old.value.envRevision;
        }
        if (config.transport !== "stdio" && old?.value.envRef)
          newSecrets.push({ ref: "", oldRef: old.value.envRef });
        if (config.transport !== "streamable-http" && old?.value.credentialRef)
          newSecrets.push({ ref: "", oldRef: old.value.credentialRef });
        if (input.clearBearerToken === true && old?.value.credentialRef) {
          delete config.credentialRef;
          delete config.credentialRevision;
          newSecrets.push({ ref: "", oldRef: old.value.credentialRef });
        }
        config.configRevision = old
          ? ((BigInt(old.value.configRevision) + 1n).toString() as Revision)
          : ("1" as Revision);
        config.catalogRevision = old
          ? ((BigInt(old.value.catalogRevision) + 1n).toString() as Revision)
          : ("1" as Revision);
        this.repo.put(`server/${config.id}`, config, old?.revision ?? null);
        this.audit(
          ctx,
          old ? "mcp.server.updated" : "mcp.server.created",
          config.id,
          {
            transport: config.transport,
            autoStart: config.autoStart,
            visibleByDefault: config.visibleByDefault,
            credentialConfigured: !!config.credentialRef,
            environmentVariableCount: config.envKeys?.length ?? 0,
          },
        );
        return { server: this.view(config) };
      });
    } catch (e) {
      for (const secret of newSecrets)
        if (secret.ref && secret.ref !== secret.oldRef)
          this.options.secrets.remove(secret.ref);
      throw e;
    }
    for (const secret of newSecrets)
      if (secret.oldRef && secret.oldRef !== secret.ref)
        this.options.secrets.remove(secret.oldRef);
    return output;
  }
  private parse(input: JsonObject, id?: string): McpConfig {
    const name = text(input.name, 120),
      transport = input.transport;
    if (!name || !["stdio", "streamable-http"].includes(String(transport)))
      throw new DomainError(
        "validation",
        "mcp.config_invalid",
        "Name and supported transport are required.",
      );
    const common = {
      id: id ?? text(input.id, 128) ?? crypto.randomUUID(),
      name,
      transport: transport as McpConfig["transport"],
      autoStart: input.autoStart === true,
      visibleByDefault: input.visibleByDefault === true,
      configRevision: "0" as Revision,
      catalogRevision: "0" as Revision,
      tools: [],
      status: "stopped" as const,
      lastError: null,
    };
    if (transport === "stdio") {
      const command = text(input.command, 2048);
      const args =
        Array.isArray(input.args) &&
        input.args.length <= 128 &&
        input.args.every((a) => typeof a === "string" && a.length <= 4096)
          ? (input.args as string[])
          : [];
      if (
        !command ||
        args.length !== (Array.isArray(input.args) ? input.args.length : 0)
      )
        throw new DomainError(
          "validation",
          "mcp.stdio_invalid",
          "A command and at most 128 string arguments are required.",
        );
      const cwd = text(input.cwd, 4096);
      const env = input.env === undefined ? {} : input.env;
      if (
        !env ||
        typeof env !== "object" ||
        Array.isArray(env) ||
        Object.keys(env).length > 128 ||
        Object.entries(env as object).some(
          ([k, v]) =>
            !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ||
            typeof v !== "string" ||
            v.length > 8192,
        )
      )
        throw new DomainError(
          "validation",
          "mcp.env_invalid",
          "Environment variables are invalid.",
        );
      return {
        ...common,
        command,
        args,
        ...(cwd ? { cwd } : {}),
        envKeys: Object.keys(env as object).sort(),
      };
    }
    const raw = text(input.url, 4096);
    let url: URL;
    try {
      url = new URL(raw ?? "");
    } catch {
      throw new DomainError(
        "validation",
        "mcp.url_invalid",
        "Enter a valid HTTP URL.",
      );
    }
    if (
      !["https:", "http:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.hash
    )
      throw new DomainError(
        "validation",
        "mcp.url_invalid",
        "MCP URL must use HTTP or HTTPS without embedded credentials or a fragment.",
      );
    if (input.bearerToken && url.protocol !== "https:")
      throw new DomainError(
        "forbidden",
        "mcp.bearer_requires_https",
        "Bearer credentials require HTTPS.",
      );
    return {
      ...common,
      url: url.toString(),
      privateNetworkConfirmed: input.confirmPrivateNetworkAccess === true,
    };
  }
  private async connectServer(config: McpConfig): Promise<void> {
    if (this.active.has(config.id)) return;
    const pending = this.connecting.get(config.id);
    if (pending) return pending;
    let connecting!: Promise<void>;
    connecting = this.connectServerOnce(config).finally(() => {
      if (this.connecting.get(config.id) === connecting)
        this.connecting.delete(config.id);
    });
    this.connecting.set(config.id, connecting);
    return connecting;
  }
  private async connectServerOnce(config: McpConfig): Promise<void> {
    if (this.closed)
      throw new DomainError(
        "unavailable",
        "mcp.closed",
        "MCP integration is closing.",
      );
    if (this.active.has(config.id)) return;
    if (this.active.size >= (this.options.maxConnections ?? 16))
      throw new DomainError(
        "quota",
        "mcp.connection_capacity",
        "MCP connection capacity is full.",
      );
    if (this.get(config.id)?.value.desiredRunning !== true)
      throw new DomainError(
        "unavailable",
        "mcp.not_ready",
        "MCP server is stopped.",
      );
    const generation = (this.generations.get(config.id) ?? 0) + 1;
    this.generations.set(config.id, generation);
    this.setState(config.id, "starting", null);
    try {
      let token: string | undefined;
      if (config.credentialRef) {
        const secret = await this.options.secrets.resolve(
          config.credentialRef,
          config.credentialRevision,
        );
        if (!secret)
          throw new DomainError(
            "unavailable",
            "mcp.secret_unavailable",
            "Configured credential is unavailable.",
          );
        token = secret.value;
      }
      let env: Record<string, string> | undefined;
      if (config.envRef) {
        const secret = await this.options.secrets.resolve(
          config.envRef,
          config.envRevision,
        );
        if (!secret)
          throw new DomainError(
            "unavailable",
            "mcp.environment_unavailable",
            "Configured local environment is unavailable.",
          );
        try {
          env = JSON.parse(secret.value) as Record<string, string>;
        } catch {
          throw new DomainError(
            "unavailable",
            "mcp.environment_invalid",
            "Configured local environment could not be decoded.",
          );
        }
      }
      const resolvedAddress =
        config.transport === "streamable-http"
          ? await this.validateHttpTarget(config)
          : undefined;
      const connected = await (
        this.options.transportFactory ?? defaultTransportFactory
      ).connect(config, token, resolvedAddress, env);
      const latest = this.get(config.id);
      if (
        this.generations.get(config.id) !== generation ||
        latest?.value.configRevision !== config.configRevision
      ) {
        await connected.close();
        throw new DomainError(
          "conflict",
          "mcp.configuration_changed",
          "MCP configuration changed while connecting.",
        );
      }
      const active: Active = {
        ...connected,
        serverId: config.id,
        generation,
        calls: new Set(),
        stderr: "",
        closing: false,
      };
      this.active.set(config.id, active);
      connected.onStderr?.((chunk) => {
        active.stderr = (active.stderr + new TextDecoder().decode(chunk)).slice(
          -16_384,
        );
      });
      active.client.onclose = () => this.onClientClose(config.id, generation);
      active.client.onerror = () => this.onClientClose(config.id, generation);
      active.client.setNotificationHandler(
        "notifications/tools/list_changed",
        async () => {
          await this.refreshCatalog(config.id, generation);
        },
      );
      const result = await active.client.listTools();
      if (result.tools.length > 500)
        throw new DomainError(
          "validation",
          "mcp.catalog_invalid",
          "MCP tool catalog is invalid or too large.",
        );
      const tools = [] as McpConfig["tools"];
      for (const t of result.tools)
        tools.push({
          name: t.name,
          description: t.description ?? "",
          inputSchema: await schema(t.inputSchema),
        });
      if (new Set(tools.map((t) => t.name)).size !== tools.length)
        throw new DomainError(
          "validation",
          "mcp.catalog_invalid",
          "MCP tool catalog is invalid or too large.",
        );
      const row = this.get(config.id);
      if (
        !row ||
        row.value.configRevision !== config.configRevision ||
        this.generations.get(config.id) !== generation
      )
        throw new DomainError(
          "conflict",
          "mcp.generation_changed",
          "MCP server changed during connection.",
        );
      const next = {
        ...row.value,
        tools,
        catalogRevision:
          digestJson(tools).value === digestJson(row.value.tools).value
            ? row.value.catalogRevision
            : ((BigInt(row.value.catalogRevision) + 1n).toString() as Revision),
        status: "ready" as const,
        lastError: null,
      };
      try {
        this.options.persistence.transaction(() => {
          this.registerTools(next);
          this.repo.put(`server/${config.id}`, next, row.revision);
          this.options.persistence.audit.record({
            owner: { ...owner, entityId: config.id },
            eventType: "mcp.server.ready",
            summary: {
              toolCount: tools.length,
              catalogRevision: next.catalogRevision,
            },
            usageClass: "control",
          });
        });
        this.scheduleIdleClose(active);
      } catch (error) {
        try {
          this.registerTools(row.value);
        } catch {}
        throw error;
      }
    } catch (error) {
      const current = this.get(config.id);
      const stillOwnsConnection =
        this.generations.get(config.id) === generation &&
        current?.value.configRevision === config.configRevision;
      if (!stillOwnsConnection) {
        const stale = this.active.get(config.id);
        if (stale?.generation === generation) {
          stale.closing = true;
          this.active.delete(config.id);
          if (stale.idleTimer) clearTimeout(stale.idleTimer);
          await stale.close().catch(() => {});
        }
        this.options.persistence.audit.record({
          owner: { ...owner, entityId: config.id },
          eventType: "mcp.server.connect_superseded",
          summary: { generation },
          usageClass: "control",
        });
        throw error;
      }
      this.options.persistence.audit.record({
        owner: { ...owner, entityId: config.id },
        eventType: "mcp.server.failed",
        summary: { code: asContractError(error).code },
        usageClass: "control",
      });
      await this.stopInternal(config.id, "failed", safeError(error));
      throw error;
    }
  }
  private async validateHttpTarget(c: McpConfig) {
    const url = new URL(c.url!),
      hostname = url.hostname.replace(/^\[|\]$/g, "");
    const records = isIP(hostname)
      ? [{ address: hostname, family: isIP(hostname) as 4 | 6 }]
      : await lookup(hostname, { all: true, verbatim: true });
    if (!records.length)
      throw new DomainError(
        "unavailable",
        "mcp.dns_empty",
        "MCP host did not resolve.",
      );
    if (
      records.some((r) => privateAddress(r.address)) &&
      !c.privateNetworkConfirmed
    )
      throw new DomainError(
        "forbidden",
        "mcp.private_network_confirmation_required",
        "Private network access needs explicit confirmation.",
      );
    return {
      address: records[0]!.address,
      family: records[0]!.family as 4 | 6,
    };
  }
  private async stopInternal(
    id: string,
    terminal: McpConfig["status"] = "stopped",
    error: string | null = null,
  ) {
    this.generations.set(id, (this.generations.get(id) ?? 0) + 1);
    if (terminal === "stopped") this.unregisterTools(id);
    for (const key of this.resourceCache.keys())
      if (key.startsWith(`${id}\u0000`)) this.resourceCache.delete(key);
    const active = this.active.get(id);
    const row = this.get(id);
    if (row && row.value.status !== "stopped")
      this.setState(id, "stopping", null);
    if (!active) {
      if (terminal === "stopped") this.unregisterTools(id);
      if (row && row.value.status !== terminal)
        this.setState(id, terminal, error);
      return;
    }
    active.closing = true;
    this.active.delete(id);
    if (active.idleTimer) clearTimeout(active.idleTimer);
    await Promise.race([
      Promise.allSettled([...active.calls]),
      new Promise((resolve) => setTimeout(resolve, 5000)),
    ]);
    try {
      await active.close();
    } catch {}
    const current = this.get(id);
    if (current) this.setState(id, terminal, error);
  }
  private onClientClose(id: string, generation: number) {
    const active = this.active.get(id);
    if (!active || active.generation !== generation || active.closing) return;
    if (active.idleTimer) clearTimeout(active.idleTimer);
    this.active.delete(id);
    const row = this.get(id);
    if (row) this.setState(id, "failed", "MCP connection closed.");
    this.options.persistence.audit.record({
      owner: { ...owner, entityId: id },
      eventType: "mcp.server.disconnected",
      summary: { generation },
      usageClass: "control",
    });
  }
  private async refreshCatalog(id: string, generation: number) {
    const active = this.active.get(id);
    const row = this.get(id);
    if (!active || !row || active.generation !== generation || active.closing)
      return;
    try {
      const result = await this.trackRequest(active, active.client.listTools());
      if (result.tools.length > 500)
        throw new DomainError(
          "validation",
          "mcp.catalog_invalid",
          "MCP tool catalog is invalid or too large.",
        );
      const tools = [] as McpConfig["tools"];
      for (const t of result.tools)
        tools.push({
          name: t.name,
          description: t.description ?? "",
          inputSchema: await schema(t.inputSchema),
        });
      if (new Set(tools.map((t) => t.name)).size !== tools.length)
        throw new DomainError(
          "validation",
          "mcp.catalog_invalid",
          "MCP tool catalog is invalid or too large.",
        );
      if (this.active.get(id) !== active) return;
      const current = this.get(id);
      if (!current || current.value.configRevision !== row.value.configRevision)
        return;
      const next = {
        ...current.value,
        tools,
        catalogRevision:
          digestJson(tools).value === digestJson(current.value.tools).value
            ? current.value.catalogRevision
            : ((
                BigInt(current.value.catalogRevision) + 1n
              ).toString() as Revision),
      };
      try {
        this.options.persistence.transaction(() => {
          this.registerTools(next);
          this.repo.put(`server/${id}`, next, current.revision);
          this.options.persistence.audit.record({
            owner: { ...owner, entityId: id },
            eventType: "mcp.catalog.updated",
            summary: {
              toolCount: tools.length,
              catalogRevision: next.catalogRevision,
            },
            usageClass: "control",
          });
        });
      } catch (error) {
        try {
          this.registerTools(current.value);
        } catch {}
        throw error;
      }
      this.publish(id);
    } catch (error) {
      this.options.persistence.audit.record({
        owner: { ...owner, entityId: id },
        eventType: "mcp.catalog.refresh_failed",
        summary: { code: asContractError(error).code },
        usageClass: "control",
      });
    }
  }
  private registerTools(c: McpConfig) {
    this.unregisterTools(c.id);
    const registrations: Array<() => void> = [];
    for (const tool of c.tools) {
      const toolId = exposedToolName(c.id, tool.name);
      const descriptor: ToolDescriptor = {
        toolId,
        owner: {
          moduleId: "integrations",
          entityType: "mcp-tool",
          entityId: c.id,
        },
        name: toolId,
        description: tool.description,
        inputSchema: tool.inputSchema,
        schema: {
          owner: {
            moduleId: "integrations",
            entityType: "mcp-catalog",
            entityId: c.id,
          },
          schemaId: `${tool.name}`,
          revision: c.catalogRevision,
          dialect: "json-schema",
          digest: digestJson(tool.inputSchema),
        },
        source: "mcp",
        target: {
          kind: "mcp",
          serverId: c.id,
          name: tool.name,
          revision: c.catalogRevision,
        },
        resultMaxBytes: 1_000_000,
        runWithinMs: 60_000,
      };
      registrations.push(
        this.options.dispatcher.register(descriptor, c.visibleByDefault),
      );
    }
    this.toolRegistrations.set(c.id, registrations);
  }
  private refreshTools(c: McpConfig) {
    if (c.desiredRunning) this.registerTools(c);
    else this.unregisterTools(c.id);
  }
  private unregisterTools(id: string) {
    for (const unregister of this.toolRegistrations.get(id) ?? []) unregister();
    this.toolRegistrations.delete(id);
  }
  private view(c: McpConfig) {
    return {
      id: c.id,
      name: c.name,
      transport: c.transport,
      status: c.status,
      autoStart: c.autoStart,
      visibleByDefault: c.visibleByDefault,
      hasToken: !!c.credentialRef,
      privateNetworkConfirmed: !!c.privateNetworkConfirmed,
      ...(c.transport === "stdio" && c.executionFingerprint
        ? { executionFingerprint: c.executionFingerprint }
        : {}),
      lastError: c.lastError,
      tools: c.tools.map((t) => ({ name: t.name, description: t.description })),
      ...(c.command
        ? {
            command: c.command,
            args: c.args,
            ...(c.cwd ? { cwd: c.cwd } : {}),
            envKeys: c.envKeys ?? [],
          }
        : {}),
      ...(c.url ? { url: c.url } : {}),
    };
  }
  private get(id: string) {
    return this.repo.get<McpConfig>(`server/${id}`);
  }
  private setState(
    id: string,
    status: McpConfig["status"],
    lastError: string | null,
  ) {
    const row = this.get(id);
    if (!row) return;
    this.options.persistence.transaction(() => {
      this.repo.put(
        `server/${id}`,
        { ...row.value, status, lastError },
        row.revision,
      );
      this.options.persistence.audit.record({
        owner: { ...owner, entityId: id },
        eventType: `mcp.server.${status}`,
        summary: {
          status,
          ...(lastError ? { code: lastError.slice(0, 120) } : {}),
        },
        usageClass: "control",
      });
    });
    this.publish(id);
  }
  private publish(id: string) {
    const c = this.get(id)?.value;
    if (!c) return;
    for (const cb of this.observers.get(id) ?? [])
      try {
        cb(this.view(c));
      } catch {}
  }
  private audit(
    ctx: CommandContext,
    eventType: string,
    id: string,
    summary: JsonObject,
  ) {
    this.options.persistence.audit.record({
      owner: { ...owner, entityId: id },
      eventType,
      operationId: ctx.operationId,
      actor: ctx.actor,
      summary,
      usageClass: "control",
    });
  }
  private replayCommand(
    ctx: CommandContext,
    intent: unknown,
  ): { found: boolean; value?: unknown } {
    const digest = commandIntentDigest(
      ctx,
      intent,
      this.options.persistence.authority,
    ).value;
    const prior = this.repo.get<{ digest: string; value: unknown }>(
      `operation/${ctx.operationId}`,
    );
    if (!prior) return { found: false };
    if (prior.value.digest !== digest)
      throw new DomainError(
        "conflict",
        "operation.intent_conflict",
        "Operation ID was used for another request.",
      );
    const value = structuredClone(prior.value.value);
    return {
      found: true,
      value:
        value && typeof value === "object"
          ? { ...(value as object), duplicate: true }
          : value,
    };
  }
  private command<T>(ctx: CommandContext, intent: unknown, work: () => T): T {
    return this.options.persistence.transaction(() => {
      const key = `operation/${ctx.operationId}`,
        prior = this.repo.get<{ digest: string; value: T }>(key),
        digest = commandIntentDigest(
          ctx,
          intent,
          this.options.persistence.authority,
        ).value;
      if (prior) {
        if (prior.value.digest !== digest)
          throw new DomainError(
            "conflict",
            "operation.intent_conflict",
            "Operation ID was used for another request.",
          );
        return structuredClone(prior.value.value);
      }
      const value = work();
      this.repo.put(key, { digest, value }, null);
      return value;
    });
  }
  private async executable(command: string) {
    const candidates = isAbsolute(command)
      ? [command]
      : (process.env.PATH ?? "")
          .split(":")
          .filter(Boolean)
          .map((dir) => resolve(dir, command));
    for (const candidate of candidates)
      try {
        const path = await realpath(candidate),
          s = await stat(path);
        if (s.isFile())
          return `${path}:${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}`;
      } catch {}
    throw new DomainError(
      "validation",
      "mcp.executable_unresolved",
      "Local MCP executable must resolve to an existing file path before confirmation.",
    );
  }
}

const defaultTransportFactory: McpTransportFactory = {
  async connect(config, token, resolvedAddress, extraEnv) {
    let transport: StdioClientTransport | StreamableHTTPClientTransport;
    if (config.transport === "stdio") {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env))
        if (typeof v === "string") env[k] = v;
      transport = new StdioClientTransport({
        command: config.command!,
        args: config.args ?? [],
        ...(config.cwd ? { cwd: config.cwd } : {}),
        env: { ...env, ...extraEnv },
        stderr: "pipe",
        maxBufferSize: 4 * 1024 * 1024,
      });
    } else {
      if (!resolvedAddress)
        throw new DomainError(
          "unavailable",
          "mcp.dns_unpinned",
          "MCP DNS target was not pinned for this connection.",
        );
      const expectedOrigin = new URL(config.url!).origin;
      const pinnedFetch = makePinnedFetch(expectedOrigin, resolvedAddress);
      transport = new StreamableHTTPClientTransport(new URL(config.url!), {
        fetch: pinnedFetch,
        ...(token
          ? {
              requestInit: {
                headers: {
                  authorization: `Bearer ${token}`,
                  redirect: "error",
                },
              },
            }
          : { requestInit: { redirect: "error" } }),
        redirectPolicy: "same-origin",
      });
    }
    const client = new Client(
      { name: "pico-runtime", version: "0.3.0-rewrite" },
      { capabilities: {} },
    );
    const stderr =
      transport instanceof StdioClientTransport ? transport.stderr : undefined;
    await client.connect(transport, { timeout: 15_000 });
    return {
      client,
      close: () => client.close(),
      ...(stderr
        ? {
            onStderr: (listener: (chunk: Uint8Array) => void) => {
              const fn = (chunk: Buffer) => listener(new Uint8Array(chunk));
              stderr.on("data", fn);
              return () => stderr.off("data", fn);
            },
          }
        : {}),
    };
  },
};
function makePinnedFetch(
  expectedOrigin: string,
  pinned: { address: string; family: 4 | 6 },
) {
  return (input: string | URL, init: RequestInit = {}): Promise<Response> =>
    new Promise((resolve, reject) => {
      const url = new URL(input);
      if (url.origin !== expectedOrigin) {
        reject(new Error("MCP request changed origin."));
        return;
      }
      const transport = url.protocol === "https:" ? httpsRequest : httpRequest,
        hostname = url.hostname.replace(/^\[|\]$/g, ""),
        method = init.method ?? "GET";
      const headers = Object.fromEntries(new Headers(init.headers).entries());
      const options = {
        method,
        headers,
        ...(isIP(hostname) ? {} : { servername: hostname }),
        lookup: ((
          _hostname: string,
          _options: unknown,
          callback: (
            err: Error | null,
            address: string,
            family: number,
          ) => void,
        ) => callback(null, pinned.address, pinned.family)) as never,
      };
      const req = transport(url, options, (res) => {
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(res.headers))
          if (value !== undefined)
            responseHeaders.set(
              name,
              Array.isArray(value) ? value.join(", ") : String(value),
            );
        const body =
          res.statusCode === 204 || res.statusCode === 304
            ? null
            : (Readable.toWeb(res) as ReadableStream<Uint8Array>);
        const boundedBody =
          body && method !== "GET"
            ? body.pipeThrough(
                new TransformStream<Uint8Array, Uint8Array>({
                  transform(chunk, controller) {
                    responseBytes += chunk.byteLength;
                    if (responseBytes > 4 * 1024 * 1024) {
                      controller.error(
                        new Error("MCP response exceeds 4 MiB."),
                      );
                      return;
                    }
                    controller.enqueue(chunk);
                  },
                }),
              )
            : body;
        let responseBytes = 0;
        const cleanup = () => init.signal?.removeEventListener("abort", abort);
        res.once("close", cleanup);
        resolve(
          new Response(boundedBody, {
            status: res.statusCode ?? 502,
            ...(res.statusMessage ? { statusText: res.statusMessage } : {}),
            headers: responseHeaders,
          }),
        );
      });
      const abort = () =>
        req.destroy(
          new DOMException("MCP HTTP request aborted.", "AbortError"),
        );
      if (init.signal?.aborted) {
        abort();
        return;
      }
      init.signal?.addEventListener("abort", abort, { once: true });
      req.on("error", (error) => {
        init.signal?.removeEventListener("abort", abort);
        reject(error);
      });
      req.setTimeout(method === "GET" ? 0 : 60_000, () =>
        req.destroy(new Error("MCP HTTP request timed out.")),
      );
      const body = init.body;
      if (
        typeof body === "string" ||
        body instanceof Uint8Array ||
        body instanceof ArrayBuffer
      )
        req.end(body as string | Uint8Array | ArrayBuffer);
      else if (body instanceof ReadableStream)
        Readable.fromWeb(body as import("node:stream/web").ReadableStream).pipe(
          req,
        );
      else req.end();
    });
}
function boundedResult(result: unknown, maxBytes: number): unknown {
  let encoded: string;
  try {
    encoded = JSON.stringify(result);
  } catch {
    throw new DomainError(
      "unavailable",
      "mcp.result_invalid",
      "MCP returned a non-JSON result.",
    );
  }
  if (Buffer.byteLength(encoded) > maxBytes)
    throw new DomainError(
      "quota",
      "mcp.result_too_large",
      "MCP result exceeds the configured result limit.",
    );
  return JSON.parse(encoded) as JsonValue;
}
