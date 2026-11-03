import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  ActorRef,
  CommandContext,
  JsonObject,
  ThreadId,
} from "../../src/contracts/common.js";
import type { McpConfig } from "../../src/integrations/mcp.js";
import type {
  QqAdapterOptions,
  QqConfig,
  QqSocket,
} from "../../src/integrations/qq.js";
import type { ThreadCoordinatorPort } from "../../src/runtime/contracts.js";
import { McpManager } from "../../src/integrations/mcp.js";
import { QqAdapter } from "../../src/integrations/qq.js";
import { createIntegrations } from "../../src/integrations/index.js";
import { SecretStore } from "../../src/application/secrets.js";
import { openPersistence } from "../../src/persistence/index.js";
import {
  Client,
  type JSONRPCMessage,
  type Transport,
} from "@modelcontextprotocol/client";

const dirs: string[] = [];
afterEach(() =>
  dirs.splice(0).forEach((p) => rmSync(p, { recursive: true, force: true })),
);
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "pico-integrations-"));
  dirs.push(dir);
  const persistence = openPersistence({ path: join(dir, "runtime.sqlite") });
  const ctx = (
    operationId: string,
    actor: ActorRef = { kind: "user", principalId: "test-user" },
  ): CommandContext => ({
    operationId,
    actor,
    receiverAuthority: persistence.authority,
    requiredContract: { name: "pico.integrations", major: 1 },
  });
  return { persistence, ctx };
}
function fakeClient(toolName = "lookup", callDelayMs = 0) {
  let onToolsChanged: (() => void) | undefined;
  let onCall: (() => void) | undefined;
  let calls = 0,
    resourceReads = 0;
  const transport: Transport = {
    async start() {},
    async close() {},
    async send(message: JSONRPCMessage) {
      const m = message as unknown as {
        method?: string;
        id?: string | number;
        params?: Record<string, unknown>;
      };
      if (!m.method || m.id === undefined) return;
      let result: Record<string, unknown>;
      if (m.method === "initialize")
        result = {
          protocolVersion:
            (m.params?.protocolVersion as string) ?? "2025-06-18",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: "fixture", version: "1" },
        };
      else if (m.method === "tools/list")
        result = {
          tools: [
            {
              name: toolName,
              description: "Find a record",
              inputSchema: {
                type: "object",
                properties: { key: { type: "string", pattern: "^[a-z]+$" } },
                required: ["key"],
              },
            },
          ],
        };
      else if (m.method === "tools/call") {
        calls++;
        if (onCall) {
          onCall();
          return;
        }
        const args = m.params?.arguments as { key: string };
        result = {
          content: [{ type: "text", text: args.key }],
          structuredContent: { ok: true },
          isError: false,
        };
      } else if (m.method === "resources/read") {
        resourceReads++;
        result = {
          contents: [
            {
              uri: m.params?.uri,
              mimeType: "text/plain",
              text: "fixture resource",
            },
          ],
        };
      } else result = {};
      const deliver = () =>
        queueMicrotask(() =>
          transport.onmessage?.({
            jsonrpc: "2.0",
            id: m.id as string | number,
            result,
          } as JSONRPCMessage),
        );
      if (m.method === "tools/call" && callDelayMs > 0)
        setTimeout(deliver, callDelayMs);
      else deliver();
    },
  };
  const client = new Client({ name: "test-client", version: "1" });
  client.setNotificationHandler("notifications/tools/list_changed", () => {
    onToolsChanged?.();
  });
  return {
    client,
    transport,
    get calls() {
      return calls;
    },
    get resourceReads() {
      return resourceReads;
    },
    refresh: () => onToolsChanged?.(),
    setCallHook: (hook: (() => void) | undefined) => {
      onCall = hook;
    },
  };
}
const secretValues = new Map<string, string>();
let secretSeq = 0;
const secrets = {
  put: (key: string, value: string) => {
    const ref = `secret/${key}/${++secretSeq}`;
    secretValues.set(ref, value);
    return { ref, revision: "1" };
  },
  resolve: async (ref: string) => {
    const value = secretValues.get(ref);
    return value === undefined ? undefined : { value, revision: "1" };
  },
  remove: (ref: string) => {
    secretValues.delete(ref);
  },
};

