import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type {
  ActorRef,
  CommandContext,
  JsonObject,
  Revision,
} from "../../src/contracts/common.js";
import {
  RUNTIME_DETACH,
  type FixedToolCall,
  type ToolDescriptor,
} from "../../src/contracts/tool.js";
import { digestJson } from "../../src/codec/digest.js";
import { openPersistence } from "../../src/persistence/index.js";
import { PermissionService } from "../../src/plugins/permissions.js";
import { ToolDispatcher } from "../../src/plugins/tool-dispatcher.js";

function call(input: {
  actor: ActorRef;
  args?: Record<string, unknown>;
  source?: ToolDescriptor["source"];
}): FixedToolCall {
  const args = input.args ?? { value: "safe" },
    schema = {
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
    };
  const owner = { moduleId: "test", entityType: "tool", entityId: "effect" };
  const descriptor: ToolDescriptor = {
    toolId: "test.effect",
    owner,
    name: "effect",
    description: "controlled effect",
    inputSchema: schema as JsonObject,
    schema: {
      owner,
      schemaId: "effect.v1",
      revision: "1" as Revision,
      dialect: "json-schema-draft-07",
      digest: digestJson(schema),
    },
    source: input.source ?? "executor",
    target: { kind: "executor", name: "effect" },
    resultMaxBytes: 1000,
    runWithinMs: 5000,
  };
  return {
    executionId: "execution-1",
    invocationId: "invocation-1",
    batchId: "batch-1",
    callId: "call-1",
    actor: input.actor,
    threadId: "thread-1",
    tool: descriptor,
    actualArguments: args as JsonObject,
    inputDigest: digestJson({ tool: descriptor.toolId, args }),
  };
}
const ctx = (
  persistence: ReturnType<typeof openPersistence>,
  operationId: string,
): CommandContext => ({
  operationId,
  actor: { kind: "user", principalId: "user" },
  receiverAuthority: persistence.authority,
  requiredContract: { name: "permissions", major: 1 },
});

describe("permission gate", () => {
  it("does not reuse an approval across actor kinds with the same principal id", () => {
    const persistence = openPersistence({ path: ":memory:" });
    const permissions = new PermissionService(persistence, {
      runtime: "ask",
      executor: "ask",
      mcp: "ask",
    });
    try {
      const agentCall = call({
        actor: { kind: "agent", principalId: "shared-principal" },
      });
      const pending = permissions.check(agentCall);
      expect(pending.kind).toBe("pending");
      if (pending.kind !== "pending") return;
      const approval = permissions.query(pending.approvalId);
      if (approval.kind !== "found") throw new Error("approval missing");
      expect(
        permissions.decide(ctx(persistence, "allow-agent-call"), {
          approvalId: pending.approvalId,
          decision: "allow_once",
          expectedRevision: approval.value.revision,
        }).kind,
      ).toBe("committed");
      expect(
        permissions.check({ ...agentCall, executionId: "different-execution" })
          .kind,
      ).toBe("pending");
      const integrationCall = {
        ...agentCall,
        actor: {
          kind: "integration" as const,
          principalId: "shared-principal",
        },
      };
      expect(permissions.check(integrationCall).kind).toBe("pending");
    } finally {
      persistence.close();
    }
  });

  it("persists ask decisions and dispatches only after a precise allow-once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pico-permission-")),
      persistence = openPersistence({ path: join(dir, "state.sqlite") }),
      permissions = new PermissionService(persistence, {
        runtime: "allow",
        executor: "ask",
        mcp: "ask",
      });
    let dispatched = 0;
    const dispatcher = new ToolDispatcher(persistence, permissions, {
      runtime: async () => {
        throw new Error("wrong route");
      },
      executor: async () => {
        dispatched++;
        return {
          status: "completed",
          result: { value: { ok: true } },
          effectCertainty: "observed",
        };
      },
      mcp: async () => {
        throw new Error("wrong route");
      },
    });
    try {
      const toolCall = call({
        actor: { kind: "agent", principalId: "assistant" },
      });
      dispatcher.register(toolCall.tool);
      const pending = dispatcher.dispatch([toolCall], {
        signal: new AbortController().signal,
        batchId: toolCall.batchId,
        threadId: toolCall.threadId,
      });
      for (
        let i = 0;
        i < 50 && !permissions.listApprovals({ status: "pending" }).length;
        i++
      )
        await new Promise((r) => setTimeout(r, 1));
      const [approval] = permissions.listApprovals({ status: "pending" });
      expect(approval?.actualArgsDigest).toBe(
        digestJson(toolCall.actualArguments).value,
      );
      expect(dispatched).toBe(0);
      const decided = permissions.decide(ctx(persistence, "allow-once"), {
        approvalId: approval!.approvalId,
        decision: "allow_once",
        expectedRevision: approval!.revision,
      });
      expect(decided.kind).toBe("committed");
      const outcomes = await pending;
      expect(outcomes[0]?.outcome.status).toBe("completed");
      expect(dispatched).toBe(1);
      const integration = call({
        actor: { kind: "integration", principalId: "qq:default" },
      });
      expect(permissions.check(integration).kind).toBe("pending");
    } finally {
      persistence.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("applies a remembered decision only to the exact argument digest", async () => {
    const persistence = openPersistence({ path: ":memory:" }),
      permissions = new PermissionService(persistence, {
        runtime: "ask",
        executor: "ask",
        mcp: "ask",
      }),
      toolCall = call({
        actor: { kind: "agent", principalId: "assistant" },
        source: "runtime",
      });
    try {
      const first = permissions.check(toolCall);
      expect(first.kind).toBe("pending");
      if (first.kind !== "pending") return;
      const approval = permissions.query(first.approvalId);
      if (approval.kind !== "found") throw new Error("missing approval");
      const result = permissions.decide(ctx(persistence, "remember"), {
        approvalId: first.approvalId,
        decision: "allow_remember",
      });
      expect(result.kind).toBe("committed");
      expect(permissions.check(toolCall).kind).toBe("allow");
      expect(
        permissions.check({
          ...toolCall,
          actualArguments: { value: "different" },
          inputDigest: digestJson({
            tool: toolCall.tool.toolId,
            args: { value: "different" },
          }),
        }).kind,
      ).toBe("pending");
    } finally {
      persistence.close();
    }
  });
  it("detaches an approval waiter without cancelling its durable request", async () => {
    const persistence = openPersistence({ path: ":memory:" }),
      permissions = new PermissionService(persistence, {
        runtime: "ask",
        executor: "ask",
        mcp: "ask",
      }),
      toolCall = call({
        actor: { kind: "agent", principalId: "assistant" },
        source: "runtime",
      });
    try {
      const pending = permissions.check(toolCall);
      if (pending.kind !== "pending")
        throw new Error("approval was not created");
      const controller = new AbortController(),
        waiting = permissions.waitForDecision(
          pending.approvalId,
          controller.signal,
        );
      controller.abort(RUNTIME_DETACH);
      expect(await waiting).toBe("cancelled");
      expect(permissions.query(pending.approvalId)).toMatchObject({
        kind: "found",
        value: { status: "pending" },
      });
      const restarted = new PermissionService(persistence, {
        runtime: "ask",
        executor: "ask",
        mcp: "ask",
      });
      expect(
        restarted.decide(ctx(persistence, "after-restart"), {
          approvalId: pending.approvalId,
          decision: "allow_once",
        }).kind,
      ).toBe("committed");
      expect(restarted.query(pending.approvalId)).toMatchObject({
        kind: "found",
        value: { status: "allowed" },
      });
    } finally {
      persistence.close();
    }
  });
});
