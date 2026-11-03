import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandContext, JsonObject } from "../../src/contracts/common.js";
import type { PluginHttpRequest } from "../../src/plugins/contracts.js";
import { createApplication } from "../../src/application/index.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe("real Application builtin plugin startup", () => {
  it("registers every builtin with its real ToolDispatcher and closes cleanly", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pico-app-plugins-"));
    directories.push(directory);
    const app = await createApplication({ dataDirectory: directory });
    try {
      const ids = app.builtins.runtimes.map(
        (runtime) => runtime.manifest.pluginId,
      );
      expect(ids).toContain("pico.goal");
      expect(ids).toContain("pico.rolling-context");
      expect(ids).toContain("pico.qq-adapter");
      expect(ids).toContain("pico.chatgpt-plan");
      expect(ids.length).toBeGreaterThanOrEqual(16);
      const context = (operationId: string): CommandContext => ({
        operationId,
        actor: { kind: "user", principalId: "smoke-user" },
        receiverAuthority: app.services.persistence.authority,
        requiredContract: { name: "pico.application", major: 1 },
      });
      const request = (
        operationId: string,
        method: PluginHttpRequest["method"],
        path: string,
        body: JsonObject = {},
        query: Record<string, string> = {},
      ): PluginHttpRequest => ({
        method,
        path,
        actor: context(operationId).actor,
        params: {},
        query,
        body,
        context: context(operationId),
      });
      const get = (
        pluginId: string,
        path: string,
        query: Record<string, string> = {},
      ) =>
        app.plugins.route(
          pluginId,
          request(`ui-get-${pluginId}-${path}`, "GET", path, {}, query),
        );
      expect(
        await get("pico.goal", "/goal", { threadId: "fixture-thread" }),
      ).toMatchObject({ goal: null });
      expect(
        await get("pico.todo", "/threads", { threadId: "fixture-thread" }),
      ).toMatchObject({ items: [], revision: 0 });
      expect(
        await get("pico.permissions", "/threads", {
          threadId: "fixture-thread",
        }),
      ).toMatchObject({
        tools: expect.any(Array),
        approvals: expect.any(Array),
      });
      expect(await get("pico.global-memory", "/items")).toMatchObject({
        items: expect.any(Array),
        autoEnabled: expect.any(Boolean),
      });
      expect(await get("pico.usage", "/catalog")).toMatchObject({
        projects: expect.any(Array),
        threads: expect.any(Array),
        providerModels: expect.any(Array),
      });
      expect(await get("pico.usage", "/options")).toMatchObject({
        providerModels: expect.any(Array),
        purposes: expect.any(Array),
      });
      expect(await get("pico.usage", "/report")).toMatchObject({
        rows: expect.any(Array),
        groups: expect.any(Object),
        coverage: expect.any(Object),
      });
      expect(await get("pico.qq-adapter", "/config")).toMatchObject({
        config: { tokenConfigured: false },
        projects: expect.any(Array),
        mcpServers: expect.any(Array),
        status: {
          state: "stopped",
          connectedAt: null,
          receivedMessages: 0,
          lastError: null,
        },
      });
      await app.plugins.route(
        "pico.openai-provider",
        request("ui-provider-add", "POST", "/instances", {
          label: "UI fixture provider",
          baseUrl: "http://127.0.0.1:9001/v1",
          protocol: "openai-chat-completions",
          models: ["fixture-model"],
        }),
      );
      const providerRows = (await get(
        "pico.openai-provider",
        "/instances",
      )) as Array<{
        id: string;
        config: { protocol: string };
      }>;
      expect(providerRows[0]?.config.protocol).toBe("openai-chat-completions");
      await app.plugins.route(
        "pico.openai-provider",
        request(
          "ui-provider-edit",
          "PUT",
          "/instances",
          {
            baseUrl: "http://127.0.0.1:9001/v1",
            protocol: "openai-responses",
            models: ["fixture-model"],
          },
          { instanceId: providerRows[0]!.id },
        ),
      );
      await app.plugins.route(
        "pico.openai-provider",
        request(
          "ui-provider-delete",
          "DELETE",
          "/instances",
          {},
          { instanceId: providerRows[0]!.id },
        ),
      );
      expect(await get("pico.chatgpt-plan", "/status")).toMatchObject({
        connected: false,
      });
      expect(
        await get("pico.project-context", "/memory", {
          projectId: "fixture-project",
        }),
      ).toMatchObject({ entries: [] });
      app.state.projects.create(context("fixture-project-create"), {
        id: "fixture-project",
        name: "Fixture Project",
      });
      await app.plugins.route(
        "pico.project-context",
        request("ui-project-memory-add", "POST", "/memory", {
          projectId: "fixture-project",
          text: "sourced UI fixture",
          category: "open-issue",
        }),
      );
      const projectEntries = (await get("pico.project-context", "/memory", {
        projectId: "fixture-project",
      })) as { entries: Array<{ id: string; category: string }> };
      expect(projectEntries.entries[0]).toMatchObject({
        category: "open-issue",
      });
      await app.plugins.route(
        "pico.project-context",
        request("ui-project-memory-conflict", "PATCH", "/memory", {
          projectId: "fixture-project",
          id: projectEntries.entries[0]!.id,
          status: "conflicted",
        }),
      );
      await app.plugins.route(
        "pico.project-context",
        request("ui-project-memory-delete", "DELETE", "/memory", {
          projectId: "fixture-project",
          id: projectEntries.entries[0]!.id,
        }),
      );
      await app.plugins.route(
        "pico.goal",
        request("ui-goal-save", "PUT", "/goal", {
          threadId: "fixture-thread",
          text: "Fixture goal",
          completionCriteria: "UI save route",
        }),
      );
      expect(
        (await get("pico.goal", "/goal", { threadId: "fixture-thread" })) as {
          goal: JsonObject;
        },
      ).toMatchObject({ goal: { text: "Fixture goal" } });
      await app.plugins.route(
        "pico.global-memory",
        request("ui-memory-add", "POST", "/items", {
          text: "fixture preference",
          category: "preference",
          confidence: 1,
        }),
      );
      expect(await get("pico.global-memory", "/items")).toMatchObject({
        items: [expect.objectContaining({ text: "fixture preference" })],
      });
      await app.plugins.route(
        "pico.permissions",
        request("ui-permission-rule", "PUT", "/rules", {
          threadId: "fixture-thread",
          toolName: "goal_checkpoint",
          policy: "allow",
        }),
      );
      await app.plugins.route(
        "pico.permissions",
        request("ui-reviewer-enable", "PUT", "/reviewer", {
          threadId: "fixture-thread",
          enabled: true,
          denyWithoutApproval: false,
        }),
      );
      await app.plugins.route(
        "pico.permissions",
        request("ui-reviewer-denials", "PUT", "/reviewer-denials", {
          threadId: "fixture-thread",
          enabled: true,
        }),
      );
      await app.plugins.route(
        "pico.permissions",
        request("ui-mcp-allow", "PUT", "/mcp-servers", {
          serverId: "fixture-server",
          enabled: false,
        }),
      );
      const rateReply = await app.plugins.route(
        "pico.usage",
        request("ui-usage-rate", "PUT", "/rates", {
          rate: {
            id: "fixture-rate",
            provider: "fixture-provider",
            model: "fixture-model",
            currency: "USD",
            inputPerMillion: 1,
            outputPerMillion: 2,
          },
        }),
      );
      expect(rateReply).toMatchObject({ kind: "committed" });
      await app.plugins.route(
        "pico.usage",
        request("ui-usage-rate-delete", "DELETE", "/rates", {
          id: "fixture-rate",
        }),
      );
      const signIn = await app.plugins.route(
        "pico.chatgpt-plan",
        request("ui-oauth-start", "POST", "/sign-in", {}),
      );
      expect(signIn).toMatchObject({
        authorizationUrl: expect.stringContaining("auth.openai.com"),
        operationId: expect.any(String),
      });
    } finally {
      await app.close();
    }
  });
});
