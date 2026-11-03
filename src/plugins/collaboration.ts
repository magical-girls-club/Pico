import type {
  ActorRef,
  CommandContext,
  JsonObject,
  Revision,
  ThreadId,
} from "../contracts/common.js";
import type { FixedToolCall } from "../contracts/tool.js";
import type {
  PluginHttpRequest,
  PluginRuntime,
  PluginServices,
} from "./contracts.js";
import { digestJson } from "../codec/digest.js";
import { DomainError, asContractError } from "../codec/errors.js";

const pluginId = "pico.collaboration",
  owner = { moduleId: pluginId, entityType: "plugin", entityId: pluginId };
const spawnSchema = {
  type: "object",
  additionalProperties: false,
  required: ["prompt", "title"],
  properties: {
    prompt: { type: "string", minLength: 1, maxLength: 20000 },
    title: { type: "string", minLength: 1, maxLength: 120 },
  },
} as JsonObject;
const sendSchema = {
  type: "object",
  additionalProperties: false,
  required: ["thread_id", "message"],
  properties: {
    thread_id: { type: "string", minLength: 1, maxLength: 160 },
    message: { type: "string", minLength: 1, maxLength: 20000 },
  },
} as JsonObject;
const listSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    limit: { type: "integer", minimum: 1, maximum: 100 },
    offset: { type: "integer", minimum: 0 },
  },
} as JsonObject;
const childSchema = {
  type: "object",
  additionalProperties: false,
  required: ["thread_id"],
  properties: {
    thread_id: { type: "string", minLength: 1, maxLength: 160 },
    limit: { type: "integer", minimum: 1, maximum: 100 },
  },
} as JsonObject;
const historySchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    thread_id: { type: "string", maxLength: 160 },
    after_seq: { type: "string", maxLength: 64 },
    limit: { type: "integer", minimum: 1, maximum: 100 },
    record_seq: { type: "string", maxLength: 64 },
    offset: { type: "integer", minimum: 0 },
    chunk_chars: { type: "integer", minimum: 1, maximum: 16000 },
  },
} as JsonObject;
const json = <T>(v: T) => JSON.parse(JSON.stringify(v)) as JsonObject;

