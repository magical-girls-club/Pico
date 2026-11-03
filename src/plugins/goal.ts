import type {
  CommandContext,
  JsonObject,
  OwnerRef,
  Revision,
  ThreadId,
} from "../contracts/common.js";
import type {
  PluginHttpRequest,
  PluginRuntime,
  PluginServices,
} from "./contracts.js";
import { DomainError } from "../codec/errors.js";
import { digestJson } from "../codec/digest.js";

export interface GoalState {
  text: string;
  constraints: string;
  completionCriteria: string;
  status: "active" | "paused" | "blocked" | "complete";
  recentProgress: string[];
  blocker?: string;
  completion?: { result: string; verification: string; at: string };
}
const schema = {
  type: "object",
  additionalProperties: false,
  required: [
    "text",
    "constraints",
    "completionCriteria",
    "status",
    "recentProgress",
  ],
  properties: {
    text: { type: "string", minLength: 1, maxLength: 4000 },
    constraints: { type: "string", maxLength: 4000 },
    completionCriteria: { type: "string", minLength: 1, maxLength: 4000 },
    status: { enum: ["active", "paused", "blocked", "complete"] },
    recentProgress: {
      type: "array",
      maxItems: 50,
      items: { type: "string", maxLength: 4000 },
    },
    blocker: { type: "string", maxLength: 4000 },
    completion: {
      type: "object",
      additionalProperties: false,
      required: ["result", "verification", "at"],
      properties: {
        result: { type: "string", maxLength: 4000 },
        verification: { type: "string", maxLength: 4000 },
        at: { type: "string" },
      },
    },
  },
} as JsonObject;
const checkpointSchema = {
  oneOf: [
    {
      type: "object",
      additionalProperties: false,
      required: ["action", "progress"],
      properties: {
        action: { const: "continue" },
        progress: { type: "string", minLength: 1, maxLength: 4000 },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["action", "reason"],
      properties: {
        action: { const: "block" },
        reason: { type: "string", minLength: 1, maxLength: 4000 },
      },
    },
    {
      type: "object",
      additionalProperties: false,
      required: ["action", "result", "verification"],
      properties: {
        action: { const: "complete" },
        result: { type: "string", minLength: 1, maxLength: 4000 },
        verification: { type: "string", minLength: 1, maxLength: 4000 },
      },
    },
  ],
} as JsonObject;
function replyValue<T>(
  reply: import("../contracts/common.js").CommandReply<T>,
): T {
  if (reply.kind === "rejected")
    throw new DomainError(
      reply.error.category,
      reply.error.code,
      reply.error.message,
    );
  return reply.kind === "committed" ? reply.value : (undefined as T);
}
function text(
  value: unknown,
  max: number,
  label: string,
  required = false,
): string {
  if (value === undefined && !required) return "";
  if (
    typeof value !== "string" ||
    (required && !value.trim()) ||
    value.length > max
  )
    throw new DomainError(
      "validation",
      "goal.input_invalid",
      `${label} is invalid.`,
    );
  return value;
}

export class GoalPlugin {
  readonly runtime: PluginRuntime;
  constructor(private readonly services: PluginServices) {
    const pluginOwner: OwnerRef = {
        moduleId: "pico.goal",
        entityType: "plugin",
        entityId: "pico.goal",
      },
      checkpointDigest = digestJson(checkpointSchema);
    this.runtime = {
      manifest: {
        pluginId: "pico.goal",
        pluginVersion: "1.0.0",
        hostApi: { name: "pico.plugin-host", major: 1 },
        entrypoints: { runtime: "builtin:goal", ui: "index.html" },
        uiAssetsRoot: "ui/pico.goal",
        capabilities: [
          "plugin.state.read",
          "plugin.state.write",
          "threads.control",
        ],
        stateSchemas: [
          {
            schemaId: "goal.v1",
            revision: "1" as Revision,
            dialect: "json-schema-draft-07",
            schema,
          },
        ],
        contributions: [{ kind: "panel", id: "goal" }],
        tools: [
          {
            descriptor: {
              toolId: "pico.goal.goal_checkpoint",
              owner: pluginOwner,
              name: "goal_checkpoint",
              description:
                "Record goal progress, block with a reason, or complete with a result and verification.",
              inputSchema: checkpointSchema,
              schema: {
                owner: pluginOwner,
                schemaId: "goal_checkpoint.v1",
                revision: "1" as Revision,
                dialect: "json-schema-draft-07",
                digest: checkpointDigest,
              },
              source: "runtime",
              target: { kind: "runtime", handlerId: "goal_checkpoint" },
              resultMaxBytes: 16_384,
              runWithinMs: 10_000,
            },
            modelVisibleByDefault: true,
            callSetConstraints: [
              {
                argument: "action",
                values: ["block", "complete"],
                rule: "exclusive",
              },
            ],
          },
        ],
      },
      contributions: {
        panels: [
          {
            id: "goal",
            label: "Goal",
            placement: "thread-toolbar",
            schema: { type: "object", additionalProperties: false },
          },
        ],
        ui: [
          {
            entryId: "webui",
            entry: "webui",
            entrypoint: "index.html",
            id: "goal-panel",
            slot: "thread.toolbar",
            label: "Goal",
            description: "View and manage the current Thread Goal.",
            component: "GoalPanel",
            placement: "thread-toolbar",
            supportsPopover: true,
            toolNames: ["goal_checkpoint"],
          },
        ],
      },
      routes: [
        {
          method: "GET",
          path: "/goal",
          capability: "plugin.state.read",
          handle: (r) =>
            this.get(
              typeof r.query.threadId === "string"
                ? r.query.threadId
                : undefined,
            ),
        },
        {
          method: "PUT",
          path: "/goal",
          capability: "plugin.state.write",
          handle: (r) => this.edit(r),
        },
        {
          method: "POST",
          path: "/goal/action",
          capability: "plugin.state.write",
          handle: (r) => this.action(r),
        },
      ],
      toolHandlers: {
        goal_checkpoint: async (call, signal) => {
          if (signal.aborted)
            return {
              status: "interrupted",
              reason: "cancelled before goal checkpoint",
              effectCertainty: "none",
            };
          const args = call.actualArguments as {
            action: "continue" | "block" | "complete";
            progress?: string;
            reason?: string;
            result?: string;
            verification?: string;
          };
          const ctx: CommandContext = {
            operationId: call.executionId,
            actor: call.actor,
            receiverAuthority: this.services.persistence.authority,
            requiredContract: { name: "pico.plugin-host", major: 1 },
          };
          const value = await this.checkpoint({
            threadId: call.threadId as ThreadId,
            ctx,
            ...args,
          });
          return {
            status: "completed",
            result: { value: JSON.parse(JSON.stringify(value)) as JsonObject },
            effectCertainty: "observed",
          };
        },
      },
    };
  }
  get(threadId?: string) {
    const row = this.services.state.get<GoalState>(
      "pico.goal",
      threadId ? `thread/${threadId}` : "current",
    );
    return {
      goal: row ? this.view(row.value) : null,
      revision: row?.revision ?? null,
    };
  }
  private view(goal: GoalState) {
    return {
      ...goal,
      status:
        goal.status === "complete"
          ? "completed"
          : goal.status === "blocked"
            ? "needs_input"
            : goal.status,
    };
  }
  async checkpoint(input: {
    threadId: ThreadId;
    ctx: CommandContext;
    action: "continue" | "block" | "complete";
    progress?: string;
    reason?: string;
    result?: string;
    verification?: string;
  }) {
    const row =
      this.services.state.get<GoalState>(
        "pico.goal",
        `thread/${input.threadId}`,
      ) ?? this.services.state.get<GoalState>("pico.goal", "current");
    if (!row || row.value.status !== "active")
      throw new DomainError(
        "conflict",
        "goal.inactive",
        "There is no active Goal for this Thread.",
      );
    const goal = structuredClone(row.value);
    if (input.action === "continue") {
      const progress = text(input.progress, 4000, "progress", true);
      goal.recentProgress = [...goal.recentProgress, progress].slice(-50);
    } else if (input.action === "block") {
      goal.status = "blocked";
      goal.blocker = text(input.reason, 4000, "reason", true);
    } else {
      goal.status = "complete";
      goal.completion = {
        result: text(input.result, 4000, "result", true),
        verification: text(input.verification, 4000, "verification"),
        at: new Date().toISOString(),
      };
    }
    const value = replyValue(
      this.services.state.put<GoalState>(input.ctx, {
        pluginId: "pico.goal",
        key: `thread/${input.threadId}`,
        schemaId: "goal.v1",
        value: goal,
        expectedRevision: row.revision,
      }),
    );
    if (input.action === "block")
      replyValue(this.services.threads().pause(input.ctx, input.threadId));
    return { goal, revision: value.revision };
  }
  private edit(request: PluginHttpRequest) {
    if (request.actor.kind !== "user")
      throw new DomainError(
        "forbidden",
        "goal.user_only",
        "Only the user can edit a Goal.",
      );
    const body = request.body,
      threadId = typeof body.threadId === "string" ? body.threadId : undefined;
    const key = threadId ? `thread/${threadId}` : "current",
      existing = this.services.state.get<GoalState>("pico.goal", key),
      expected =
        typeof body.expectedRevision === "string"
          ? (body.expectedRevision as Revision)
          : existing?.revision;
    if (existing && expected !== existing.revision)
      throw new DomainError(
        "conflict",
        "goal.revision_conflict",
        "Goal changed; reload before editing.",
      );
    const goal: GoalState = {
      text: text(body.text, 4000, "text", true),
      constraints: text(body.constraints, 4000, "constraints"),
      completionCriteria: text(
        body.completionCriteria,
        4000,
        "completion criteria",
        true,
      ),
      status: "active",
      recentProgress: existing?.value.recentProgress ?? [],
    };
    if (existing && goal.text !== existing.value.text) goal.recentProgress = [];
    if (
      existing &&
      (goal.constraints !== existing.value.constraints ||
        goal.completionCriteria !== existing.value.completionCriteria)
    )
      delete goal.completion;
    if (!goal.completion) delete goal.completion;
    const saved = replyValue(
      this.services.state.put<GoalState>(request.context, {
        pluginId: "pico.goal",
        key,
        schemaId: "goal.v1",
        value: goal,
        expectedRevision: existing?.revision ?? null,
      }),
    );
    return { goal: this.view(goal), revision: saved.revision };
  }
  private action(request: PluginHttpRequest) {
    const b = request.body,
      threadId =
        typeof b.threadId === "string" ? (b.threadId as ThreadId) : undefined,
      action = b.action;
    if (!threadId || !["pause", "resume", "clear"].includes(String(action)))
      throw new DomainError(
        "validation",
        "goal.action_invalid",
        "Goal action or Thread is invalid.",
      );
    if (request.actor.kind !== "user")
      throw new DomainError(
        "forbidden",
        "goal.user_only",
        "Only the user can change Goal state.",
      );
    const key = `thread/${threadId}`,
      row = this.services.state.get<GoalState>("pico.goal", key);
    if (action === "clear") {
      if (row)
        replyValue(
          this.services.state.delete(request.context, {
            pluginId: "pico.goal",
            key,
            expectedRevision: row.revision,
          }),
        );
      return { goal: null };
    }
    if (!row)
      throw new DomainError(
        "not_found",
        "goal.missing",
        "Goal does not exist.",
      );
    const goal = {
      ...row.value,
      status: action === "pause" ? "paused" : "active",
    } as GoalState;
    delete goal.blocker;
    if (action === "resume") delete goal.completion;
    const saved = replyValue(
      this.services.state.put<GoalState>(request.context, {
        pluginId: "pico.goal",
        key,
        schemaId: "goal.v1",
        value: goal,
        expectedRevision: row.revision,
      }),
    );
    const control =
      action === "pause"
        ? this.services.threads().pause(request.context, threadId)
        : this.services.threads().continue(request.context, threadId);
    replyValue(control);
    return { goal: this.view(goal), revision: saved.revision };
  }
}