describe("integration owners", () => {
  it("persists MCP config, validates and publishes a frozen tool catalog, and keeps calls bounded to its catalog revision", async () => {
    const { persistence, ctx } = setup(),
      fake = fakeClient(),
      registered: string[] = [];
    const mcp = new McpManager({
      persistence,
      secrets,
      dispatcher: {
        register(d) {
          registered.push(d.toolId);
          return () => {
            registered.splice(registered.indexOf(d.toolId), 1);
          };
        },
      },
      transportFactory: {
        connect: async () => {
          await fake.client.connect(fake.transport);
          return { client: fake.client, close: () => fake.client.close() };
        },
      },
    });
    try {
      const created = (await mcp.create(ctx("mcp-create"), {
        name: "Local test",
        transport: "stdio",
        command: "/usr/bin/env",
        args: [],
        env: { API_KEY: "private-env-value" },
        autoStart: false,
        visibleByDefault: true,
      })) as {
        server: { id: string; executionFingerprint: string; envKeys: string[] };
      };
      const replay = (await mcp.create(ctx("mcp-create"), {
        name: "Local test",
        transport: "stdio",
        command: "/usr/bin/env",
        args: [],
        env: { API_KEY: "private-env-value" },
        autoStart: false,
        visibleByDefault: true,
      })) as { duplicate?: boolean; server: { id: string } };
      expect(replay.duplicate).toBe(true);
      expect(replay.server.id).toBe(created.server.id);
      expect(created.server.executionFingerprint).toBeTruthy();
      expect(created.server.envKeys).toEqual(["API_KEY"]);
      const rawConfig = JSON.stringify(
        persistence
          .owner("integration-mcp")
          .get<McpConfig>(`server/${created.server.id}`)!.value,
      );
      expect(rawConfig).not.toContain("private-env-value");
      expect(
        secretValues.has(
          persistence
            .owner("integration-mcp")
            .get<McpConfig>(`server/${created.server.id}`)!.value.envRef!,
        ),
      ).toBe(true);
      await mcp.start(ctx("mcp-start"), created.server.id, {
        confirmExecutionFingerprint: created.server.executionFingerprint,
      });
      const view = mcp.list()[0] as {
        status: string;
        tools: Array<{ name: string }>;
      };
      expect(view.status).toBe("ready");
      expect(view.tools.map((t) => t.name)).toEqual(["lookup"]);
      expect(registered).toHaveLength(1);
      expect(registered[0]).toMatch(
        /^mcp_[A-Za-z0-9_-]{10}_lookup_[A-Za-z0-9_-]{10}$/,
      );
      const config = persistence
        .owner("integration-mcp")
        .get<McpConfig>(`server/${created.server.id}`)!.value;
      await expect(
        mcp.callFrozen(
          created.server.id,
          "lookup",
          { key: "x" },
          config.catalogRevision,
        ),
      ).resolves.toMatchObject({ structuredContent: { ok: true } });
      expect(fake.calls).toBe(1);
      const aborted = new AbortController();
      fake.setCallHook(() => aborted.abort());
      await expect(
        mcp.callFrozen(
          created.server.id,
          "lookup",
          { key: "x" },
          config.catalogRevision,
          aborted.signal,
        ),
      ).rejects.toMatchObject({ code: "mcp.call_unobserved" });
      expect(fake.calls).toBe(2);
      await mcp.readResource(created.server.id, "file:///fixture");
      await mcp.readResource(created.server.id, "file:///fixture");
      expect(fake.resourceReads).toBe(1);
      mcp.releaseResource(created.server.id, "file:///fixture");
      await mcp.readResource(created.server.id, "file:///fixture");
      expect(fake.resourceReads).toBe(2);
      await expect(
        mcp.callFrozen(created.server.id, "lookup", {}, "old-revision"),
      ).rejects.toMatchObject({ code: "mcp.frozen_target_unavailable" });
      await mcp.stop(ctx("mcp-stop"), created.server.id);
      expect(registered).toHaveLength(0);
    } finally {
      await mcp.close();
      persistence.close();
    }
  });
  it("discards an MCP connection when configuration changes while transport setup is pending", async () => {
    const { persistence, ctx } = setup();
    let release!: (connection: {
      client: Client;
      close(): Promise<void>;
    }) => void;
    let entered!: () => void;
    const pending = new Promise<{ client: Client; close(): Promise<void> }>(
      (resolve) => (release = resolve),
    );
    const transportEntered = new Promise<void>(
      (resolve) => (entered = resolve),
    );
    let closed = 0;
    const mcp = new McpManager({
      persistence,
      secrets,
      dispatcher: { register: () => () => undefined },
      transportFactory: {
        connect: async () => {
          entered();
          return pending;
        },
      },
    });
    try {
      const created = (await mcp.create(ctx("race-create"), {
        name: "Before",
        transport: "streamable-http",
        url: "http://127.0.0.1:8080/mcp",
        confirmPrivateNetworkAccess: true,
        autoStart: false,
        visibleByDefault: true,
      })) as { server: { id: string } };
      const starting = mcp.start(ctx("race-start"), created.server.id, {});
      await transportEntered;
      await mcp.update(ctx("race-update"), created.server.id, {
        name: "After",
        transport: "streamable-http",
        url: "http://127.0.0.1:8081/mcp",
        confirmPrivateNetworkAccess: true,
        autoStart: false,
        visibleByDefault: true,
      });
      const client = new Client({ name: "stale", version: "1" });
      release({
        client,
        close: async () => {
          closed++;
        },
      });
      await expect(starting).rejects.toMatchObject({
        code: "mcp.configuration_changed",
      });
      expect(closed).toBe(1);
      expect(mcp.list()[0]).toMatchObject({ name: "After", status: "stopped" });
    } finally {
      await mcp.close();
      persistence.close();
    }
  });
  it("closes idle MCP transports, holds active calls, and reconnects lazily at the frozen catalog", async () => {
    const { persistence, ctx } = setup();
    let catalog = "lookup";
    let connects = 0;
    let closes = 0;
    const registrations: string[] = [];
    const mcp = new McpManager({
      persistence,
      secrets,
      idleConnectionMs: 12,
      dispatcher: {
        register(descriptor) {
          registrations.push(descriptor.toolId);
          return () => {
            const index = registrations.indexOf(descriptor.toolId);
            if (index >= 0) registrations.splice(index, 1);
          };
        },
      },
      transportFactory: {
        connect: async () => {
          connects++;
          const fake = fakeClient(catalog, 60);
          await fake.client.connect(fake.transport);
          return {
            client: fake.client,
            close: async () => {
              closes++;
              await fake.client.close();
            },
          };
        },
      },
    });
    const wait = (ms: number) =>
      new Promise((resolve) => setTimeout(resolve, ms));
    try {
      const created = (await mcp.create(ctx("idle-create"), {
        name: "Idle test",
        transport: "stdio",
        command: "/usr/bin/env",
        args: [],
        autoStart: false,
        visibleByDefault: true,
      })) as { server: { id: string; executionFingerprint: string } };
      await mcp.start(ctx("idle-start"), created.server.id, {
        confirmExecutionFingerprint: created.server.executionFingerprint,
      });
      const catalogRevision = persistence
        .owner("integration-mcp")
        .get<McpConfig>(`server/${created.server.id}`)!.value.catalogRevision;

      const inFlight = mcp.callFrozen(
        created.server.id,
        "lookup",
        { key: "x" },
        catalogRevision,
      );
      await wait(30);
      expect((mcp.status() as any).activeConnections).toBe(1);
      await expect(inFlight).resolves.toMatchObject({
        structuredContent: { ok: true },
      });
      await wait(25);
      expect((mcp.status() as any).activeConnections).toBe(0);
      expect(registrations).toHaveLength(1);

      await expect(
        mcp.callFrozen(
          created.server.id,
          "lookup",
          { key: "y" },
          catalogRevision,
        ),
      ).resolves.toMatchObject({ structuredContent: { ok: true } });
      expect(connects).toBe(2);
      await wait(25);
      expect((mcp.status() as any).activeConnections).toBe(0);
      expect(closes).toBe(2);

      catalog = "changed";
      await expect(
        mcp.callFrozen(
          created.server.id,
          "lookup",
          { key: "z" },
          catalogRevision,
        ),
      ).rejects.toMatchObject({ code: "mcp.frozen_target_unavailable" });
      expect(connects).toBe(3);
      const updatedRevision = persistence
        .owner("integration-mcp")
        .get<McpConfig>(`server/${created.server.id}`)!.value.catalogRevision;
      expect(updatedRevision).not.toBe(catalogRevision);
      await mcp.stop(ctx("idle-stop"), created.server.id);
      expect(registrations).toHaveLength(0);
      await expect(
        mcp.callFrozen(created.server.id, "changed", {}, updatedRevision),
      ).rejects.toMatchObject({ code: "mcp.frozen_target_unavailable" });
      await wait(25);
      expect(connects).toBe(3);
      expect((mcp.status() as any).activeConnections).toBe(0);
    } finally {
      await mcp.close();
      persistence.close();
    }
  });
  it("preserves stopped MCP and QQ credential refs and frozen pins during a real Vault sweep", async () => {
    const { persistence, ctx } = setup();
    const directory = dirs[dirs.length - 1]!;
    const secrets = new SecretStore(
      join(directory, "secrets.sqlite"),
      persistence,
      {
        orphanGraceMs: 0,
        revisionTtlMs: 0,
      },
    );
    const mcpCredential = secrets.put("mcp-stopped", "mcp-private-token");
    const mcpEnvironment = secrets.put(
      "mcp-env-stopped",
      JSON.stringify({ KEY: "private" }),
    );
    const qqCredential = secrets.put("qq-stopped", "qq-private-token");
    const frozen = secrets.put("model-frozen", "frozen-private-token");
    secrets.retain(frozen.ref, frozen.revision, "model.invocation:pending");
    const orphan = secrets.put("abandoned-stage", "orphan-private-token");
    const mockSocket = {
      readyState: 1,
      send() {},
      close() {},
      once(event: string, cb: () => void) {
        if (event === "open") setTimeout(cb, 0);
        return this;
      },
      on() {
        return this;
      },
    } as unknown as QqSocket;
    const integrations = createIntegrations({
      persistence,
      secrets,
      dispatcher: { register: () => () => undefined },
      threads: () => ({}) as ThreadCoordinatorPort,
      spawnOrResolveChat: async () => ({
        threadId: "unused" as ThreadId,
        projectId: "project",
      }),
      commandContext: (operationId, actor) => ctx(operationId, actor),
      leases: { renew: async () => undefined, release: async () => undefined },
      webSocketFactory: () => mockSocket,
    });
    try {
      const mcpConfig: McpConfig = {
        id: "stopped-mcp",
        name: "Stopped server",
        transport: "stdio",
        command: "/usr/bin/env",
        args: [],
        autoStart: false,
        visibleByDefault: false,
        configRevision: "1",
        catalogRevision: "1",
        envRef: mcpEnvironment.ref,
        envRevision: mcpEnvironment.revision,
        credentialRef: mcpCredential.ref,
        credentialRevision: mcpCredential.revision,
        envKeys: ["KEY"],
        executionFingerprint: "fingerprint",
        tools: [],
        status: "stopped",
        lastError: null,
      };
      persistence
        .owner("integration-mcp")
        .put("server/stopped-mcp", mcpConfig, null);
      const qqConfig: QqConfig = {
        projectId: "project",
        executorTemplate: { kind: "host" },
        endpoint: "ws://127.0.0.1:1",
        privateEnabled: false,
        groupEnabled: false,
        privateAllowlist: [],
        groupAllowlist: [],
        accountId: "disabled-account",
        accessTokenRef: qqCredential.ref,
        accessTokenRevision: qqCredential.revision,
      };
      persistence.owner("integration-qq").put("config", qqConfig, null);
      const stoppedWithCredentials = integrations.secretReferences();
      expect(stoppedWithCredentials).toEqual(
        [mcpCredential.ref, mcpEnvironment.ref, qqCredential.ref].sort(),
      );

      expect(secrets.sweepOrphans(stoppedWithCredentials, 0)).toBe(1);
      await expect(secrets.resolve(mcpEnvironment.ref)).resolves.toMatchObject({
        value: JSON.stringify({ KEY: "private" }),
      });
      await expect(secrets.resolve(mcpCredential.ref)).resolves.toMatchObject({
        value: "mcp-private-token",
      });
      await expect(secrets.resolve(qqCredential.ref)).resolves.toMatchObject({
        value: "qq-private-token",
      });
      await expect(
        secrets.resolve(frozen.ref, frozen.revision),
      ).resolves.toMatchObject({
        value: "frozen-private-token",
      });
      expect(secrets.sweepOrphans(stoppedWithCredentials, 0)).toBe(0);
      secrets.release("model.invocation:pending");
      expect(secrets.sweepOrphans(stoppedWithCredentials, 0)).toBe(1);
      await expect(secrets.resolve(frozen.ref)).rejects.toMatchObject({
        code: "secret.unavailable",
      });
    } finally {
      await integrations.close();
      secrets.close();
      persistence.close();
    }
  });
  (process.env.PICO_INTEGRATION_SUBPROCESS_TESTS === "1" ? it : it.skip)(
    "speaks MCP initialize, tools/list, and tools/call over the real stdio SDK transport",
    async () => {
      const { persistence, ctx } = setup();
      const root = dirs[dirs.length - 1]!,
        serverPath = join(root, "fake-mcp-server.cjs");
      writeFileSync(
        serverPath,
        `const readline=require('node:readline');const rl=readline.createInterface({input:process.stdin});rl.on('line',line=>{if(!line)return;const m=JSON.parse(line);if(m.id===undefined)return;let result;if(m.method==='initialize')result={protocolVersion:m.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'fixture',version:'1'}};else if(m.method==='tools/list')result={tools:[{name:'echo',description:'Echo text',inputSchema:{type:'object',properties:{text:{type:'string'}},required:['text']}}]};else if(m.method==='tools/call')result={content:[{type:'text',text:m.params.arguments.text}],isError:false,structuredContent:{echo:m.params.arguments.text}};else result={};process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');});`,
      );
      const mcp = new McpManager({
        persistence,
        secrets,
        dispatcher: { register: () => () => undefined },
      });
      try {
        const result = (await mcp.create(ctx("stdio-create"), {
          name: "Protocol fixture",
          transport: "stdio",
          command: process.execPath,
          args: [serverPath],
          autoStart: false,
          visibleByDefault: true,
        })) as { server: { id: string; executionFingerprint: string } };
        await mcp.start(ctx("stdio-start"), result.server.id, {
          confirmExecutionFingerprint: result.server.executionFingerprint,
        });
        const server = mcp.list()[0] as {
          tools: Array<{ name: string }>;
          status: string;
        };
        expect(server.status).toBe("ready");
        expect(server.tools.map((t) => t.name)).toEqual(["echo"]);
        const config = persistence
          .owner("integration-mcp")
          .get<McpConfig>(`server/${result.server.id}`)!.value;
        await expect(
          mcp.callFrozen(
            result.server.id,
            "echo",
            { text: "hello" },
            config.catalogRevision,
          ),
        ).resolves.toMatchObject({
          content: [{ text: "hello" }],
          isError: false,
        });
      } finally {
        await mcp.close();
        persistence.close();
      }
    },
  );
  it("does not retry QQ outbound operations after their acknowledgement becomes unknown", async () => {
    const { persistence, ctx } = setup();
    let onMessage: ((data: Buffer) => void) | undefined,
      onClose: (() => void) | undefined;
    let socketWrites = 0,
      socketConnections = 0;
    const socket = {
      readyState: 1,
      send(data: string, callback?: (e?: Error) => void) {
        socketWrites++;
        const frame = JSON.parse(data) as { echo: string };
        callback?.();
        if (frame.echo === "op-1")
          setTimeout(
            () =>
              onMessage?.(
                Buffer.from(
                  JSON.stringify({
                    echo: frame.echo,
                    status: "ok",
                    retcode: 0,
                  }),
                ),
              ),
            0,
          );
      },
      close() {},
      once(event: string, cb: (e?: Error) => void) {
        if (event === "open") setTimeout(() => cb(), 0);
        return this;
      },
      on(event: string, cb: (...a: any[]) => void) {
        if (event === "message") onMessage = cb as (data: Buffer) => void;
        if (event === "close") onClose = cb as () => void;
        return this;
      },
    } as unknown as QqSocket;
    const threadId = "thread-qq" as ThreadId;
    const submitted: string[] = [];
    const threadCoordinator = {
      submit: (c: CommandContext, input: { messageId: string }) => {
        submitted.push(input.messageId);
        return {
          kind: "committed" as const,
          operation: {
            owner: {
              moduleId: "threads",
              entityType: "operation",
              entityId: c.operationId,
            },
            operationId: c.operationId,
          },
          value: {
            messageId: input.messageId,
            acceptedSeq: "1",
            inboxRevision: "1",
          },
          duplicate: false,
        };
      },
    } as unknown as ThreadCoordinatorPort;
    const options: QqAdapterOptions = {
      persistence,
      threads: () => threadCoordinator,
      resolveRoute: async (c) => ({ threadId, projectId: c.projectId }),
      commandContext: (operationId, actor) => ctx(operationId, actor),
      secrets,
      webSocketFactory: () => {
        socketConnections++;
        return socket;
      },
    };
    const qq = new QqAdapter(options);
    try {
      const configured = qq.configureWithContext(ctx("qq-config"), {
        projectId: "p1",
        executorTemplate: { kind: "host" },
        endpoint: "ws://127.0.0.1:1",
        privateEnabled: true,
        groupEnabled: false,
        privateAllowlist: ["42"],
        groupAllowlist: [],
        accessToken: "private-qq-token-value",
      });
      expect(configured.kind).toBe("committed");
      const savedConfig = persistence
        .owner("integration-qq")
        .get<QqConfig>("config")!.value;
      expect(JSON.stringify(savedConfig)).not.toContain(
        "private-qq-token-value",
      );
      expect(qq.configuration()).toMatchObject({ hasAccessToken: true });
      expect(JSON.stringify(qq.configuration())).not.toContain(
        "private-qq-token-value",
      );
      await qq.configureWithContext(ctx("qq-clear-token"), {
        projectId: "p1",
        executorTemplate: { kind: "host" },
        endpoint: "ws://127.0.0.1:1",
        privateEnabled: true,
        groupEnabled: false,
        privateAllowlist: ["42"],
        groupAllowlist: [],
        clearAccessToken: true,
      });
      expect(qq.configuration()).toMatchObject({ hasAccessToken: false });
      expect(secretValues.has(savedConfig.accessTokenRef!)).toBe(false);
      await qq.start();
      const accepted = await qq.accept({
        post_type: "message",
        message_type: "private",
        user_id: 42,
        message_id: 9,
        message: "hello",
      });
      expect(accepted.kind).toBe("committed");
      expect(submitted).toHaveLength(1);
      expect(qq.status()).toMatchObject({ receivedMessages: 1 });
      const replyTarget = {
        messageType: "private",
        userId: "42",
      } as JsonObject;
      const route = {
        threadId,
        projectId: "p1",
        chatId: "42",
        accountId: "default",
        replyTarget,
      } as JsonObject;
      const sent = await qq.send(route, "reply", "op-1");
      expect(sent).toMatchObject({ kind: "committed" });
      expect(socketWrites).toBe(1);
      const duplicate = await qq.send(route, "reply", "op-1");
      expect(duplicate.kind).toBe("committed");
      if (duplicate.kind === "committed")
        expect(duplicate.duplicate).toBe(true);
      expect(socketWrites).toBe(1);
      const uncertain = qq.send(route, "possibly sent", "op-2");
      onClose?.();
      const unknown = await uncertain;
      expect(unknown.kind).toBe("accepted");
      const repeatedUnknown = await qq.send(route, "possibly sent", "op-2");
      expect(repeatedUnknown.kind).toBe("accepted");
      expect(socketWrites).toBe(2);
      const connectionsBeforeReconnect = socketConnections;
      const reconnect = await qq.reconnect(ctx("qq-reconnect"));
      expect(reconnect.kind).toBe("committed");
      expect(socketConnections).toBe(connectionsBeforeReconnect + 1);
      const duplicateReconnect = await qq.reconnect(ctx("qq-reconnect"));
      expect(duplicateReconnect.kind).toBe("committed");
      if (duplicateReconnect.kind === "committed")
        expect(duplicateReconnect.duplicate).toBe(true);
      expect(socketConnections).toBe(connectionsBeforeReconnect + 1);
      expect(socketWrites).toBe(2);
      const blocked = await qq.accept({
        post_type: "message",
        message_type: "private",
        user_id: 99,
        message: "blocked",
      });
      expect(blocked.kind).toBe("rejected");
      expect(submitted).toHaveLength(1);
    } finally {
      await qq.close();
      persistence.close();
    }
  });
});