export class CollaborationPlugin {
  readonly runtime: PluginRuntime;
  constructor(private readonly services: PluginServices) {
    const tool = (name: string, schema: JsonObject, description: string) => ({
      descriptor: {
        toolId: `${pluginId}.${name}`,
        owner,
        name,
        description,
        inputSchema: schema,
        schema: {
          owner,
          schemaId: `${name}.v1`,
          revision: "1" as Revision,
          dialect: "json-schema-draft-07",
          digest: digestJson(schema),
        },
        source: "runtime" as const,
        target: { kind: "runtime" as const, handlerId: name },
        resultMaxBytes: 32_000,
        runWithinMs: 10_000,
      },
      modelVisibleByDefault: true,
    });
    this.runtime = {
      manifest: {
        pluginId,
        pluginVersion: "1.0.0",
        hostApi: { name: "pico.plugin-host", major: 1 },
        entrypoints: { runtime: "builtin:collaboration", ui: "index.html" },
        uiAssetsRoot: "ui/pico.collaboration",
        capabilities: [
          "threads.create",
          "threads.read",
          "threads.message",
          "threads.control",
          "projects.read",
        ],
        stateSchemas: [],
        contributions: [{ kind: "panel", id: "collaboration" }],
        tools: [
          tool(
            "spawn_thread",
            spawnSchema,
            "Create an ordinary Child Thread in the current Thread tree and send it the initial prompt.",
          ),
          tool(
            "list_models",
            { type: "object", additionalProperties: false },
            "List configured model providers and models.",
          ),
          tool(
            "send_thread_message",
            sendSchema,
            "Send a normal message to an active Thread in the same Project or Thread tree.",
          ),
          tool(
            "list_project_threads",
            listSchema,
            "List active Threads in the current Project.",
          ),
          tool("list_child_threads", childSchema, "List direct Child Threads."),
          tool(
            "read_thread_history",
            historySchema,
            "Read bounded Thread history evidence as a page or text chunk.",
          ),
        ],
      },
      routes: [
        {
          method: "GET",
          path: "/threads",
          capability: "threads.read",
          handle: (r) => this.childrenHttp(r),
        },
        {
          method: "GET",
          path: "/children",
          capability: "threads.read",
          handle: (r) => this.childrenHttp(r),
        },
        {
          method: "POST",
          path: "/threads/message",
          capability: "threads.message",
          handle: (r) => this.messageHttp(r),
        },
        {
          method: "POST",
          path: "/threads/state",
          capability: "threads.control",
          handle: (r) => this.stateHttp(r),
        },
      ],
      toolHandlers: {
        spawn_thread: (c, s) => this.tool(c, s, "spawn"),
        list_models: (c, s) => this.tool(c, s, "models"),
        send_thread_message: (c, s) => this.tool(c, s, "send"),
        list_project_threads: (c, s) => this.tool(c, s, "project_threads"),
        list_child_threads: (c, s) => this.tool(c, s, "children"),
        read_thread_history: (c, s) => this.tool(c, s, "history"),
      },
      contributions: {
        panels: [
          {
            id: "collaboration",
            label: "Children",
            placement: "thread-toolbar",
            schema: { type: "object", additionalProperties: false },
          },
        ],
        ui: [
          {
            entryId: "webui",
            entry: "webui",
            entrypoint: "index.html",
            id: "collaboration-panel",
            slot: "thread.toolbar",
            label: "Children",
            description: "View and manage Child Threads.",
            component: "CollaborationPanel",
            placement: "thread-toolbar",
            supportsPopover: true,
            toolNames: [
              "spawn_thread",
              "list_models",
              "send_thread_message",
              "list_project_threads",
              "list_child_threads",
              "read_thread_history",
            ],
          },
          {
            entryId: "webui",
            entry: "webui",
            entrypoint: "index.html",
            id: "collaboration",
            label: "Collaboration",
            placement: "settings",
            page: { id: "collaboration", group: "Threads" },
          },
        ],
      },
    };
  }
  private relation(threadId: string) {
    const row = this.services.relationships?.get(threadId as ThreadId);
    if (!row)
      throw new DomainError(
        "not_found",
        "collaboration.thread_unavailable",
        "Thread is unavailable.",
      );
    return row;
  }
  private owns(actor: ActorRef, threadId: string) {
    const relation = this.relation(threadId);
    if (actor.kind === "user")
      return actor.principalId === relation.ownerPrincipalId;
    const source = relation.parentThreadId ?? relation.threadId;
    return (
      actor.originOwner?.moduleId === "runtime" &&
      actor.originOwner.entityType === "thread" &&
      actor.originOwner.entityId === source
    );
  }
  private accessible(actor: ActorRef, from: string, to: string) {
    if (from === to || !this.owns(actor, from)) return false;
    const a = this.relation(from),
      b = this.relation(to);
    if (actor.kind === "user" && actor.principalId !== b.ownerPrincipalId)
      return false;
    return (
      (!!a.projectId && a.projectId === b.projectId) ||
      a.rootThreadId === b.rootThreadId
    );
  }
  private context(call: FixedToolCall): CommandContext {
    return {
      operationId: call.executionId,
      actor: call.actor,
      receiverAuthority: this.services.persistence.authority,
      requiredContract: { name: "pico.plugin-host", major: 1 },
    };
  }
  private async tool(
    call: FixedToolCall,
    signal: AbortSignal,
    op:
      "spawn" | "models" | "send" | "project_threads" | "children" | "history",
  ) {
    if (signal.aborted)
      return {
        status: "interrupted" as const,
        reason: "cancelled before collaboration action",
        effectCertainty: "none" as const,
      };
    try {
      let value: unknown;
      if (op === "models")
        value = (this.services.modelCatalog?.listProviders() ?? []).map(
          (p) => ({
            id: p.id,
            typeId: p.typeId,
            label: p.label,
            protocol: p.protocol,
            models: p.models,
          }),
        );
      else if (op === "spawn") {
        const input = call.actualArguments,
          prompt = this.text(input.prompt, 20000, "prompt"),
          title = this.text(input.title, 120, "title"),
          parentThreadId = call.threadId as ThreadId;
        if (!this.services.spawnThread)
          throw new DomainError(
            "unavailable",
            "collaboration.spawn_unavailable",
            "Child Thread creation is unavailable.",
          );
        this.relation(parentThreadId);
        if (!this.owns(call.actor, parentThreadId))
          throw new DomainError(
            "forbidden",
            "collaboration.owner",
            "Caller does not own the parent Thread.",
          );
        const reply = await this.services.spawnThread(this.context(call), {
          parentThreadId,
          title,
          message: prompt,
        });
        if (reply.kind === "rejected")
          throw new DomainError(
            reply.error.category,
            reply.error.code,
            reply.error.message,
          );
        if (reply.kind !== "committed")
          throw new DomainError(
            "busy",
            "collaboration.spawn_pending",
            "Child Thread creation is still pending.",
          );
        value = {
          threadId: reply.value.threadId,
          title: reply.value.title,
          projectId: reply.value.projectId ?? null,
        };
      } else if (op === "send") {
        const target = this.text(
            call.actualArguments.thread_id,
            160,
            "thread_id",
          ),
          message = this.text(call.actualArguments.message, 20000, "message");
        if (!this.accessible(call.actor, call.threadId, target))
          throw new DomainError(
            "forbidden",
            "collaboration.scope",
            "Target Thread is outside the current Project or Thread tree.",
          );
        const targetView = this.services.threads().get(target as ThreadId);
        if (
          targetView.kind !== "found" ||
          targetView.value.archived ||
          targetView.value.displayState === "archived"
        )
          throw new DomainError(
            "forbidden",
            "collaboration.target_inactive",
            "Messages can only be sent to active Threads.",
          );
        const messageId = `collab:${call.executionId}`;
        const reply = this.services.threads().submit(this.context(call), {
          threadId: target as ThreadId,
          messageId,
          text: message,
          origin: { kind: "thread", sourceThreadId: call.threadId },
        });
        if (reply.kind === "rejected")
          throw new DomainError(
            reply.error.category,
            reply.error.code,
            reply.error.message,
          );
        value =
          reply.kind === "committed"
            ? {
                threadId: target,
                messageId: reply.value.messageId,
                acceptedSeq: reply.value.acceptedSeq,
                duplicate: reply.duplicate,
              }
            : { accepted: true };
      } else if (op === "project_threads") {
        const rel = this.relation(call.threadId);
        if (!this.owns(call.actor, call.threadId))
          throw new DomainError(
            "forbidden",
            "collaboration.owner",
            "Caller does not own this Thread.",
          );
        if (!rel.projectId)
          return {
            status: "completed" as const,
            result: { value: [] },
            effectCertainty: "none" as const,
          };
        const offset = this.integer(call.actualArguments.offset, 0, 100000),
          limit = this.integer(call.actualArguments.limit, 50, 100),
          threads = this.services
            .threads()
            .list({ limit: 500, archived: false })
            .filter(
              (t) =>
                this.services.relationships?.get(t.threadId)?.projectId ===
                rel.projectId,
            );
        value = threads.slice(offset, offset + limit);
      } else if (op === "children") {
        const parent =
          typeof call.actualArguments.thread_id === "string"
            ? call.actualArguments.thread_id
            : call.threadId;
        if (
          parent === call.threadId
            ? !this.owns(call.actor, parent)
            : !this.accessible(call.actor, call.threadId, parent)
        )
          throw new DomainError(
            "forbidden",
            "collaboration.scope",
            "Thread is outside the current Project or Thread tree.",
          );
        const limit = this.integer(call.actualArguments.limit, 50, 100);
        value = (
          this.services.relationships?.children(parent as ThreadId) ?? []
        )
          .filter((t) => !t.archived)
          .slice(0, limit);
      } else
        value = this.history(call.actor, call.threadId, call.actualArguments);
      return {
        status: "completed" as const,
        result: { value: json(value) },
        effectCertainty:
          op === "send" || op === "spawn"
            ? ("observed" as const)
            : ("none" as const),
      };
    } catch (error) {
      return {
        status: "failed" as const,
        error: asContractError(error),
        effectCertainty: "none" as const,
      };
    }
  }
  private history(actor: ActorRef, threadId: string, args: JsonObject) {
    const target =
      typeof args.thread_id === "string" && args.thread_id
        ? args.thread_id
        : threadId;
    if (!this.owns(actor, threadId))
      throw new DomainError(
        "forbidden",
        "collaboration.owner",
        "Caller does not own the source Thread.",
      );
    if (target !== threadId && !this.accessible(actor, threadId, target))
      throw new DomainError(
        "forbidden",
        "collaboration.scope",
        "History is outside the current Project or Thread tree.",
      );
    if (!this.owns(actor, target))
      throw new DomainError(
        "forbidden",
        "collaboration.owner",
        "Caller does not own this Thread.",
      );
    const rows = this.services
      .threads()
      .history(target as ThreadId, { limit: 500 });
    if (typeof args.record_seq === "string") {
      const item = rows.find((x) => x.seq === args.record_seq);
      if (!item)
        throw new DomainError(
          "not_found",
          "collaboration.history_record",
          "History record was not found.",
        );
      const text = JSON.stringify(item),
        offset = this.integer(args.offset, 0, text.length),
        chunkChars = this.integer(args.chunk_chars, 8000, 16000);
      if (offset > text.length)
        throw new DomainError(
          "validation",
          "collaboration.history_offset",
          "Chunk offset is outside the record.",
        );
      return {
        mode: "chunk",
        threadId: target,
        record_seq: item.seq,
        offset,
        next_offset: Math.min(text.length, offset + chunkChars),
        complete: offset + chunkChars >= text.length,
        text: text.slice(offset, offset + chunkChars),
      };
    }
    const after =
        typeof args.after_seq === "string" ? BigInt(args.after_seq) : 0n,
      limit = this.integer(args.limit, 50, 100),
      items = rows.filter((x) => BigInt(x.seq) > after).slice(0, limit);
    const result = { mode: "page", threadId: target, items };
    if (JSON.stringify(result).length > 16000)
      throw new DomainError(
        "quota",
        "collaboration.history_page_too_large",
        "History page exceeds 16000 characters; request a smaller limit.",
      );
    return result;
  }
  private childrenHttp(r: PluginHttpRequest) {
    const threadId =
      typeof r.query.threadId === "string" ? r.query.threadId : "";
    if (!threadId)
      throw new DomainError(
        "validation",
        "collaboration.thread_required",
        "threadId is required.",
      );
    if (!this.owns(r.actor, threadId))
      throw new DomainError(
        "forbidden",
        "collaboration.owner",
        "Caller does not own this Thread.",
      );
    const children =
      this.services.relationships?.children(threadId as ThreadId) ?? [];
    return {
      children: children
        .filter((t) => !t.archived)
        .map((child) => ({
          id: child.threadId,
          title: child.title,
          state:
            child.displayState === "waiting" ? "running" : child.displayState,
          executorLabel: child.modelSelection.modelId,
          pauseReason: child.blockers[0]?.reasonCode ?? null,
        })),
    };
  }
  private messageHttp(r: PluginHttpRequest) {
    if (r.actor.kind !== "user")
      throw new DomainError(
        "forbidden",
        "collaboration.user_only",
        "Only users can use this UI route.",
      );
    const threadId = String(r.body.childThreadId ?? r.body.threadId ?? ""),
      source = String(r.body.parentThreadId ?? r.body.sourceThreadId ?? ""),
      message = this.text(r.body.message, 20000, "message");
    if (
      !this.owns(r.actor, source) ||
      !this.accessible(r.actor, source, threadId)
    )
      throw new DomainError(
        "forbidden",
        "collaboration.scope",
        "Target Thread is outside the current tree.",
      );
    return this.services.threads().submit(r.context, {
      threadId: threadId as ThreadId,
      messageId: `collab:${r.context.operationId}`,
      text: message,
      origin: { kind: "user" },
    });
  }
  private stateHttp(r: PluginHttpRequest) {
    if (r.actor.kind !== "user")
      throw new DomainError(
        "forbidden",
        "collaboration.user_only",
        "Only a user can change Child Thread state.",
      );
    const parentId = String(r.body.parentThreadId ?? ""),
      threadId = String(
        r.body.childThreadId ?? r.body.threadId ?? "",
      ) as ThreadId,
      action = r.body.action;
    if (!this.services.relationships?.get(threadId))
      throw new DomainError(
        "not_found",
        "collaboration.thread_unavailable",
        "Thread is unavailable.",
      );
    if (
      !this.owns(r.actor, parentId) ||
      !this.accessible(r.actor, parentId, threadId)
    )
      throw new DomainError(
        "forbidden",
        "collaboration.scope",
        "Child Thread is outside the current tree.",
      );
    if (action === "pause")
      return this.services.threads().pause(r.context, threadId);
    if (action === "resume" || action === "continue")
      return this.services.threads().continue(r.context, threadId);
    throw new DomainError(
      "validation",
      "collaboration.action_invalid",
      "Use pause or resume.",
    );
  }
  private text(v: unknown, max: number, name: string) {
    if (typeof v !== "string" || !v.trim() || v.length > max)
      throw new DomainError(
        "validation",
        "collaboration.input_invalid",
        `${name} is required and must be at most ${max} characters.`,
      );
    return v;
  }
  private integer(v: unknown, fallback: number, max: number) {
    if (v === undefined) return fallback;
    if (!Number.isSafeInteger(v) || Number(v) < 0 || Number(v) > max)
      throw new DomainError(
        "validation",
        "collaboration.number_invalid",
        "Pagination value is invalid.",
      );
    return Number(v);
  }
}
