import type { Express } from "express";
import { expect, it } from "vitest";
import type { ApplicationApi } from "../../src/server/contracts.js";
import { registerBusinessRoutes } from "../../src/server/routes.js";

type Handler = (req: any, res: any) => unknown;
function routeApp() {
  const handlers = new Map<string, Handler>();
  const record = (
    method: string,
    path: string | string[],
    handler: Handler,
  ) => {
    for (const route of Array.isArray(path) ? path : [path])
      handlers.set(`${method} ${route}`, handler);
  };
  const app = {
    get: (path: string | string[], handler: Handler) =>
      record("GET", path, handler),
    post: (path: string | string[], handler: Handler) =>
      record("POST", path, handler),
    put: (path: string | string[], handler: Handler) =>
      record("PUT", path, handler),
    patch: (path: string | string[], handler: Handler) =>
      record("PATCH", path, handler),
    delete: (path: string | string[], handler: Handler) =>
      record("DELETE", path, handler),
    use: () => undefined,
  } as unknown as Express;
  return { app, handlers };
}
function response() {
  let value: unknown;
  let statusCode = 200;
  const res: any = {
    json: (body: unknown) => {
      value = body;
      return res;
    },
    status: (code: number) => {
      statusCode = code;
      return res;
    },
  };
  return {
    res,
    get value() {
      return value;
    },
    get statusCode() {
      return statusCode;
    },
  };
}
const context = () => ({
  operationId: "route-test",
  actor: { principalId: "user", kind: "user" },
  receiverAuthority: { installationId: "runtime", recoveryEpoch: "epoch" },
  requiredContract: { name: "pico.application", major: 1 },
});
const runtimeThread = (threadId = "thread-1") => ({
  threadId,
  title: "Thread",
  revision: "1",
  branchId: `branch-${threadId}`,
  loopEpoch: "0",
  displayState: "idle",
  blockers: [],
  inboxWatermark: "0",
  modelSelection: {
    instanceId: "provider",
    modelId: "model",
    adapterId: "adapter",
    parameters: {},
  },
  createdAt: "now",
  archived: false,
  bindingRef: `binding-${threadId}`,
});
const runtimeExecution = (
  executionId: string,
  invocationId: string,
  state: string,
) => ({
  executionId,
  threadId: "thread-1",
  kind: "model",
  invocationId,
  state,
  createdAt: "now",
  updatedAt: "now",
});

it("routes the visible Chat choice to the runtime binding kind", async () => {
  const { app, handlers } = routeApp();
  let received: any;
  const api = {
    commandContext: () => context(),
    threadLifecycle: {
      create: async (_ctx: unknown, input: unknown) => {
        received = input;
        return {
          kind: "committed",
          value: { threadId: "chat-1", title: "Chat" },
        };
      },
    },
    state: {
      threadMetadata: { get: () => undefined },
      bindings: { get: () => undefined },
    },
  } as unknown as ApplicationApi;
  registerBusinessRoutes(app, api);
  const responseSink = response();
  handlers.get("POST /api/threads")!(
    {
      body: { id: "chat-1", title: "Chat", executorKind: "runtime" },
      params: {},
      get: () => "create-chat",
    },
    responseSink.res,
  );
  await new Promise((resolve) => setImmediate(resolve));
  expect(received).toMatchObject({
    threadId: "chat-1",
    title: "Chat",
    executorKind: "runtime",
  });
  expect(responseSink.value).toEqual({ threadId: "chat-1", title: "Chat" });
});

