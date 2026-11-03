import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket } from "ws";
import { startServer } from "../../src/server/main.js";

const enabled = process.env.PICO_SERVER_HTTP_TESTS === "1";

describe.skipIf(!enabled)("real application HTTP contract", () => {
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let providerServer: Server | undefined;
  let directory: string | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    if (providerServer) {
      await new Promise<void>((resolve, reject) =>
        providerServer!.close((error) => (error ? reject(error) : resolve())),
      );
      providerServer = undefined;
    }
    if (directory) await rm(directory, { recursive: true, force: true });
    directory = undefined;
  });

  it("serves authenticated business routes from a fresh temporary application", async () => {
    directory = await mkdtemp(join(tmpdir(), "pico-http-contract-"));
    providerServer = createServer((req, res) => {
      if (req.url !== "/v1/models") {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "fixture-model" }] }));
    });
    await new Promise<void>((resolve, reject) => {
      providerServer!.once("error", reject);
      providerServer!.listen(0, "127.0.0.1", () => resolve());
    });
    const providerPort = (providerServer.address() as { port: number }).port;
    server = await startServer({
      dataDirectory: directory,
      host: "127.0.0.1",
      port: 0,
    });
    const base = `http://127.0.0.1:${server.port}`;
    const authority = server.application.auth.authorityToken();
    const request: typeof fetch = (url, init) => {
      const headers = new Headers(init?.headers);
      if (!["GET", "HEAD", "OPTIONS"].includes(init?.method ?? "GET"))
        headers.set("x-pico-expected-authority", authority);
      return fetch(url, { ...init, headers });
    };
    const get = (path: string) => request(`${base}${path}`);
    const post = (path: string, value: unknown) =>
      request(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(value),
      });

    const auth = await get("/api/auth/status");
    expect(auth.status).toBe(200);
    expect(await auth.json()).toEqual({
      authRequired: false,
      authenticated: true,
      authority,
    });
    expect(auth.headers.get("x-pico-authority")).toBe(authority);
    const stale = await fetch(`${base}/api/projects`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-pico-expected-authority": "an-earlier-instance",
      },
      body: JSON.stringify({ id: "stale", name: "Stale" }),
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: "AUTHORITY_CHANGED" });
    expect(server.application.state.projects.get("stale")).toBeUndefined();
    const home = await get("/");
    expect(home.status).toBe(200);
    expect(await home.text()).toContain("/assets/index-");

    const projects = await get("/api/projects");
    expect(projects.status).toBe(200);
    expect(await projects.json()).toEqual([]);

    const created = await post("/api/projects", {
      id: "project-http-test",
      name: "HTTP contract",
      workspacePath: directory,
    });
    expect(created.status).toBe(200);
    expect(await created.json()).toMatchObject({
      id: "project-http-test",
      name: "HTTP contract",
      workspacePath: directory,
    });

    const threadList = await get("/api/threads?unassigned=true");
    expect(threadList.status).toBe(200);
    expect(await threadList.json()).toEqual([]);

    const contextSettings = await get("/api/settings/context-management");
    expect(await contextSettings.json()).toEqual({
      contextWindowTokens: 272000,
      compactionThresholdTokens: 256000,
      keepRecentTokens: 16000,
    });
    const miscellaneous = await get("/api/settings/miscellaneous");
    expect(await miscellaneous.json()).toEqual({
      toolCardsExpandedByDefault: false,
      convenientModelParameters: false,
    });

    const catalog = await get("/api/model-catalog");
    expect(catalog.status).toBe(200);
    expect(await catalog.json()).toMatchObject({
      providerTypes: expect.any(Array),
      instances: [],
      models: [],
    });

    const plugins = await get("/api/plugins");
    expect(plugins.status).toBe(200);
    expect(await plugins.json()).toMatchObject({
      catalog: expect.any(Array),
      providers: expect.any(Array),
      pages: expect.any(Array),
    });

    const providerPlugin = await get(
      "/api/plugins/pico.openai-provider/instances",
    );
    expect(providerPlugin.status).toBe(200);
    expect(await providerPlugin.json()).toEqual([]);

    const providerUi = await get(
      "/_pico/plugin-ui/pico.openai-provider/webui/index.html",
    );
    expect(providerUi.status).toBe(200);
    expect(await providerUi.text()).toContain("OpenAI-compatible");
    const providerScript = await get(
      "/_pico/plugin-ui/pico.openai-provider/webui/build/webui.js",
    );
    expect(providerScript.status).toBe(200);
    expect((await providerScript.text()).length).toBeGreaterThan(1000);

    const provider = await post("/api/provider-instances", {
      typeId: "openai-compatible",
      label: "HTTP test provider",
      config: { baseUrl: `http://127.0.0.1:${providerPort}/v1` },
    });
    expect(provider.status).toBe(200);
    const providerCatalog = (await provider.json()) as {
      instances: Array<{ id: string }>;
    };
    const providerId = providerCatalog.instances[0]?.id;
    expect(providerId).toBeTruthy();
    const refreshed = await request(
      `${base}/api/provider-instances/${encodeURIComponent(providerId!)}/refresh`,
      { method: "POST" },
    );
    const refreshedBody = (await refreshed.json()) as {
      code?: string;
      models?: Array<{ modelId: string }>;
    };
    expect(refreshed.status, refreshedBody.code).toBe(200);
    const refreshedCatalog = refreshedBody as {
      models: Array<{ modelId: string }>;
    };
    const selectedModelId = refreshedCatalog.models[0]?.modelId;
    expect(selectedModelId).toBe(`${providerId}/fixture-model`);
    const adaptersResponse = await get(
      `/api/model-catalog/adapters?modelId=${encodeURIComponent(selectedModelId!)}`,
    );
    expect(adaptersResponse.status).toBe(200);
    const adapters = (await adaptersResponse.json()) as {
      adapters: Array<{ id: string }>;
    };
    const adapterId = adapters.adapters[0]?.id;
    expect(adapterId).toBeTruthy();

    const chatThread = await post("/api/threads", {
      id: "http-chat-thread",
      title: "HTTP Chat",
      executorKind: "runtime",
    });
    expect(chatThread.status).toBe(200);
    expect(await chatThread.json()).toMatchObject({
      id: "http-chat-thread",
      executorKind: "runtime",
      workspacePath: "",
    });
    const selected = await request(
      `${base}/api/threads/http-chat-thread/model-selection`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          selection: {
            modelId: selectedModelId,
            adapterId,
            parameters: { options: {} },
          },
        }),
      },
    );
    expect(selected.status).toBe(200);
    const submitted = await post("/api/threads/http-chat-thread/messages", {
      id: "http-chat-message",
      content: "hello from the HTTP client",
    });
    expect(submitted.status).toBe(200);
    expect(await submitted.json()).toEqual({
      accepted: true,
      duplicate: false,
    });
    const missingHandoff = await post(
      "/api/threads/http-chat-thread/draft-handoff-state",
      { executionIds: ["missing-execution"] },
    );
    expect(await missingHandoff.json()).toEqual({
      executions: [
        {
          executionId: "missing-execution",
          status: null,
          assistantSeq: null,
        },
      ],
    });
  });

  it("closes an event socket on its first frame after its session is revoked", async () => {
    directory = await mkdtemp(join(tmpdir(), "pico-http-session-"));
    server = await startServer({
      dataDirectory: directory,
      host: "127.0.0.1",
      port: 0,
      accessToken: "0123456789abcdef0123456789abcdef",
    });
    const base = `http://127.0.0.1:${server.port}`;
    const login = await fetch(`${base}/api/auth/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: "0123456789abcdef0123456789abcdef" }),
    });
    expect(login.status).toBe(200);
    const cookie = login.headers.get("set-cookie")?.split(";")[0];
    expect(cookie).toMatch(/^pico_session=/);
    if (!cookie) throw new Error("Missing authentication cookie");
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/api/events`, {
      headers: { cookie },
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", resolve);
      socket.once("error", reject);
    });
    const revoked = await fetch(`${base}/api/auth/session`, {
      method: "DELETE",
      headers: { cookie },
    });
    expect(revoked.status).toBe(200);
    const closed = new Promise<{ code: number; reason: string }>((resolve) =>
      socket.once("close", (code, reason) =>
        resolve({ code, reason: reason.toString() }),
      ),
    );
    socket.send(JSON.stringify({ kind: "probe" }));
    await expect(closed).resolves.toEqual({
      code: 1008,
      reason: "Authentication expired",
    });
  });
});
