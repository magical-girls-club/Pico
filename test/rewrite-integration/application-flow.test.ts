import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createApplication } from "../../src/application/index.js";
import { ApplicationConnections } from "../../src/application/connections.js";
import { SecretStore } from "../../src/application/secrets.js";
import type {
  ActorRef,
  JsonObject,
  CommandContext,
} from "../../src/contracts/common.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

it("runs a real Application Thread through a fake Provider and keeps message identity actor-bound", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-rewrite-integration-"));
  roots.push(root);
  let providerCalls = 0;
  const app = await createApplication({
    dataDirectory: root,
    fetch: async () => {
      providerCalls++;
      return new Response(
        `data: ${JSON.stringify({ id: "fixture-response", choices: [{ index: 0, finish_reason: "stop", delta: { content: "fixture answer" } }], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } })}\n\ndata: [DONE]\n\n`,
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  try {
    const ctx = (
      operationId: string,
      actor: ActorRef = { kind: "user", principalId: "user-A" },
    ): CommandContext => ({
      operationId,
      actor,
      receiverAuthority: app.persistence.authority,
      requiredContract: { name: "thread", major: 1 },
    });
    const providerId = "provider-fixture";
    const put = app.models.putProvider(
      ctx("provider-fixture"),
      {
        id: providerId,
        typeId: "openai-compatible",
        label: "Fixture",
        revision: "0",
        baseUrl: "http://fixture.invalid/v1",
        protocol: "chat-completions",
        models: ["fixture-model"],
      },
      [
        {
          id: "fixture-model",
          name: "Fixture Model",
          label: "Fixture Model",
          protocol: "chat-completions",
          supportsImages: false,
          parameterSchema: { type: "object", properties: {} },
        },
      ],
    );
    expect(put.kind).toBe("committed");
    const selection = {
      instanceId: providerId,
      modelId: "fixture-model",
      adapterId: "openai-chat-completions",
      parameters: {},
    };
    app.models.resolve(selection);
    const created = app.runtime.create(ctx("thread-create"), {
      threadId: "integration-thread",
      title: "Integration",
      modelSelection: selection,
    });
    if (created.kind !== "committed") throw new Error(JSON.stringify(created));
    const accepted = app.runtime.submit(ctx("message-submit"), {
      threadId: "integration-thread",
      messageId: "message-1",
      text: "hello",
      origin: { kind: "user" },
    });
    expect(accepted.kind).toBe("committed");
    const replay = app.runtime.submit(ctx("message-retry"), {
      threadId: "integration-thread",
      messageId: "message-1",
      text: "hello",
      origin: { kind: "user" },
    });
    expect(replay).toMatchObject({
      kind: "committed",
      value: accepted.kind === "committed" ? accepted.value : undefined,
    });
    const changedActor = app.runtime.submit(
      ctx("different-actor", { kind: "integration", principalId: "qq:chat-1" }),
      {
        threadId: "integration-thread",
        messageId: "message-1",
        text: "hello",
        origin: { kind: "user" },
      },
    );
    expect(changedActor).toMatchObject({
      kind: "rejected",
      error: { category: "conflict", code: "message.id_conflict" },
    });
    for (let i = 0; i < 200; i++) {
      const history = app.runtime.history("integration-thread");
      if (history.some((item) => item.kind === "assistant")) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(
      app.runtime
        .history("integration-thread")
        .some(
          (item) =>
            item.kind === "assistant" &&
            JSON.stringify(item.body).includes("fixture answer"),
        ),
    ).toBe(true);
    expect(providerCalls).toBe(1);
    expect(
      app.context.readView({ threadId: "integration-thread" }).units.length,
    ).toBeGreaterThanOrEqual(2);
  } finally {
    await app.close();
  }
});

it("does not apply a remembered user permission rule to a QQ integration actor", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-rewrite-permission-"));
  roots.push(root);
  const app = await createApplication({ dataDirectory: root });
  try {
    const context = (operationId: string): CommandContext => ({
      operationId,
      actor: { kind: "user", principalId: "user-A" },
      receiverAuthority: app.persistence.authority,
      requiredContract: { name: "permissions", major: 1 },
    });
    const threadId = "permission-scope-thread";
    const descriptor = app.builtins.runtimes
      .flatMap((runtime) => runtime.manifest.tools ?? [])
      .map((tool) => tool.descriptor)
      .find((tool) => tool.name === "goal_checkpoint");
    if (!descriptor) throw new Error("goal_checkpoint is not registered");
    const saved = app.services.permissions.setRules(context("user-grant"), {
      scope: { moduleId: "runtime", entityType: "thread", entityId: threadId },
      rules: [
        {
          toolId: descriptor.toolId,
          effect: "allow",
          source: "user",
          createdAt: new Date().toISOString(),
        },
      ],
    });
    expect(saved.kind).toBe("committed");
    const makeCall = (actor: CommandContext["actor"]) => ({
      executionId: "permission-execution",
      invocationId: "permission-invocation",
      batchId: "permission-batch",
      callId: "permission-call",
      actor,
      threadId,
      tool: descriptor,
      actualArguments: {
        action: "complete",
        result: "done",
        verification: "fixture",
      },
      inputDigest: { algorithm: "sha256" as const, value: "a".repeat(64) },
    });
    expect(
      app.services.permissions.check(
        makeCall({ kind: "user", principalId: "user-A" }),
      ).kind,
    ).toBe("allow");
    expect(
      app.services.permissions.check(
        makeCall({ kind: "integration", principalId: "qq:chat-1" }),
      ).kind,
    ).toBe("pending");
  } finally {
    await app.close();
  }
});

it("binds a Runtime operation receipt to the authenticated actor", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-rewrite-operation-"));
  roots.push(root);
  const app = await createApplication({ dataDirectory: root });
  try {
    const ctx = (
      operationId: string,
      actor: CommandContext["actor"],
    ): CommandContext => ({
      operationId,
      actor,
      receiverAuthority: app.persistence.authority,
      requiredContract: { name: "thread", major: 1 },
    });
    const put = app.models.putProvider(
      ctx("provider", { kind: "user", principalId: "owner" }),
      {
        id: "provider",
        typeId: "openai-compatible",
        label: "Fixture",
        revision: "0",
        baseUrl: "http://fixture.invalid/v1",
        protocol: "chat-completions",
        models: ["m"],
      },
      [
        {
          id: "m",
          name: "M",
          label: "M",
          protocol: "chat-completions",
          supportsImages: false,
          parameterSchema: { type: "object" },
        },
      ],
    );
    expect(put.kind).toBe("committed");
    const selection = {
      instanceId: "provider",
      modelId: "m",
      adapterId: "openai-chat-completions",
      parameters: {},
    };
    expect(
      app.runtime.create(
        ctx("create", { kind: "user", principalId: "owner" }),
        {
          threadId: "operation-thread",
          title: "Operation",
          modelSelection: selection,
        },
      ).kind,
    ).toBe("committed");
    const intent = {
      threadId: "operation-thread",
      messageId: "same-message",
      text: "same body",
      origin: { kind: "user" },
    };
    const accepted = app.runtime.submit(
      ctx("reused-operation", { kind: "user", principalId: "owner" }),
      intent,
    );
    expect(accepted.kind).toBe("committed");
    const replayedByOtherActor = app.runtime.submit(
      ctx("reused-operation", {
        kind: "integration",
        principalId: "qq:chat-1",
      }),
      intent,
    );
    expect(replayedByOtherActor).toMatchObject({
      kind: "rejected",
      error: { category: "conflict", code: "operation.intent_conflict" },
    });
  } finally {
    await app.close();
  }
});

it("binds ThreadLifecycle create receipts before managed-environment work", async () => {
  const root = await mkdtemp(
    join(tmpdir(), "pico-rewrite-lifecycle-envelope-"),
  );
  roots.push(root);
  const app = await createApplication({
    dataDirectory: root,
    fetch: async (url, init) => {
      if (String(url).endsWith("/info"))
        return Response.json({
          protocol: { name: "pico.executor", major: 1 },
          authority: {
            executorInstallationId: "fixture-agent",
            recoveryEpoch: "epoch-1",
          },
          defaultWorkspace: {
            workspaceId: "fixture-workspace",
            rootPath: "/workspace",
            pathFlavor: "posix",
            filesystemMode: "scoped",
            configurationRevision: "1",
          },
        });
      if (String(url).endsWith("/workspace/validate"))
        return Response.json(JSON.parse(String(init?.body)));
      throw new Error(`Unexpected fixture request: ${String(url)}`);
    },
  });
  try {
    const ctx = (
      operationId: string,
      principalId = "owner-A",
    ): CommandContext => ({
      operationId,
      actor: { kind: "user", principalId },
      receiverAuthority: app.persistence.authority,
      requiredContract: { name: "pico.application", major: 1 },
    });
    const provider = app.models.putProvider(
      ctx("lifecycle-provider"),
      {
        id: "lifecycle-provider",
        typeId: "openai-compatible",
        label: "Lifecycle Fixture",
        revision: "0",
        baseUrl: "https://provider.example.invalid/v1",
        protocol: "chat-completions",
        models: ["model"],
      },
      [
        {
          id: "model",
          name: "Model",
          label: "Model",
          protocol: "chat-completions",
          supportsImages: false,
          parameterSchema: { type: "object" },
        },
      ],
    );
    expect(provider.kind).toBe("committed");
    const connection = app.state.executorConnections.put(ctx("connection"), {
      id: "lifecycle-connection",
      name: "Remote Fixture",
      endpointUrl: "https://executor.example.invalid",
      workspaceRoot: "/workspace",
      createdAt: new Date().toISOString(),
      credentialConfigured: false,
      revision: "0",
    });
    expect(connection.kind).toBe("committed");
    const input = {
      threadId: "lifecycle-thread",
      title: "Lifecycle",
      executorKind: "remote" as const,
      remoteConnectionId: "lifecycle-connection",
      remoteWorkspacePath: "/workspace/project",
    };
    const created = await app.threadLifecycle.create(
      ctx("lifecycle-operation"),
      input,
    );
    expect(created.kind).toBe("committed");
    expect(
      await app.threadLifecycle.create(ctx("lifecycle-operation"), input),
    ).toMatchObject({ kind: "committed", duplicate: true });
    expect(
      await app.threadLifecycle.create(
        ctx("lifecycle-operation", "owner-B"),
        input,
      ),
    ).toMatchObject({ kind: "rejected", error: { code: "operation.intent" } });
  } finally {
    await app.close();
  }
});

it("binds connection and credential receipts to actor and canonical request content", async () => {
  const root = await mkdtemp(
    join(tmpdir(), "pico-rewrite-connection-envelope-"),
  );
  roots.push(root);
  const app = await createApplication({ dataDirectory: root });
  const secrets = new SecretStore(join(root, "connection-secrets.sqlite"));
  const connections = new ApplicationConnections(
    app.persistence,
    app.state,
    secrets,
  );
  try {
    const ctx = (principalId = "owner-A"): CommandContext => ({
      operationId: "connection-operation",
      actor: { kind: "user", principalId },
      receiverAuthority: app.persistence.authority,
      requiredContract: { name: "pico.application", major: 1 },
    });
    const first = connections.upsert(ctx(), undefined, {
      name: "Executor",
      endpointUrl: "https://executor.example.invalid",
      workspaceRoot: "/workspace",
      accessToken: "fixture-token",
    });
    expect(first.kind).toBe("committed");
    expect(
      connections.upsert(ctx(), undefined, {
        accessToken: "fixture-token",
        workspaceRoot: "/workspace",
        endpointUrl: "https://executor.example.invalid",
        name: "Executor",
      }),
    ).toMatchObject({ kind: "committed", duplicate: true });
    expect(
      connections.upsert(ctx("owner-B"), undefined, {
        name: "Executor",
        endpointUrl: "https://executor.example.invalid",
        workspaceRoot: "/workspace",
        accessToken: "fixture-token",
      }),
    ).toMatchObject({
      kind: "rejected",
      error: { code: "operation.intent" },
    });
  } finally {
    secrets.close();
    await app.close();
  }
});

it("binds Application, Plugin State, Permission, MCP, and QQ receipts to their command envelope", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-rewrite-owner-receipts-"));
  roots.push(root);
  const app = await createApplication({ dataDirectory: root });
  try {
    const ctx = (
      operationId: string,
      actor: CommandContext["actor"] = { kind: "user", principalId: "owner-A" },
      contract = "pico.application",
    ): CommandContext => ({
      operationId,
      actor,
      receiverAuthority: app.persistence.authority,
      requiredContract: { name: contract, major: 1 },
    });

    const appWrite = app.state.set(ctx("app-envelope"), "fixture", {
      a: 1,
      b: 2,
    });
    expect(appWrite.kind).toBe("committed");
    expect(
      app.state.set(ctx("app-envelope"), "fixture", { b: 2, a: 1 }),
    ).toMatchObject({ kind: "committed", duplicate: true });
    expect(
      app.state.set(
        ctx("app-envelope", { kind: "user", principalId: "owner-B" }),
        "fixture",
        { a: 1, b: 2 },
      ),
    ).toMatchObject({ kind: "rejected", error: { code: "operation.intent" } });
    expect(
      app.state.set(
        ctx(
          "app-envelope",
          { kind: "user", principalId: "owner-A" },
          "different.contract",
        ),
        "fixture",
        { a: 1, b: 2 },
      ),
    ).toMatchObject({ kind: "rejected", error: { code: "operation.intent" } });

    const stale = ctx("stale-envelope");
    stale.receiverAuthority = {
      ...app.persistence.authority,
      recoveryEpoch: "old-epoch",
    };
    expect(app.state.set(stale, "stale", true)).toMatchObject({
      kind: "rejected",
      error: { code: "authority.changed" },
    });
    expect(app.state.set(ctx("stale-envelope"), "stale", true).kind).toBe(
      "committed",
    );
    const invalidContract = ctx("invalid-contract-envelope");
    invalidContract.requiredContract = {
      name: "pico.application",
      major: 2,
    };
    expect(app.state.set(invalidContract, "contract", true)).toMatchObject({
      kind: "rejected",
      error: { code: "command.context_invalid" },
    });
    expect(
      app.state.set(ctx("invalid-contract-envelope"), "contract", true).kind,
    ).toBe("committed");

    const disabled = app.plugins.setEnabled(
      ctx("host-envelope", undefined, "pico.plugin-host"),
      "pico.deepsea-theme",
      false,
    );
    expect(disabled.kind).toBe("committed");
    expect(
      app.plugins.setEnabled(
        ctx("host-envelope", undefined, "pico.plugin-host"),
        "pico.deepsea-theme",
        false,
      ),
    ).toMatchObject({ kind: "committed", duplicate: true });
    expect(
      app.plugins.setEnabled(
        ctx(
          "host-envelope",
          { kind: "user", principalId: "owner-B" },
          "pico.plugin-host",
        ),
        "pico.deepsea-theme",
        false,
      ),
    ).toMatchObject({
      kind: "rejected",
      error: { code: "operation.intent_conflict" },
    });

    const providerInput = {
      id: "owner-provider",
      typeId: "openai-compatible" as const,
      label: "Owner Fixture",
      revision: "0" as const,
      baseUrl: "https://provider.example.invalid/v1",
      protocol: "chat-completions" as const,
      models: ["model"],
    };
    const providerModels = [
      {
        id: "model",
        name: "Model",
        label: "Model",
        protocol: "chat-completions" as const,
        supportsImages: false,
        parameterSchema: { type: "object" },
      },
    ];
    expect(
      app.models.putProvider(
        ctx("model-envelope", undefined, "model"),
        providerInput,
        providerModels,
      ).kind,
    ).toBe("committed");
    expect(
      app.models.putProvider(
        ctx("model-envelope", undefined, "model"),
        providerInput,
        providerModels,
      ),
    ).toMatchObject({ kind: "committed", duplicate: true });
    expect(
      app.models.putProvider(
        ctx(
          "model-envelope",
          { kind: "user", principalId: "owner-B" },
          "model",
        ),
        providerInput,
        providerModels,
      ),
    ).toMatchObject({
      kind: "rejected",
      error: { code: "model.provider_operation_conflict" },
    });

    const goal = {
      text: "Goal",
      constraints: "",
      completionCriteria: "Check",
      status: "active",
      recentProgress: [],
    };
    const pluginWrite = app.services.state.put(ctx("plugin-envelope"), {
      pluginId: "pico.goal",
      key: "thread/envelope",
      schemaId: "goal.v1",
      value: goal,
      expectedRevision: null,
    });
    expect(pluginWrite.kind).toBe("committed");
    expect(
      app.services.state.put(ctx("plugin-envelope"), {
        pluginId: "pico.goal",
        key: "thread/envelope",
        schemaId: "goal.v1",
        value: goal,
        expectedRevision: null,
      }),
    ).toMatchObject({ kind: "committed", duplicate: true });
    expect(
      app.services.state.put(
        ctx("plugin-envelope", { kind: "user", principalId: "owner-B" }),
        {
          pluginId: "pico.goal",
          key: "thread/envelope",
          schemaId: "goal.v1",
          value: goal,
          expectedRevision: null,
        },
      ),
    ).toMatchObject({
      kind: "rejected",
      error: { code: "operation.intent_conflict" },
    });

    const rules = [
      {
        toolId: "tool.fixture",
        effect: "allow" as const,
        source: "user" as const,
        createdAt: "2026-11-03T00:00:00.000Z",
      },
    ];
    expect(
      app.services.permissions.setRules(
        ctx("permission-envelope", undefined, "permissions"),
        {
          scope: {
            moduleId: "runtime",
            entityType: "thread",
            entityId: "fixture",
          },
          rules,
        },
      ).kind,
    ).toBe("committed");
    expect(
      app.services.permissions.setRules(
        ctx("permission-envelope", undefined, "permissions"),
        {
          scope: {
            moduleId: "runtime",
            entityType: "thread",
            entityId: "fixture",
          },
          rules,
        },
      ),
    ).toMatchObject({ kind: "committed", duplicate: true });
    expect(
      app.services.permissions.setRules(
        ctx(
          "permission-envelope",
          { kind: "user", principalId: "owner-B" },
          "permissions",
        ),
        {
          scope: {
            moduleId: "runtime",
            entityType: "thread",
            entityId: "fixture",
          },
          rules,
        },
      ),
    ).toMatchObject({
      kind: "rejected",
      error: { code: "operation.intent_conflict" },
    });

    const mcpInput = {
      name: "Fixture MCP",
      transport: "streamable-http",
      url: "https://mcp.example.invalid/rpc",
    };
    await app.mcp.create(ctx("mcp-envelope", undefined, "mcp"), mcpInput);
    await expect(
      app.mcp.create(
        ctx("mcp-envelope", { kind: "user", principalId: "owner-B" }, "mcp"),
        mcpInput,
      ),
    ).rejects.toMatchObject({ code: "operation.intent_conflict" });

    const qqInput = {
      projectId: "fixture-project",
      executorTemplate: {},
      endpoint: "ws://127.0.0.1:1",
      privateEnabled: false,
      groupEnabled: false,
    };
    expect(
      app.services.integrations!.qq!.configureWithContext!(
        ctx("qq-envelope", undefined, "qq"),
        qqInput,
      ).kind,
    ).toBe("committed");
    expect(
      app.services.integrations!.qq!.configureWithContext!(
        ctx("qq-envelope", undefined, "qq"),
        qqInput,
      ),
    ).toMatchObject({ kind: "committed", duplicate: true });
    expect(
      app.services.integrations!.qq!.configureWithContext!(
        ctx("qq-envelope", { kind: "user", principalId: "owner-B" }, "qq"),
        qqInput,
      ),
    ).toMatchObject({
      kind: "rejected",
      error: { code: "operation.intent_conflict" },
    });
  } finally {
    await app.close();
  }
});

it("continues for an active Goal but never schedules from Todo state alone", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-rewrite-goal-todo-"));
  roots.push(root);
  const app = await createApplication({ dataDirectory: root });
  try {
    const actor: ActorRef = { kind: "user", principalId: "user-A" };
    const request = (
      operationId: string,
      method: "POST" | "PUT",
      path: string,
      body: JsonObject,
    ) => ({
      method,
      path,
      body,
      query: {},
      params: {},
      actor,
      context: {
        operationId,
        actor,
        receiverAuthority: app.persistence.authority,
        requiredContract: { name: "pico.application", major: 1 },
      },
    });
    const threadId = "goal-todo-thread";
    const modelContext: CommandContext = {
      operationId: "todo-provider",
      actor,
      receiverAuthority: app.persistence.authority,
      requiredContract: { name: "model", major: 1 },
    };
    expect(
      app.models.putProvider(
        modelContext,
        {
          id: "todo-provider",
          typeId: "openai-compatible",
          label: "Fixture",
          revision: "0",
          baseUrl: "http://fixture.invalid/v1",
          protocol: "chat-completions",
          models: ["m"],
        },
        [
          {
            id: "m",
            name: "M",
            label: "M",
            protocol: "chat-completions",
            supportsImages: false,
            parameterSchema: { type: "object" },
          },
        ],
      ).kind,
    ).toBe("committed");
    expect(
      app.runtime.create(
        {
          ...modelContext,
          operationId: "todo-thread-create",
          requiredContract: { name: "thread", major: 1 },
        },
        {
          threadId,
          title: "Goal Todo",
          modelSelection: {
            instanceId: "todo-provider",
            modelId: "m",
            adapterId: "openai-chat-completions",
            parameters: {},
          },
        },
      ).kind,
    ).toBe("committed");
    await app.plugins.route(
      "pico.todo",
      request("todo-add", "POST", "/edit", {
        threadId,
        expectedRevision: "0",
        operations: [{ op: "add", id: "task-1", title: "Do planned task" }],
      }),
    );
    expect(
      app.builtins.continuation.boundary({
        threadId,
        closedInvocationId: "todo-only",
      }),
    ).toMatchObject({ required: false, sources: [] });
    await app.plugins.route(
      "pico.goal",
      request("goal-save", "PUT", "/goal", {
        threadId,
        text: "Reach the goal",
        constraints: "",
        completionCriteria: "Verify it",
        status: "active",
        recentProgress: [],
      }),
    );
    expect(
      (
        await app.builtins.continuation.boundary({
          threadId,
          closedInvocationId: "active-goal",
        })
      ).required,
    ).toBe(true);
    await app.plugins.route(
      "pico.goal",
      request("goal-pause", "POST", "/goal/action", {
        threadId,
        action: "pause",
      }),
    );
    expect(
      app.builtins.continuation.boundary({
        threadId,
        closedInvocationId: "paused-goal",
      }),
    ).toMatchObject({ required: false, sources: [] });
  } finally {
    await app.close();
  }
});