it("reports Chat as having no Executor without probing a missing environment", () => {
  const { app, handlers } = routeApp();
  let probes = 0;
  const api = {
    commandContext: () => context(),
    runtime: { get: () => ({ kind: "found", value: runtimeThread() }) },
    state: {
      threadMetadata: {
        get: () => ({
          threadId: "thread-1",
          projectId: null,
          workspacePath: "",
          bindingRef: "binding-thread-1",
        }),
      },
      bindings: {
        get: () => ({
          id: "binding-thread-1",
          kind: "runtime",
          label: "Chat",
          workspacePath: "",
        }),
      },
      get: () => undefined,
    },
    environments: {
      probe: async () => {
        probes++;
        throw new Error("missing env");
      },
    },
  } as unknown as ApplicationApi;
  registerBusinessRoutes(app, api);
  const responseSink = response();
  handlers.get("GET /api/threads/:id/executor")!(
    { params: { id: "thread-1" }, query: {}, get: () => "probe" },
    responseSink.res,
  );
  expect(responseSink.value).toEqual({ connected: false, inactive: true });
  expect(probes).toBe(0);
});

it("resolves a failed execution ID to its invocation and returns the retry response shape", () => {
  const { app, handlers } = routeApp();
  const old = runtimeExecution("execution-old", "invocation-old", "failed");
  const next = runtimeExecution("execution-new", "invocation-new", "running");
  let executions: any[] = [old];
  let failedInvocationId = "";
  const api = {
    commandContext: () => context(),
    runtime: {
      get: () => ({ kind: "found", value: runtimeThread() }),
      executionById: (_threadId: string, id: string) =>
        executions.find((item) => item.executionId === id),
      executionViews: () => executions,
      retry: (_ctx: unknown, input: any) => {
        failedInvocationId = input.failedInvocationId;
        executions = [next, old];
        return { kind: "committed", value: runtimeThread() };
      },
    },
    state: {
      threadMetadata: {
        get: () => ({
          threadId: "thread-1",
          projectId: null,
          workspacePath: "",
          bindingRef: "binding-thread-1",
        }),
      },
      bindings: {
        get: () => ({
          id: "binding-thread-1",
          kind: "runtime",
          label: "Chat",
          workspacePath: "",
        }),
      },
    },
  } as unknown as ApplicationApi;
  registerBusinessRoutes(app, api);
  const responseSink = response();
  handlers.get("POST /api/threads/:id/executions/:executionId/retry")!(
    {
      params: { id: "thread-1", executionId: "execution-old" },
      body: {},
      get: () => "retry",
    },
    responseSink.res,
  );
  expect(failedInvocationId).toBe("invocation-old");
  expect(responseSink.value).toMatchObject({
    execution: { id: "execution-new", status: "running" },
    thread: { id: "thread-1", executorKind: "runtime" },
  });
});

it("returns Plugin catalog and MCP server responses in the Web UI's expected shape", async () => {
  const { app, handlers } = routeApp();
  const plugin = {
    pluginId: "sample.plugin",
    pluginVersion: "1.0.0",
    enabled: true,
  };
  const api = {
    commandContext: () => context(),
    pluginQueries: {
      setEnabled: () => ({ kind: "committed", value: plugin }),
      view: () => ({
        catalog: [plugin],
        themes: [],
        pages: [],
        providers: [],
        pipelines: [],
        errors: [],
      }),
    },
    plugins: { manifestViews: () => [] },
    mcp: { create: async () => ({ server: { id: "mcp-1" } }) },
  } as unknown as ApplicationApi;
  registerBusinessRoutes(app, api);

  const pluginResponse = response();
  handlers.get("PUT /api/plugins/:id")!(
    {
      params: { id: "sample.plugin" },
      body: { enabled: true },
      get: () => "plugin-enable",
    },
    pluginResponse.res,
  );
  expect(pluginResponse.value).toEqual([
    expect.objectContaining({ id: "sample.plugin", enabled: true }),
  ]);

  const mcpResponse = response();
  handlers.get("POST /api/mcp/servers")!(
    { params: {}, body: {}, get: () => "mcp-create" },
    mcpResponse.res,
  );
  await new Promise((resolve) => setImmediate(resolve));
  expect(mcpResponse.value).toEqual({ server: { id: "mcp-1" } });
});
