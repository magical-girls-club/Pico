import type { ActorRef, ThreadId } from "../contracts/common.js";
import type { ModelTool } from "../contracts/model.js";
import type {
  FixedToolCall,
  ToolDescriptor,
  ToolOutcome,
} from "../contracts/tool.js";
import type { Persistence } from "../contracts/persistence.js";
import type { ToolDispatchPort } from "../runtime/contracts.js";
import {
  assertTrustedSchema,
  validateSchemaIsolated,
  validateTrustedSchema,
} from "../codec/schema.js";
import { canonicalJson } from "../codec/json.js";
import { digestJson, equalDigest } from "../codec/digest.js";
import { DomainError, asContractError } from "../codec/errors.js";
import type { PermissionServicePort } from "./contracts.js";
import type { PluginHostPort } from "./host.js";

export interface ToolAdapterPort {
  runtime(
    handlerId: string,
    call: FixedToolCall,
    signal: AbortSignal,
  ): Promise<ToolOutcome>;
  executor(call: FixedToolCall, signal: AbortSignal): Promise<ToolOutcome>;
  mcp(
    serverId: string,
    name: string,
    call: FixedToolCall,
    signal: AbortSignal,
  ): Promise<ToolOutcome>;
  recover?(
    call: FixedToolCall,
    signal: AbortSignal,
  ): Promise<{
    certainty: "known" | "unknown" | "not_submitted";
    outcome?: ToolOutcome;
  }>;
  hold?(call: FixedToolCall): () => void;
  visible?(
    threadId: ThreadId,
    actor: ActorRef,
    descriptor: ToolDescriptor,
    defaultVisible: boolean,
  ): boolean;
  allowAsk?(
    call: FixedToolCall,
  ): boolean;
}
export function bindPluginTools(
  adapter: ToolAdapterPort,
  host: PluginHostPort,
): ToolAdapterPort {
  return {
    ...adapter,
    hold(call) {
      return host.ownsToolHandler(
        call.tool.target.kind === "runtime" ? call.tool.target.handlerId : "",
      )
        ? host.holdPluginTool(call)
        : (adapter.hold?.(call) ?? (() => undefined));
    },
    visible(threadId, actor, descriptor, defaultVisible) {
      if (
        descriptor.target.kind === "runtime" &&
        host.ownsToolHandler(descriptor.target.handlerId)
      ) {
        if (!host.pluginToolEnabled(descriptor.target.handlerId)) return false;
      }
      return (
        adapter.visible?.(threadId, actor, descriptor, defaultVisible) ??
        defaultVisible
      );
    },
    async runtime(handlerId, call, signal) {
      return host.ownsToolHandler(handlerId)
        ? host.dispatchPluginTool(handlerId, call, signal)
        : adapter.runtime(handlerId, call, signal);
    },
  };
}
interface Registration {
  descriptor: ToolDescriptor;
  modelVisibleByDefault: boolean;
  callSetConstraints?: Array<{
    argument: string;
    values: string[];
    rule: "exclusive";
  }>;
}
/** Single authorization choke point for runtime, MCP and Executor tool side effects. */
export class ToolDispatcher implements ToolDispatchPort {
  private readonly definitions = new Map<string, Registration>();
  constructor(
    private readonly persistence: Persistence,
    private readonly permissions: PermissionServicePort,
    private readonly adapters: ToolAdapterPort,
  ) {}
  register(
    descriptor: ToolDescriptor,
    modelVisibleByDefault = true,
    options: {
      callSetConstraints?: Array<{
        argument: string;
        values: string[];
        rule: "exclusive";
      }>;
    } = {},
  ): () => void {
    if (
      !descriptor.toolId ||
      !descriptor.name ||
      this.definitions.has(descriptor.toolId)
    )
      throw new DomainError(
        "conflict",
        "tool.registration_conflict",
        "Tool ID and name must be unique.",
      );
    if (
      !Number.isSafeInteger(descriptor.resultMaxBytes) ||
      descriptor.resultMaxBytes < 1 ||
      !Number.isSafeInteger(descriptor.runWithinMs) ||
      descriptor.runWithinMs < 1
    )
      throw new DomainError(
        "validation",
        "tool.limits_invalid",
        "Tool result and runtime limits must be positive safe integers.",
      );
    // Trusted builtin schemas can compile synchronously. MCP schemas are validated by the manager's
    // isolated worker before publication, so registration only bounds their canonical JSON shape.
    if (descriptor.source === "mcp")
      canonicalJson(descriptor.inputSchema, {
        maxBytes: 256 * 1024,
        maxDepth: 32,
        maxNodes: 10_000,
      });
    else validateTrustedSchema(descriptor.inputSchema, {});
    this.definitions.set(descriptor.toolId, {
      descriptor: structuredClone(descriptor),
      modelVisibleByDefault,
      ...(options.callSetConstraints
        ? { callSetConstraints: structuredClone(options.callSetConstraints) }
        : {}),
    });
    this.persistence.audit.record({
      owner: descriptor.owner,
      eventType: "tool.registered",
      summary: {
        toolId: descriptor.toolId,
        name: descriptor.name,
        source: descriptor.source,
      },
      usageClass: "control",
    });
    return () => {
      this.definitions.delete(descriptor.toolId);
      this.persistence.audit.record({
        owner: descriptor.owner,
        eventType: "tool.unregistered",
        summary: { toolId: descriptor.toolId },
        usageClass: "control",
      });
    };
  }
  listRegistered(): ToolDescriptor[] {
    return [...this.definitions.values()]
      .map((x) => structuredClone(x.descriptor))
      .sort(
        (a, b) =>
          a.name.localeCompare(b.name) || a.toolId.localeCompare(b.toolId),
      );
  }
  modelVisible(threadId: ThreadId, actor: ActorRef, toolId: string): boolean {
    const registration = this.definitions.get(toolId);
    if (!registration) return false;
    return (
      this.adapters.visible?.(
        threadId,
        actor,
        registration.descriptor,
        registration.modelVisibleByDefault,
      ) ?? registration.modelVisibleByDefault
    );
  }
  freezeTools(
    threadId: ThreadId,
    actor: ActorRef,
  ): Array<{ modelTool: ModelTool; descriptor: ToolDescriptor }> {
    const result: Array<{ modelTool: ModelTool; descriptor: ToolDescriptor }> =
      [];
    for (const {
      descriptor,
      modelVisibleByDefault,
    } of this.definitions.values()) {
      const visible = this.adapters.visible
        ? this.adapters.visible(
            threadId,
            actor,
            descriptor,
            modelVisibleByDefault,
          )
        : modelVisibleByDefault;
      if (!visible) continue;
      result.push({
        descriptor: structuredClone(descriptor),
        modelTool: {
          name: descriptor.name,
          description: descriptor.description,
          inputSchema: structuredClone(descriptor.inputSchema),
          definitionDigest: descriptor.schema.digest,
        },
      });
    }
    return result.sort((a, b) =>
      a.modelTool.name.localeCompare(b.modelTool.name),
    );
  }
  async dispatch(
    calls: FixedToolCall[],
    options: { signal: AbortSignal; batchId: string; threadId: ThreadId },
  ): Promise<Array<{ executionId: string; outcome: ToolOutcome }>> {
    if (options.signal.aborted) throw new DOMException("Aborted", "AbortError");
    const ids = new Set<string>(),
      names = new Set<string>();
    for (const call of calls) {
      if (
        call.batchId !== options.batchId ||
        call.threadId !== options.threadId
      )
        throw new DomainError(
          "conflict",
          "tool.call_scope",
          "Tool call does not match its frozen batch.",
        );
      if (ids.has(call.executionId) || names.has(call.callId))
        throw new DomainError(
          "conflict",
          "tool.call_duplicate",
          "Tool batch contains duplicate call identities.",
        );
      ids.add(call.executionId);
      names.add(call.callId);
    }
    const exclusiveRequired = calls.some((call) => {
      const constraints =
        this.definitions.get(call.tool.toolId)?.callSetConstraints ?? [];
      return constraints.some(
        (rule) =>
          rule.rule === "exclusive" &&
          rule.values.includes(
            String(call.actualArguments[rule.argument] ?? ""),
          ),
      );
    });
    if (exclusiveRequired && calls.length !== 1)
      return calls.map((call) => ({
        executionId: call.executionId,
        outcome: {
          status: "failed" as const,
          error: {
            category: "validation" as const,
            code: "tool.call_set_exclusive",
            message:
              "This operation must be the only tool call in its response.",
          },
          effectCertainty: "none" as const,
        },
      }));
    return Promise.all(
      calls.map(async (call) => ({
        executionId: call.executionId,
        outcome: await this.executeOne(call, options.signal),
      })),
    );
  }
  async recover(
    calls: FixedToolCall[],
    options: { signal: AbortSignal; batchId: string; threadId: ThreadId },
  ): Promise<
    Array<{
      executionId: string;
      outcome?: ToolOutcome;
      certainty: "known" | "unknown" | "not_submitted";
    }>
  > {
    return Promise.all(
      calls.map(async (call) => {
        if (
          call.batchId !== options.batchId ||
          call.threadId !== options.threadId
        )
          return {
            executionId: call.executionId,
            certainty: "unknown" as const,
          };
        if (!this.adapters.recover)
          return {
            executionId: call.executionId,
            certainty: "unknown" as const,
          };
        try {
          const result = await this.adapters.recover(call, options.signal);
          return { executionId: call.executionId, ...result };
        } catch {
          return {
            executionId: call.executionId,
            certainty: "unknown" as const,
          };
        }
      }),
    );
  }
  private async executeOne(
    call: FixedToolCall,
    signal: AbortSignal,
  ): Promise<ToolOutcome> {
    const release = this.adapters.hold?.(call);
    try {
      return await this.executeHeld(call, signal);
    } finally {
      release?.();
    }
  }
  private async executeHeld(
    call: FixedToolCall,
    signal: AbortSignal,
  ): Promise<ToolOutcome> {
    const registered = this.definitions.get(call.tool.toolId);
    if (
      !registered ||
      digestJson(registered.descriptor).value !== digestJson(call.tool).value
    )
      return this.failed(
        "tool.target_changed",
        "The frozen tool target is no longer registered.",
      );
    try {
      if (call.tool.source === "mcp") {
        const checked = await validateSchemaIsolated(
          call.tool.inputSchema,
          call.actualArguments,
          { signal, timeoutMs: 250 },
        );
        if (!checked.valid)
          return {
            status: "failed",
            error: {
              category: "validation",
              code: "schema.arguments",
              message: checked.errors.join("; "),
            },
            effectCertainty: "none",
          };
      } else assertTrustedSchema(call.tool.inputSchema, call.actualArguments);
    } catch (e) {
      return {
        status: "failed",
        error: asContractError(e),
        effectCertainty: "none",
      };
    }
    if (
      !equalDigest(
        digestJson({ tool: call.tool.toolId, args: call.actualArguments }),
        call.inputDigest,
      )
    )
      return this.failed(
        "tool.input_digest",
        "Tool arguments do not match the frozen input digest.",
      );
    if (signal.aborted)
      return {
        status: "interrupted",
        reason: "cancelled before dispatch",
        effectCertainty: "none",
      };
    const permissionOptions = this.adapters.allowAsk?.(call)
      ? { allowAsk: true }
      : undefined;
    let permission = this.permissions.check(call, permissionOptions);
    if (permission.kind === "pending") {
      await this.permissions.autoReview?.(call, permission.approvalId, signal);
      if (signal.aborted)
        return {
          status: "interrupted",
          reason: "approval review cancelled",
          effectCertainty: "none",
        };
      permission = this.permissions.check(call, permissionOptions);
    }
    if (permission.kind === "pending") {
      if (!this.permissions.waitForDecision)
        return {
          status: "failed",
          error: {
            category: "unavailable",
            code: "permission.wait_unavailable",
            message: "Approval service cannot wait for a decision.",
          },
          effectCertainty: "none",
        };
      const decision = await this.permissions.waitForDecision(
        permission.approvalId,
        signal,
      );
      if (decision === "cancelled")
        return {
          status: "interrupted",
          reason: "approval wait cancelled",
          effectCertainty: "none",
        };
      permission = this.permissions.check(call, permissionOptions);
    }
    if (permission.kind === "deny")
      return {
        status: "failed",
        error: permission.error,
        effectCertainty: "none",
      };
    if (permission.kind === "pending")
      return {
        status: "failed",
        error: {
          category: "unavailable",
          code: "permission.decision_missing",
          message: "Approval ended without a usable decision.",
        },
        effectCertainty: "none",
      };
    try {
      const target = call.tool.target;
      switch (target.kind) {
        case "runtime":
          return await this.adapters.runtime(target.handlerId, call, signal);
        case "executor":
          return await this.adapters.executor(call, signal);
        case "mcp":
          return await this.adapters.mcp(
            target.serverId,
            target.name,
            call,
            signal,
          );
      }
    } catch (e) {
      return {
        status: "failed",
        error: asContractError(e),
        effectCertainty: "unknown",
      };
    }
  }
  private failed(code: string, message: string): ToolOutcome {
    return {
      status: "failed",
      error: { category: "conflict", code, message },
      effectCertainty: "none",
    };
  }
}
