import { randomUUID } from "node:crypto";
import type {
  CommandContext,
  JsonObject,
  Revision,
  ThreadId,
} from "../contracts/common.js";
import type { OwnerRef } from "../contracts/common.js";
import type {
  PluginHttpRequest,
  PluginRuntime,
  PluginServices,
} from "./contracts.js";
import { digestJson } from "../codec/digest.js";
import { DomainError } from "../codec/errors.js";

export type TodoStatus = "todo" | "in_progress" | "blocked" | "done";
export interface TodoItem {
  id: string;
  title: string;
  status: TodoStatus;
  note?: string;
  next_action?: string;
  blocker?: string;
}
export interface TodoPhase {
  id: string;
  title: string;
  status: TodoStatus;
  blocker?: string;
  tasks: TodoItem[];
}
export interface TodoState {
  phases: TodoPhase[];
  tasks: TodoItem[];
}
const todoItemSchema = {
  type: "object",
  additionalProperties: false,
  required: ["id", "title", "status"],
  properties: {
    id: { type: "string", minLength: 1, maxLength: 160 },
    title: { type: "string", minLength: 1, maxLength: 240 },
    status: { enum: ["todo", "in_progress", "blocked", "done"] },
    note: { type: "string", maxLength: 4000 },
    next_action: { type: "string", maxLength: 4000 },
    blocker: { type: "string", maxLength: 4000 },
  },
};
const stateSchema = {
  type: "object",
  additionalProperties: false,
  required: ["phases", "tasks"],
  properties: {
    phases: {
      type: "array",
      maxItems: 100,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "title", "status", "tasks"],
        properties: {
          id: { type: "string", minLength: 1, maxLength: 160 },
          title: { type: "string", minLength: 1, maxLength: 240 },
          status: { enum: ["todo", "in_progress", "blocked", "done"] },
          blocker: { type: "string", maxLength: 4000 },
          tasks: { type: "array", maxItems: 100, items: todoItemSchema },
        },
      },
    },
    tasks: { type: "array", maxItems: 100, items: todoItemSchema },
  },
} as JsonObject;
const listSchema = {
  type: "object",
  additionalProperties: false,
  properties: { include_done: { type: "boolean" } },
} as JsonObject;
const editSchema = {
  type: "object",
  additionalProperties: false,
  required: ["expected_revision", "operations"],
  properties: {
    expected_revision: { type: "string", minLength: 1, maxLength: 64 },
    operations: {
      type: "array",
      minItems: 1,
      maxItems: 100,
      items: { type: "object" },
    },
  },
} as JsonObject;
const owner: OwnerRef = {
  moduleId: "pico.todo",
  entityType: "plugin",
  entityId: "pico.todo",
};
const blank = (): TodoState => ({ phases: [], tasks: [] });
const fail = (
  code: string,
  message: string,
  category: "validation" | "not_found" | "conflict" = "validation",
): never => {
  throw new DomainError(category, code, message);
};
function title(v: unknown, label: string, max = 240) {
  if (typeof v !== "string" || !v.trim() || v.length > max)
    fail(
      "todo.input_invalid",
      `${label} must be a nonempty string of at most ${max} characters.`,
    );
  return (v as string).trim();
}
function note(v: unknown, label: string) {
  if (
    v !== undefined &&
    v !== null &&
    (typeof v !== "string" || v.length > 4000)
  )
    fail(
      "todo.input_invalid",
      `${label} must be text of at most 4000 characters.`,
    );
  return v === null ? undefined : (v as string | undefined);
}
function status(v: unknown): TodoStatus {
  if (!["todo", "in_progress", "blocked", "done"].includes(String(v)))
    fail("todo.status_invalid", "Unknown Todo status.");
  return v as TodoStatus;
}
function jsonResult<T>(value: T) {
  return JSON.parse(JSON.stringify(value)) as JsonObject;
}
function commandContext(
  services: PluginServices,
  call: import("../contracts/tool.js").FixedToolCall,
): CommandContext {
  return {
    operationId: call.executionId,
    actor: call.actor,
    receiverAuthority: services.persistence.authority,
    requiredContract: { name: "pico.plugin-host", major: 1 },
  };
}

