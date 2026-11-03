import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import { SQLitePersistence } from "../../src/persistence/index.js";
import { ApplicationStateOwner } from "../../src/application/state.js";
import { ThreadLifecycle } from "../../src/application/lifecycle.js";
import type {
  CommandContext,
  CommandReply,
} from "../../src/contracts/common.js";
import type {
  ThreadCoordinatorPort,
  ThreadView,
} from "../../src/runtime/contracts.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});

const selection = {
  instanceId: "provider-1",
  modelId: "model-1",
  adapterId: "chat-completions",
  parameters: {},
};

function context(
  persistence: SQLitePersistence,
  operationId: string,
  actor: CommandContext["actor"] = { principalId: "user-1", kind: "user" },
): CommandContext {
  return {
    operationId,
    actor,
    receiverAuthority: persistence.authority,
    requiredContract: { name: "pico.application", major: 1 },
  };
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "pico-app-lifecycle-"));
  roots.push(root);
  const persistence = new SQLitePersistence({
    path: join(root, "runtime.sqlite"),
  });
  const state = new ApplicationStateOwner(persistence);
  const threads = new Map<string, ThreadView>();
  const archives = persistence.owner("runtime.test-archives");
  const messages = new Map<string, unknown>();
  let failAfterMessageAccept = false;
  let archiveFailure: string | undefined;
  let createCount = 0;
  let failHostBootstrap = false;
  const runtime: any = {
    create: (ctx: CommandContext, input: any) => {
      createCount++;
      const previous = threads.get(input.threadId);
      if (previous) return committed(ctx, previous, true);
      const view: ThreadView = {
        threadId: input.threadId,
        title: input.title,
        revision: "1" as any,
        branchId: `branch-${input.threadId}`,
        loopEpoch: "0" as any,
        displayState: "idle",
        blockers: [],
        inboxWatermark: "0" as any,
        modelSelection: structuredClone(input.modelSelection),
        createdAt: new Date().toISOString(),
        archived: false,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        bindingRef: input.bindingRef,
      };
      threads.set(input.threadId, view);
      return committed(ctx, view);
    },
    get: (id: string) => {
      const value = threads.get(id);
      return value ? { kind: "found", value } : { kind: "not_found" };
    },
    submit: (_ctx: CommandContext, input: any) => {
      const previous = messages.get(input.messageId);
      if (previous) return previous;
      const reply = {
        kind: "committed",
        operation: {
          owner: {
            moduleId: "runtime",
            entityType: "message",
            entityId: input.messageId,
          },
          operationId: input.messageId,
        },
        value: {
          messageId: input.messageId,
          acceptedSeq: "1",
          inboxRevision: "1",
        },
        duplicate: false,
      };
      messages.set(input.messageId, reply);
      if (failAfterMessageAccept) {
        failAfterMessageAccept = false;
        throw new Error("simulated_lost_reply");
      }
      return reply;
    },
    inboxPendingIds: () => [],
    executionViews: () => [],
    archive: (ctx: CommandContext, id: string) => {
      if (archiveFailure === id)
        return {
          kind: "rejected",
          error: {
            category: "busy",
            code: "runtime.archive_busy",
            message: "Busy",
          },
        };
      archives.put(id, { archived: true }, null);
      const old = threads.get(id);
      if (old)
        threads.set(id, { ...old, archived: true, displayState: "archived" });
      return committed(ctx, threads.get(id)!);
    },
  } as unknown as ThreadCoordinatorPort;
  const configs = new Map<string, any>();
  let hostCreates = 0;
  const environments: any = {
    configs: { get: (id: string) => configs.get(id) },
    createHost: (_ctx: CommandContext, input: any) => {
      hostCreates++;
      if (failHostBootstrap) {
        failHostBootstrap = false;
        throw new Error("simulated_host_config_failure");
      }
      const value = { ...input, kind: "host", enabled: true, revision: "1" };
      configs.set(input.id, { value, revision: "1" });
      return configs.get(input.id);
    },
    createRemote: (_ctx: CommandContext, input: any) => {
      const value = {
        ...input,
        kind: "remote-host",
        enabled: true,
        revision: "1",
      };
      configs.set(input.id, { value, revision: "1" });
      return configs.get(input.id);
    },
  };
  const models: any = {
    resolve: (value: unknown) => value,
    listCatalog: () => ({
      models: [
        {
          instance: { id: "provider-1" },
          model: { id: "model-1", protocol: "chat-completions" },
        },
      ],
    }),
    listModelAdapters: () => [
      { id: "chat-completions", protocols: ["chat-completions"] },
    ],
  };
  const artifactDirectory = join(root, "artifact");
  await mkdir(artifactDirectory, { recursive: true });
  const artifactPath = join(artifactDirectory, "main.mjs");
  const bytes = Buffer.from("// temporary test Agent artifact\n");
  await writeFile(artifactPath, bytes);
  await writeFile(
    join(artifactDirectory, "manifest.json"),
    JSON.stringify({
      format: "pico.executor.release",
      artifact: "main.mjs",
      version: "0.3.0-rewrite+test",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      byteLength: String(bytes.length),
    }),
  );
  const remoteRequests: Array<{ path: string; body?: any }> = [];
  const lifecycle = new ThreadLifecycle({
    persistence,
    state,
    runtime,
    models,
    environments,
    dataDirectory: join(root, "data"),
    agentPath: artifactPath,
    releaseCatalog: join(root, "catalog"),
    hostPort: 18787,
    executorFetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname === "/info") {
        remoteRequests.push({ path: url.pathname });
        return new Response(
          JSON.stringify({
            protocol: { name: "pico.executor", major: 1 },
            authority: {
              executorInstallationId: "remote-install",
              recoveryEpoch: "epoch-1",
            },
            defaultWorkspace: {
              workspaceId: "remote-workspace",
              rootPath: "/agent/work",
              pathFlavor: "posix",
              filesystemMode: "host",
              configurationRevision: "cfg-7",
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/workspace/validate") {
        const request = JSON.parse(String(init?.body));
        remoteRequests.push({ path: url.pathname, body: request });
        return new Response(JSON.stringify(request), {
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", { status: 404 });
    },
  });
  return {
    root,
    persistence,
    state,
    runtime,
    lifecycle,
    threads,
    messages,
    configs,
    remoteRequests,
    archives,
    setFailAfterMessageAccept: (value: boolean) => {
      failAfterMessageAccept = value;
    },
    setHostFailure: (value: boolean) => {
      failHostBootstrap = value;
    },
    setArchiveFailure: (value: string | undefined) => {
      archiveFailure = value;
    },
    getCreateCount: () => createCount,
    getHostCreates: () => hostCreates,
    close: () => persistence.close(),
  };
}

function committed<T>(
  ctx: CommandContext,
  value: T,
  duplicate = false,
): CommandReply<T> {
  return {
    kind: "committed",
    operation: {
      owner: {
        moduleId: "runtime",
        entityType: "command",
        entityId: ctx.operationId,
      },
      operationId: ctx.operationId,
    },
    value,
    duplicate,
  };
}

it("single-flights first managed Host bootstrap across distinct concurrent Thread operations", async () => {
  const f = await fixture();
  try {
    const create = (operationId: string, threadId: string) =>
      f.lifecycle.create(context(f.persistence, operationId), {
        threadId,
        title: threadId,
        executorKind: "host",
        selection,
      });
    const [a, b] = await Promise.all([
      create("create-a", "thread-a"),
      create("create-b", "thread-b"),
    ]);
    expect(a.kind).toBe("committed");
    expect(b.kind).toBe("committed");
    expect(f.getHostCreates()).toBe(1);
    expect(f.configs.has("managed-host")).toBe(true);
    expect(f.state.bindings.get("thread-thread-a")?.environmentId).toBe(
      "managed-host",
    );
    expect(f.state.bindings.get("thread-thread-b")?.environmentId).toBe(
      "managed-host",
    );
  } finally {
    f.close();
  }
});

it("creates Chat without an Executor environment or local workspace", async () => {
  const f = await fixture();
  try {
    const reply = await f.lifecycle.create(
      context(f.persistence, "chat-create"),
      {
        threadId: "chat-one",
        title: "Chat",
        executorKind: "runtime",
        selection,
      },
    );
    expect(reply.kind).toBe("committed");
    expect(f.state.bindings.get("thread-chat-one")).toMatchObject({
      kind: "runtime",
      label: "Chat",
      workspacePath: "",
    });
    expect(
      f.state.bindings.get("thread-chat-one")?.environmentId,
    ).toBeUndefined();
    expect(f.configs.size).toBe(0);
    expect(f.state.threadMetadata.get("chat-one")?.workspacePath).toBe("");
  } finally {
    f.close();
  }
});

it("uses the remote Agent declared default workspace and validates it before binding", async () => {
  const f = await fixture();
  try {
    f.state.executorConnections.put(
      context(f.persistence, "remote-connection"),
      {
        id: "remote-1",
        name: "Remote",
        endpointUrl: "http://executor.invalid",
        workspaceRoot: "C:\\not-the-agent-root",
        createdAt: new Date().toISOString(),
        credentialConfigured: false,
        revision: "1" as any,
      },
    );
    const reply = await f.lifecycle.create(
      context(f.persistence, "remote-create"),
      {
        threadId: "remote-one",
        title: "Remote",
        executorKind: "remote",
        remoteConnectionId: "remote-1",
        selection,
      },
    );
    expect(reply.kind).toBe("committed");
    expect(f.remoteRequests.map((request) => request.path)).toEqual([
      "/info",
      "/workspace/validate",
    ]);
    expect(f.remoteRequests[1]?.body).toMatchObject({
      workspaceId: "remote-workspace",
      configurationRevision: "cfg-7",
      location: { pathFlavor: "posix", rootPath: "/agent/work" },
    });
    expect(f.state.threadMetadata.get("remote-one")?.workspacePath).toBe(
      "/agent/work",
    );
    expect(
      f.state.threadMetadata.get("remote-one")?.validatedWorkspace,
    ).toMatchObject({
      authority: {
        executorInstallationId: "remote-install",
        recoveryEpoch: "epoch-1",
      },
      workspaceId: "remote-workspace",
      configurationRevision: "cfg-7",
      location: { pathFlavor: "posix", rootPath: "/agent/work" },
    });
    expect(f.state.bindings.get("thread-remote-one")).toMatchObject({
      kind: "remote-host",
      connectionId: "remote-1",
    });
    const firstBinding = f.state.bindings.get("thread-remote-one")!;
    const firstEnvironment = f.configs.get(firstBinding.environmentId!)!.value;
    const connection = f.state.executorConnections.get("remote-1")!;
    f.state.executorConnections.put(
      context(f.persistence, "remote-profile-edit"),
      {
        ...connection,
        endpointUrl: "http://new-executor.invalid",
      },
      connection.revision,
    );
    const edited = f.state.executorConnections.get("remote-1")!;
    const next = await f.lifecycle.create(
      context(f.persistence, "remote-new-profile-thread"),
      {
        threadId: "remote-two",
        title: "Remote v2",
        executorKind: "remote",
        remoteConnectionId: "remote-1",
        selection,
      },
    );
    expect(next.kind).toBe("committed");
    const nextBinding = f.state.bindings.get("thread-remote-two")!;
    expect(nextBinding.environmentId).not.toBe(firstBinding.environmentId);
    expect(f.configs.get(firstBinding.environmentId!)?.value.endpoint).toBe(
      firstEnvironment.endpoint,
    );
    expect(f.configs.get(nextBinding.environmentId!)?.value.endpoint).toBe(
      edited.endpointUrl,
    );

    f.state.projects.create(context(f.persistence, "remote-project-create"), {
      id: "project-remote",
      name: "Remote Project",
    });
    const projectThread = await f.lifecycle.create(
      context(f.persistence, "remote-project-thread"),
      {
        threadId: "remote-project-thread",
        projectId: "project-remote",
        title: "Project remote",
        executorKind: "remote",
        remoteConnectionId: "remote-1",
        remoteWorkspacePath: "/agent/project",
        selection,
      },
    );
    expect(projectThread.kind).toBe("committed");
    expect(
      f.state.threadMetadata.get("remote-project-thread")?.validatedWorkspace
        ?.location.rootPath,
    ).toBe("/agent/project");
  } finally {
    f.close();
  }
});

it("reuses committed create receipts for same-operation retries and reuses an existing Host config", async () => {
  const f = await fixture();
  try {
    const input = {
      threadId: "thread-one",
      title: "One",
      executorKind: "host" as const,
      selection,
    };
    const first = await f.lifecycle.create(
      context(f.persistence, "same-op"),
      input,
    );
    const retry = await f.lifecycle.create(
      context(f.persistence, "same-op"),
      input,
    );
    expect(first.kind).toBe("committed");
    expect(retry).toMatchObject({ kind: "committed", duplicate: true });
    expect(f.getCreateCount()).toBe(1);
    const next = await f.lifecycle.create(context(f.persistence, "other-op"), {
      ...input,
      threadId: "thread-two",
      title: "Two",
    });
    expect(next.kind).toBe("committed");
    expect(f.getHostCreates()).toBe(1);
  } finally {
    f.close();
  }
});

it("does not persist a rejected create receipt, allowing the same intent to retry after bootstrap failure", async () => {
  const f = await fixture();
  try {
    const input = {
      threadId: "retry-thread",
      title: "Retry",
      executorKind: "host" as const,
      selection,
    };
    f.setHostFailure(true);
    const first = await f.lifecycle.create(
      context(f.persistence, "retry-create"),
      input,
    );
    expect(first).toMatchObject({ kind: "rejected" });
    const retry = await f.lifecycle.create(
      context(f.persistence, "retry-create"),
      input,
    );
    expect(retry).toMatchObject({ kind: "committed" });
    expect(f.state.threadMetadata.get("retry-thread")).toBeDefined();
  } finally {
    f.close();
  }
});

it("spawn inherits application project, binding, model selection and tool visibility, with message retry on the same Child", async () => {
  const f = await fixture();
  try {
    const parentCreate = await f.lifecycle.create(
      context(f.persistence, "parent-create"),
      {
        threadId: "parent",
        title: "Parent",
        executorKind: "host",
        selection,
      },
    );
    expect(parentCreate.kind).toBe("committed");
    f.state.projects.create(context(f.persistence, "project-create"), {
      id: "application-project",
      name: "Project",
    });
    const binding = f.state.bindings.get("thread-parent")!;
    f.state.threadMetadata.put(context(f.persistence, "metadata-project"), {
      ...f.state.threadMetadata.get("parent")!,
      projectId: "application-project",
    });
    f.state.set(context(f.persistence, "parent-tools"), "thread-tools:parent", {
      search_files: false,
      read_file: true,
    });
    const parentRuntime = f.threads.get("parent")!;
    f.threads.set("parent", {
      ...parentRuntime,
      projectId: "stale-runtime-project",
      modelSelection: { ...selection, modelId: "runtime-current-model" },
    });
    f.setFailAfterMessageAccept(true);
    const spawnContext = context(f.persistence, "spawn-operation", {
      principalId: "agent-parent",
      kind: "agent",
      originOwner: {
        moduleId: "runtime",
        entityType: "thread",
        entityId: "parent",
      },
    });
    const spawnInput = {
      parentThreadId: "parent",
      title: "Child",
      message: "start",
    };
    await expect(f.lifecycle.spawn(spawnContext, spawnInput)).rejects.toThrow(
      "simulated_lost_reply",
    );
    const retried = await f.lifecycle.spawn(spawnContext, spawnInput);
    expect(retried).toMatchObject({ kind: "committed", duplicate: true });
    const childId = (retried as any).value.threadId as string;
    expect(f.getCreateCount()).toBe(2);
    expect(f.messages.size).toBe(1);
    expect(f.state.threadMetadata.get(childId)).toMatchObject({
      projectId: "application-project",
      bindingRef: binding.id,
      workspacePath: f.state.threadMetadata.get("parent")?.workspacePath,
      parentThreadId: "parent",
    });
    expect(f.threads.get(childId)?.modelSelection.modelId).toBe(
      "runtime-current-model",
    );
    expect(f.state.get(`thread-tools:${childId}`)).toEqual({
      search_files: false,
      read_file: true,
    });
    const denied = await f.lifecycle.spawn(
      context(f.persistence, "bad-origin", {
        principalId: "agent-other",
        kind: "agent",
        originOwner: {
          moduleId: "runtime",
          entityType: "thread",
          entityId: "someone-else",
        },
      }),
      spawnInput,
    );
    expect(denied).toMatchObject({
      kind: "rejected",
      error: { code: "thread.parent_scope" },
    });
  } finally {
    f.close();
  }
});

it("rejects subtree deletion when any descendant has an unknown effect without changing metadata or archives", async () => {
  const f = await fixture();
  try {
    await f.lifecycle.create(context(f.persistence, "root-create"), {
      threadId: "root",
      title: "Root",
      executorKind: "host",
      selection,
    });
    await f.lifecycle.create(context(f.persistence, "child-create"), {
      threadId: "child",
      title: "Child",
      executorKind: "host",
      selection,
      parentThreadId: "root",
      inheritBinding: "thread-root",
    });
    f.threads.set("child", {
      ...f.threads.get("child")!,
      displayState: "running",
      activeStepId: "model-step",
    });
    const active = await f.lifecycle.delete(
      context(f.persistence, "delete-active"),
      { threadId: "root" },
    );
    expect(active).toMatchObject({
      kind: "rejected",
      error: { code: "thread.subtree_busy" },
    });
    const { activeStepId: _activeStep, ...idleChild } = f.threads.get("child")!;
    f.threads.set("child", { ...idleChild, displayState: "model_error" });
    (f.runtime as any).executionViews = (id: string) =>
      id === "child"
        ? [
            {
              executionId: "unknown-exec",
              state: "unknown",
              invocationId: "i",
              threadId: id,
              kind: "tool",
            },
          ]
        : [];
    const before = f.state.threadMetadata
      .list()
      .map((row) => [row.threadId, row.revision, row.hiddenAt]);
    const reply = await f.lifecycle.delete(
      context(f.persistence, "delete-busy"),
      { threadId: "root" },
    );
    expect(reply).toMatchObject({
      kind: "rejected",
      error: { category: "busy", code: "thread.subtree_effect_unknown" },
    });
    expect(
      f.state.threadMetadata
        .list()
        .map((row) => [row.threadId, row.revision, row.hiddenAt]),
    ).toEqual(before);
    expect(f.archives.list()).toHaveLength(0);
  } finally {
    f.close();
  }
});

it("rolls back every archive and hide when a later descendant archive fails", async () => {
  const f = await fixture();
  try {
    await f.lifecycle.create(context(f.persistence, "root-create"), {
      threadId: "root",
      title: "Root",
      executorKind: "host",
      selection,
    });
    await f.lifecycle.create(context(f.persistence, "child-create"), {
      threadId: "child",
      title: "Child",
      executorKind: "host",
      selection,
      parentThreadId: "root",
      inheritBinding: "thread-root",
    });
    f.setArchiveFailure("child");
    const reply = await f.lifecycle.delete(
      context(f.persistence, "delete-fails"),
      { threadId: "root" },
    );
    expect(reply).toMatchObject({
      kind: "rejected",
      error: { code: "runtime.archive_busy" },
    });
    expect(f.state.threadMetadata.list().every((row) => !row.hiddenAt)).toBe(
      true,
    );
    expect(f.archives.list()).toHaveLength(0);
  } finally {
    f.close();
  }
});

it("archives and hides a safe subtree while retaining its binding and workspace", async () => {
  const f = await fixture();
  try {
    await f.lifecycle.create(context(f.persistence, "root-create"), {
      threadId: "root",
      title: "Root",
      executorKind: "host",
      selection,
    });
    await f.lifecycle.create(context(f.persistence, "child-create"), {
      threadId: "child",
      title: "Child",
      executorKind: "host",
      selection,
      parentThreadId: "root",
      inheritBinding: "thread-root",
    });
    const rootMetadata = f.state.threadMetadata.get("root")!;
    const rootBinding = f.state.bindings.get(rootMetadata.bindingRef)!;
    const reply = await f.lifecycle.delete(
      context(f.persistence, "delete-safe"),
      { threadId: "root", expectedRevision: rootMetadata.revision },
    );
    expect(reply).toMatchObject({
      kind: "committed",
      value: { deleted: true },
    });
    expect(f.state.threadMetadata.get("root")?.hiddenAt).toBeTruthy();
    expect(f.state.threadMetadata.get("child")?.hiddenAt).toBeTruthy();
    expect(f.state.bindings.get(rootBinding.id)).toEqual(rootBinding);
    await expect(stat(rootMetadata.workspacePath)).resolves.toBeDefined();
    expect(
      f.archives
        .list()
        .map((row) => row.key)
        .sort(),
    ).toEqual(["child", "root"]);
  } finally {
    f.close();
  }
});
