import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { CommandContext, JsonObject } from "../../src/contracts/common.js";
import type { FixedToolCall } from "../../src/contracts/tool.js";
import type { PluginHttpRequest } from "../../src/plugins/contracts.js";
import { digestJson } from "../../src/codec/digest.js";
import { createApplication } from "../../src/application/index.js";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

describe("Permissions plugin approval UI contract", () => {
  it("surfaces a real pending approval, accepts the UI decision, and authorizes that frozen call", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pico-permissions-ui-"));
    directories.push(directory);
    const app = await createApplication({ dataDirectory: directory });
    try {
      const threadId = "permission-ui-fixture";
      const actor = {
        kind: "integration" as const,
        principalId: "integration:fixture",
      };
      const context = (operationId: string): CommandContext => ({
        operationId,
        actor: { kind: "user", principalId: "fixture-user" },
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

      await app.plugins.route(
        "pico.goal",
        request("goal-create", "PUT", "/goal", {
          threadId,
          text: "Permission approval fixture",
          constraints: "",
          completionCriteria: "A checkpoint is recorded",
        }),
      );
      const tool = app.services
        .toolCatalog?.()
        .find((candidate) => candidate.toolId === "pico.goal.goal_checkpoint")!;
      await app.plugins.route(
        "pico.permissions",
        request("permissions-ask", "PUT", "/rules", {
          threadId,
          toolName: tool.name,
          policy: "ask",
        }),
      );
      const actualArguments = {
        action: "continue",
        progress: "Authorized checkpoint ran",
      };
      const call: FixedToolCall = {
        executionId: "permission-ui-execution",
        invocationId: "permission-ui-invocation",
        batchId: "permission-ui-batch",
        callId: "permission-ui-call",
        actor,
        threadId,
        tool,
        actualArguments,
        inputDigest: digestJson({ tool: tool.toolId, args: actualArguments }),
      };

      expect(app.services.permissions.check(call)).toMatchObject({
        kind: "pending",
      });
      const threadView = (await app.plugins.route(
        "pico.permissions",
        request("permissions-get", "GET", "/threads", {}, { threadId }),
      )) as { approvals: Array<Record<string, unknown>> };
      expect(threadView.approvals).toEqual([
        expect.objectContaining({
          executionId: call.executionId,
          threadId,
          toolId: tool.toolId,
          toolName: "goal_checkpoint",
          status: "pending",
        }),
      ]);

      await app.plugins.route(
        "pico.permissions",
        request("permissions-allow", "POST", "/approvals", {
          executionId: call.executionId,
          allow: true,
          rememberForThread: false,
        }),
      );
      expect(app.services.permissions.check(call)).toMatchObject({
        kind: "allow",
      });
      const execution = await app.services.dispatcher.dispatch([call], {
        signal: new AbortController().signal,
        batchId: call.batchId,
        threadId: call.threadId,
      });
      expect(execution).toHaveLength(1);
      expect(execution[0]?.executionId).toBe(call.executionId);
      expect(execution[0]?.outcome.status).toBe("completed");
      expect(
        app.services.state.get<{ recentProgress: string[] }>(
          "pico.goal",
          `thread/${threadId}`,
        )?.value.recentProgress,
      ).toContain("Authorized checkpoint ran");
      const afterDecision = (await app.plugins.route(
        "pico.permissions",
        request("permissions-refresh", "GET", "/threads", {}, { threadId }),
      )) as { approvals: unknown[] };
      expect(afterDecision.approvals).toEqual([]);
    } finally {
      await app.close();
    }
  });
});