export class TodoPlugin {
  readonly runtime: PluginRuntime;
  constructor(private readonly services: PluginServices) {
    const listDigest = digestJson(listSchema),
      editDigest = digestJson(editSchema);
    this.runtime = {
      manifest: {
        pluginId: "pico.todo",
        pluginVersion: "1.0.0",
        hostApi: { name: "pico.plugin-host", major: 1 },
        entrypoints: { runtime: "builtin:todo", ui: "index.html" },
        uiAssetsRoot: "ui/pico.todo",
        capabilities: ["plugin.state.read", "plugin.state.write"],
        stateSchemas: [
          {
            schemaId: "todo.v1",
            revision: "1" as Revision,
            dialect: "json-schema-draft-07",
            schema: stateSchema,
          },
        ],
        contributions: [{ kind: "panel", id: "todo" }],
        tools: [
          {
            descriptor: {
              toolId: "pico.todo.todo_list",
              owner,
              name: "todo_list",
              description:
                "Read this Thread Todo list; completed entries are filtered by default.",
              inputSchema: listSchema,
              schema: {
                owner,
                schemaId: "todo_list.v1",
                revision: "1" as Revision,
                dialect: "json-schema-draft-07",
                digest: listDigest,
              },
              source: "runtime",
              target: { kind: "runtime", handlerId: "todo_list" },
              resultMaxBytes: 64_000,
              runWithinMs: 5_000,
            },
            modelVisibleByDefault: true,
          },
          {
            descriptor: {
              toolId: "pico.todo.todo_edit",
              owner,
              name: "todo_edit",
              description:
                "Apply an atomic batch of Todo operations against an expected revision.",
              inputSchema: editSchema,
              schema: {
                owner,
                schemaId: "todo_edit.v1",
                revision: "1" as Revision,
                dialect: "json-schema-draft-07",
                digest: editDigest,
              },
              source: "runtime",
              target: { kind: "runtime", handlerId: "todo_edit" },
              resultMaxBytes: 64_000,
              runWithinMs: 10_000,
            },
            modelVisibleByDefault: true,
          },
        ],
      },
      contributions: {
        panels: [
          {
            id: "todo",
            label: "Todo",
            placement: "thread-toolbar",
            schema: { type: "object", additionalProperties: false },
          },
        ],
        ui: [
          {
            entryId: "webui",
            entry: "webui",
            entrypoint: "index.html",
            id: "todo-panel",
            slot: "thread.toolbar",
            label: "Todo",
            description: "View and edit Thread Todos.",
            component: "TodoPanel",
            placement: "thread-toolbar",
            supportsPopover: true,
            toolNames: ["todo_list", "todo_edit"],
          },
        ],
      },
      routes: [
        {
          method: "GET",
          path: "/threads",
          capability: "plugin.state.read",
          handle: (r) =>
            this.listHttp(
              String(r.query.threadId ?? ""),
              r.query.include_done === "true",
            ),
        },
        {
          method: "POST",
          path: "/edit",
          capability: "plugin.state.write",
          handle: (r) => this.editHttp(r),
        },
      ],
      toolHandlers: {
        todo_list: async (call, signal) => {
          if (signal.aborted)
            return {
              status: "interrupted",
              reason: "cancelled",
              effectCertainty: "none",
            };
          const result = this.list(
            call.threadId,
            call.actualArguments.include_done === true,
          );
          return {
            status: "completed",
            result: { value: jsonResult(result) },
            effectCertainty: "none",
          };
        },
        todo_edit: async (call, signal) => {
          if (signal.aborted)
            return {
              status: "interrupted",
              reason: "cancelled before edit",
              effectCertainty: "none",
            };
          const args = call.actualArguments as {
            expected_revision: string;
            operations: unknown[];
          };
          try {
            const result = this.edit(
              call.threadId as ThreadId,
              args.expected_revision as Revision,
              args.operations,
              commandContext(this.services, call),
            );
            return {
              status: "completed",
              result: { value: jsonResult(result) },
              effectCertainty: "observed",
            };
          } catch (e) {
            return {
              status: "failed",
              error: {
                category: e instanceof DomainError ? e.category : "internal",
                code: e instanceof DomainError ? e.code : "todo.failure",
                message: e instanceof Error ? e.message : "Todo edit failed.",
              },
              effectCertainty: "none",
            };
          }
        },
      },
    };
  }
  private listHttp(threadId: string, includeDone = false) {
    const result = this.list(threadId, includeDone),
      items = [
        ...result.phases.flatMap((phase) => [
          { ...phase, type: "phase" as const },
          ...phase.tasks.map((task) => ({ ...task, type: "task" as const })),
        ]),
        ...result.tasks.map((task) => ({ ...task, type: "task" as const })),
      ];
    return {
      threadId,
      revision: Number(result.revision),
      items,
      openCount: items.filter((x) => x.status !== "done").length,
    };
  }
  list(threadId: string, includeDone = false) {
    if (!threadId) fail("todo.thread_required", "thread_id is required.");
    const row = this.services.state.get<TodoState>(
        "pico.todo",
        `thread/${threadId}`,
      ),
      state = row?.value ?? blank();
    const visible = (x: TodoItem) => includeDone || x.status !== "done";
    return {
      thread_id: threadId,
      revision: row?.revision ?? ("0" as Revision),
      phases: state.phases
        .filter(
          (p) => includeDone || p.status !== "done" || p.tasks.some(visible),
        )
        .map((p) => ({ ...p, tasks: p.tasks.filter(visible) })),
      tasks: state.tasks.filter(visible),
    };
  }
  edit(
    threadId: ThreadId,
    expectedRevision: Revision,
    operations: unknown[],
    ctx: CommandContext,
  ) {
    if (!/^(0|[1-9][0-9]*)$/.test(expectedRevision))
      fail(
        "todo.revision_invalid",
        "Expected revision must be a nonnegative decimal counter.",
      );
    if (
      !Array.isArray(operations) ||
      operations.length < 1 ||
      operations.length > 100
    )
      fail("todo.operation_count", "Todo edits require 1–100 operations.");
    const key = `thread/${threadId}`,
      old = this.services.state.get<TodoState>("pico.todo", key),
      actual = old?.revision ?? ("0" as Revision);
    if (actual !== expectedRevision)
      fail(
        "todo.revision_conflict",
        "Todo list changed; read it again before editing.",
        "conflict",
      );
    const state = structuredClone(old?.value ?? blank()),
      refs = new Map<string, string>();
    for (const raw of operations) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw))
        fail(
          "todo.operation_invalid",
          "Each Todo operation must be an object.",
        );
      const op = raw as Record<string, unknown>;
      switch (op.op) {
        case "add_phase": {
          const phaseId =
            typeof op.id === "string" && op.id ? op.id : randomUUID();
          this.uniqueId(state, phaseId);
          if (typeof op.client_ref === "string") {
            if (refs.has(op.client_ref))
              fail("todo.client_ref_duplicate", "client_ref is repeated.");
            refs.set(op.client_ref, phaseId);
          }
          state.phases.push({
            id: phaseId,
            title: title(op.title, "phase title"),
            status: op.status === undefined ? "todo" : status(op.status),
            tasks: [],
          });
          break;
        }
        case "add": {
          const phaseId = this.resolveRef(op.phase_id, refs);
          const task: TodoItem = {
            id: typeof op.id === "string" && op.id ? op.id : randomUUID(),
            title: title(op.title, "task title"),
            status: op.status === undefined ? "todo" : status(op.status),
          };
          this.uniqueId(state, task.id);
          const n = note(op.note, "note"),
            nextAction = note(op.next_action, "next_action"),
            blocker = note(op.blocker, "blocker");
          if (n !== undefined) task.note = n;
          if (nextAction !== undefined) task.next_action = nextAction;
          if (blocker !== undefined) task.blocker = blocker;
          if (task.status === "blocked" && !task.blocker)
            fail("todo.blocker_required", "Blocked tasks require a blocker.");
          const phase = phaseId
            ? state.phases.find((p) => p.id === phaseId)
            : undefined;
          if (phase) phase.tasks.push(task);
          else state.tasks.push(task);
          if (typeof op.client_ref === "string") {
            if (refs.has(op.client_ref))
              fail("todo.client_ref_duplicate", "client_ref is repeated.");
            refs.set(op.client_ref, task.id);
          }
          break;
        }
        case "update": {
          const id = this.resolveRef(op.id, refs);
          if (!id) fail("todo.item_id", "Todo item ID is required.");
          const item = this.findItem(state, id as string);
          if (!item)
            fail("todo.item_missing", "Todo item was not found.", "not_found");
          const target = item as TodoItem;
          if (op.title !== undefined) target.title = title(op.title, "title");
          if (op.note !== undefined) {
            const v = note(op.note, "note");
            if (v === undefined) delete target.note;
            else target.note = v;
          }
          if (op.next_action !== undefined) {
            const v = note(op.next_action, "next_action");
            if (v === undefined) delete target.next_action;
            else target.next_action = v;
          }
          if (op.blocker !== undefined) {
            const v = note(op.blocker, "blocker");
            if (v === undefined) delete target.blocker;
            else target.blocker = v;
          }
          if (target.status === "blocked" && !target.blocker)
            fail("todo.blocker_required", "Blocked tasks require a blocker.");
          break;
        }
        case "set_status": {
          const id = this.resolveRef(op.id, refs);
          if (!id) fail("todo.item_id", "Todo item ID is required.");
          const item = this.findItem(state, id as string);
          if (!item)
            fail("todo.item_missing", "Todo item was not found.", "not_found");
          const target = item as TodoItem;
          target.status = status(op.status);
          if (target.status === "blocked") {
            const b = note(op.blocker ?? target.blocker, "blocker");
            if (!b)
              fail("todo.blocker_required", "Blocked tasks require a blocker.");
            target.blocker = b as string;
          } else if (op.blocker !== undefined) {
            const b = note(op.blocker, "blocker");
            if (b === undefined) delete target.blocker;
            else target.blocker = b;
          }
          break;
        }
        case "move": {
          const id = this.resolveRef(op.id, refs);
          if (!id) fail("todo.item_id", "Todo item ID is required.");
          const found = this.detach(state, id as string);
          if (!found)
            fail("todo.item_missing", "Todo item was not found.", "not_found");
          const target = this.resolveRef(op.phase_id, refs),
            phase = target
              ? state.phases.find((p) => p.id === target)
              : undefined;
          if (target && !phase)
            fail(
              "todo.phase_missing",
              "Target phase was not found.",
              "not_found",
            );
          const list = phase ? phase.tasks : state.tasks,
            index = op.index === undefined ? list.length : op.index;
          if (
            !Number.isSafeInteger(index) ||
            Number(index) < 0 ||
            Number(index) > list.length
          )
            fail(
              "todo.move_index",
              "Move index is outside the destination list.",
            );
          list.splice(Number(index), 0, found as TodoItem);
          break;
        }
        case "delete": {
          const id = this.resolveRef(op.id, refs);
          if (!id) fail("todo.item_id", "Todo item ID is required.");
          if (state.phases.some((p) => p.id === id)) {
            const index = state.phases.findIndex((p) => p.id === id),
              phase = state.phases[index]!;
            state.phases.splice(index, 1);
            state.tasks.push(...phase.tasks);
          } else if (!this.detach(state, id as string))
            fail("todo.item_missing", "Todo item was not found.", "not_found");
          break;
        }
        default:
          fail("todo.operation_unknown", "Unknown Todo operation.");
      }
    }
    const all = [...state.tasks, ...state.phases.flatMap((p) => p.tasks)];
    if (
      all.length > 100 ||
      all.filter((x) => x.status !== "done").length > 50 ||
      state.phases.length > 100
    )
      fail(
        "todo.limit",
        "Todo list exceeds 100 total items, 50 unfinished items, or 100 phases.",
      );
    for (const phase of state.phases) {
      if (phase.status === "blocked" && !phase.blocker)
        fail("todo.blocker_required", "Blocked phases require a blocker.");
      if (
        phase.status === "done" &&
        phase.tasks.some((t) => t.status !== "done")
      )
        fail(
          "todo.phase_incomplete",
          "A done phase cannot contain unfinished tasks.",
        );
    }
    const saved = this.services.state.put<TodoState>(ctx, {
      pluginId: "pico.todo",
      key,
      schemaId: "todo.v1",
      value: state,
      expectedRevision: old?.revision ?? null,
    });
    if (saved.kind === "rejected")
      throw new DomainError(
        saved.error.category,
        saved.error.code,
        saved.error.message,
      );
    return {
      thread_id: threadId,
      revision: saved.kind === "committed" ? saved.value.revision : actual,
      phases: state.phases,
      tasks: state.tasks,
    };
  }
  private editHttp(request: PluginHttpRequest) {
    if (request.actor.kind !== "user")
      fail("todo.user_only", "Only the user can edit Todos.");
    const expected =
      request.body.expectedRevision ?? request.body.expected_revision;
    if (
      typeof request.body.threadId !== "string" ||
      (typeof expected !== "string" && typeof expected !== "number") ||
      !Array.isArray(request.body.operations)
    )
      fail(
        "todo.input_invalid",
        "threadId, expectedRevision, and operations are required.",
      );
    const result = this.edit(
      request.body.threadId as ThreadId,
      String(expected) as Revision,
      request.body.operations as unknown[],
      request.context,
    );
    return { ...result, revision: Number(result.revision) };
  }
  private findItem(state: TodoState, id: string) {
    return (
      state.tasks.find((x) => x.id === id) ??
      state.phases.flatMap((p) => p.tasks).find((x) => x.id === id)
    );
  }
  private detach(state: TodoState, id: string) {
    const lists = [state.tasks, ...state.phases.map((p) => p.tasks)];
    for (const list of lists) {
      const i = list.findIndex((x) => x.id === id);
      if (i >= 0) return list.splice(i, 1)[0];
    }
    return undefined;
  }
  private uniqueId(state: TodoState, id: string) {
    if (
      state.tasks.some((x) => x.id === id) ||
      state.phases.some((p) => p.id === id || p.tasks.some((t) => t.id === id))
    )
      fail("todo.id_duplicate", "Todo IDs must be unique.");
  }
  private resolveRef(
    value: unknown,
    refs: Map<string, string>,
  ): string | undefined {
    if (value === undefined || value === null) return undefined;
    if (typeof value !== "string")
      fail("todo.reference_invalid", "Todo references must be text.");
    return refs.get(value as string) ?? (value as string);
  }
}
