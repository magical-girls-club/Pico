import type {
  CommandContext,
  JsonObject,
  OwnerRef,
  Revision,
  ThreadId,
} from "../contracts/common.js";
import type { FixedToolCall } from "../contracts/tool.js";
import { commandIntentDigest } from "../codec/intent.js";
import { digestJson } from "../codec/digest.js";
import { DomainError } from "../codec/errors.js";
import type { PluginRuntime, PluginServices } from "./contracts.js";
import { scopePluginServices } from "./scoped-services.js";

const schema = (required: string[], properties: JsonObject): JsonObject => ({
  type: "object",
  additionalProperties: false,
  required,
  properties,
});
const workspaceInfoSchema = schema([], {});
const noteSchema = schema(["note"], {
  note: { type: "string", minLength: 1, maxLength: 4000 },
});
const owner = (pluginId: string): OwnerRef => ({
  moduleId: pluginId,
  entityType: "plugin",
  entityId: pluginId,
});
const rev = (value: number): Revision => String(value) as Revision;
const commandContext = (
  call: FixedToolCall,
  services: PluginServices,
): CommandContext => ({
  operationId: call.executionId,
  actor: call.actor,
  receiverAuthority: services.persistence.authority,
  requiredContract: { name: "pico.plugin-host", major: 1 },
});
const threadId = (call: FixedToolCall): ThreadId => call.threadId;

type Note = { id: string; text: string; createdAt: string; actorId: string };
type NotesState = { notes: Note[]; revision: Revision };
const MAX_NOTES_PER_THREAD = 100;
const MAX_NOTE_CHARS = 4000;
const MAX_TOTAL_CHARS = 100_000;

function checkedThread(services: PluginServices, id: ThreadId) {
  const result = services.threads().get(id);
  if (result.kind !== "found" || result.value.archived) {
    throw new DomainError(
      "not_found",
      "companion.thread_unavailable",
      "Thread is unavailable.",
    );
  }
  return result.value;
}

function registerReceipt(
  services: PluginServices,
  pluginId: string,
  ctx: CommandContext,
  intent: unknown,
  action: string,
  ownerRef: OwnerRef,
  thread: ThreadId | undefined,
  value: JsonObject,
) {
  const repository = services.repository(pluginId);
  const key = `receipt/${ctx.operationId}`;
  const digest = commandIntentDigest(
    ctx,
    intent,
    services.persistence.authority,
  );
  return services.persistence.transaction(() => {
    const old = repository.get<{ digest: string; value: JsonObject }>(key);
    if (old) {
      if (old.value.digest !== digest.value)
        throw new DomainError(
          "conflict",
          "command.id_reused",
          "Operation ID was already used for another request.",
        );
      return { ...structuredClone(old.value.value), duplicate: true };
    }
    repository.put(key, { digest: digest.value, value }, null);
    services.persistence.audit.record({
      owner: ownerRef,
      eventType: action,
      operationId: ctx.operationId,
      actor: ctx.actor,
      inputDigest: digest,
      summary: { threadId: thread ?? null, result: value },
      usageClass: "control",
    });
    return { ...structuredClone(value), duplicate: false };
  });
}

export class WorkspaceCompanion {
  readonly runtime: PluginRuntime;
  constructor(private readonly services: PluginServices) {
    const pluginId = "pico.workspace";
    this.runtime = {
      manifest: {
        pluginId,
        pluginVersion: "1.0.0",
        hostApi: { name: "pico.plugin-host", major: 1 },
        entrypoints: { runtime: "builtin:workspace" },
        capabilities: ["plugin.state.read", "plugin.state.write"],
        stateSchemas: [
          {
            schemaId: "workspace.v1",
            revision: rev(1),
            dialect: "json-schema-draft-07",
            schema: schema([], {
              callsFromThisPlugin: { type: "integer", minimum: 0 },
            }),
          },
        ],
        tools: [
          {
            descriptor: {
              toolId: `${pluginId}.workspace_info`,
              owner: owner(pluginId),
              name: "workspace_info",
              description:
                "Read the selected workspace and execution environment for this Thread.",
              inputSchema: workspaceInfoSchema,
              schema: {
                owner: owner(pluginId),
                schemaId: "workspace_info.v1",
                revision: rev(1),
                dialect: "json-schema-draft-07",
                digest: digestJson(workspaceInfoSchema),
              },
              source: "runtime",
              target: { kind: "runtime", handlerId: "workspace_info" },
              resultMaxBytes: 8192,
              runWithinMs: 5000,
            },
            modelVisibleByDefault: true,
          },
        ],
        commands: [
          {
            name: "workspace",
            description:
              "Show the selected workspace and execution environment.",
          },
        ],
      },
      commands: [
        {
          pluginId,
          name: "workspace",
          description: "Show the selected workspace and execution environment.",
          execute: ({ commandContext: ctx, threadId: id }) => {
            if (!id) return { text: "Choose a thread first." };
            const thread = checkedThread(this.services, id);
            const workspace = this.services.workspace?.get(id);
            const kind = workspace?.kind ?? "runtime";
            const label = workspace?.label ?? "Chat";
            const path = workspace?.workspacePath;
            if (kind !== "runtime")
              this.services.emit?.(
                { moduleId: pluginId, entityType: "thread", entityId: id },
                "workspace-inspected",
                { kind, label, ...(path ? { workspacePath: path } : {}) },
              );
            const text =
              kind === "runtime"
                ? "This Chat Thread has no attached workspace."
                : `Workspace: ${path || "Not set"}\nExecutor: ${label}`;
            registerReceipt(
              this.services,
              pluginId,
              ctx,
              { command: "workspace", threadId: id },
              "workspace.inspected",
              owner(pluginId),
              id,
              { text, threadTitle: thread.title },
            );
            return { text };
          },
        },
      ],
      toolHandlers: {
        workspace_info: async (call) => {
          const id = threadId(call);
          checkedThread(this.services, id);
          const ctx = commandContext(call, this.services);
          const workspace = this.services.workspace?.get(id);
          const result = this.services.persistence.transaction(() => {
            const key = `thread/${id}`;
            const repository = this.services.repository(pluginId);
            const receiptKey = `receipt/${ctx.operationId}`;
            const intent = { tool: "workspace_info", threadId: id };
            const digest = commandIntentDigest(
              ctx,
              intent,
              this.services.persistence.authority,
            );
            const receipt = repository.get<{
              digest: string;
              value: JsonObject;
            }>(receiptKey);
            if (receipt) {
              if (receipt.value.digest !== digest.value)
                throw new DomainError(
                  "conflict",
                  "command.id_reused",
                  "Operation ID was already used for another request.",
                );
              return structuredClone(receipt.value.value);
            }
            const current = this.services.state.get<{
              callsFromThisPlugin: number;
            }>(pluginId, key);
            const count = (current?.value.callsFromThisPlugin ?? 0) + 1;
            const state = { callsFromThisPlugin: count };
            this.services.state.put(ctx, {
              pluginId,
              key,
              schemaId: "workspace.v1",
              value: state,
              expectedRevision: current?.revision ?? null,
            });
            const value = {
              project: this.services.projects.forThread(id)?.name ?? null,
              workspace: workspace?.workspacePath ?? null,
              executor: workspace?.label ?? "Chat",
              environmentId: workspace?.environmentId ?? null,
              callsFromThisPlugin: count,
            };
            repository.put(receiptKey, { digest: digest.value, value }, null);
            this.services.persistence.audit.record({
              owner: owner(pluginId),
              eventType: "workspace.info.read",
              operationId: ctx.operationId,
              actor: ctx.actor,
              inputDigest: digest,
              summary: { threadId: id, count },
              usageClass: "control",
            });
            return value;
          });
          return {
            status: "completed",
            result: { value: result },
            effectCertainty: "observed",
          };
        },
      },
    };
  }
}

export class BuiltinHelpCompanion {
  readonly runtime: PluginRuntime;
  constructor(private readonly services: PluginServices) {
    const pluginId = "pico.commands";
    this.runtime = {
      manifest: {
        pluginId,
        pluginVersion: "1.0.0",
        hostApi: { name: "pico.plugin-host", major: 1 },
        entrypoints: { runtime: "builtin:commands" },
        capabilities: [],
        stateSchemas: [],
        commands: [
          { name: "help", description: "List available slash commands." },
        ],
      },
      commands: [
        {
          pluginId,
          name: "help",
          description: "List available slash commands.",
          execute: ({ commandContext: ctx, threadId }) => {
            const commands = this.services.commands?.list() ?? [];
            const text = commands.length
              ? commands
                  .map((command) => `/${command.name} — ${command.description}`)
                  .join("\n")
              : "No slash commands are currently available.";
            registerReceipt(
              this.services,
              pluginId,
              ctx,
              { command: "help", threadId: threadId ?? null },
              "commands.help.read",
              owner(pluginId),
              threadId,
              { text },
            );
            return { text };
          },
        },
      ],
    };
  }
}

export class ExampleNotesCompanion {
  readonly runtime: PluginRuntime;
  constructor(private readonly services: PluginServices) {
    const pluginId = "pico.example-notes";
    this.runtime = {
      manifest: {
        pluginId,
        pluginVersion: "1.0.0",
        hostApi: { name: "pico.plugin-host", major: 1 },
        entrypoints: { runtime: "builtin:example-notes" },
        capabilities: ["plugin.state.read", "plugin.state.write"],
        stateSchemas: [
          {
            schemaId: "notes.v1",
            revision: rev(1),
            dialect: "json-schema-draft-07",
            schema: schema(["notes", "revision"], {
              notes: {
                type: "array",
                maxItems: MAX_NOTES_PER_THREAD,
                items: { type: "object" },
              },
              revision: { type: "string" },
            }),
          },
        ],
        contributions: [{ kind: "toolbar", id: "notes" }],
        tools: [
          {
            descriptor: {
              toolId: `${pluginId}.save_thread_note`,
              owner: owner(pluginId),
              name: "save_thread_note",
              description:
                "Save a concise note to the current Thread for later reference.",
              inputSchema: noteSchema,
              schema: {
                owner: owner(pluginId),
                schemaId: "save_thread_note.v1",
                revision: rev(1),
                dialect: "json-schema-draft-07",
                digest: digestJson(noteSchema),
              },
              source: "runtime",
              target: { kind: "runtime", handlerId: "save_thread_note" },
              resultMaxBytes: 4096,
              runWithinMs: 5000,
            },
            modelVisibleByDefault: false,
          },
        ],
        commands: [
          { name: "notes", description: "Read notes saved to this Thread." },
        ],
      },
      contributions: {
        ui: [
          {
            entryId: "pico.example-notes",
            id: "notes",
            slot: "thread.toolbar",
            label: "Notes",
            description: "Open notes saved by the example plugin.",
            command: "/notes",
            placement: "thread-toolbar",
          },
        ],
      },
      commands: [
        {
          pluginId,
          name: "notes",
          description: "Read notes saved to this Thread.",
          execute: ({ commandContext: ctx, threadId: id }) => {
            if (!id) return { text: "Choose a thread first." };
            checkedThread(this.services, id);
            const notes = this.state(id).notes;
            const text = notes.length
              ? notes
                  .map((note, index) => `${index + 1}. ${note.text}`)
                  .join("\n")
              : "No notes saved for this Thread.";
            registerReceipt(
              this.services,
              pluginId,
              ctx,
              { command: "notes", threadId: id },
              "notes.read",
              owner(pluginId),
              id,
              { text },
            );
            return { text };
          },
        },
      ],
      toolHandlers: {
        save_thread_note: async (call) => {
          const id = threadId(call);
          checkedThread(this.services, id);
          const args = call.actualArguments as Record<string, unknown>;
          const noteText =
            typeof args?.note === "string" ? args.note.trim() : "";
          if (!noteText || noteText.length > MAX_NOTE_CHARS)
            throw new DomainError(
              "validation",
              "notes.invalid",
              "Note must contain 1–4000 characters.",
            );
          const ctx = commandContext(call, this.services);
          const repository = this.services.repository(pluginId);
          const key = `thread/${id}`;
          const receiptKey = `receipt/${ctx.operationId}`;
          const intent = { threadId: id, note: noteText };
          const digest = commandIntentDigest(
            ctx,
            intent,
            this.services.persistence.authority,
          );
          const result = this.services.persistence.transaction(() => {
            const receipt = repository.get<{
              digest: string;
              result: JsonObject;
            }>(receiptKey);
            if (receipt) {
              if (receipt.value.digest !== digest.value)
                throw new DomainError(
                  "conflict",
                  "command.id_reused",
                  "Operation ID was already used for another request.",
                );
              return {
                ...structuredClone(receipt.value.result),
                duplicate: true,
              };
            }
            const row = repository.get<NotesState>(key);
            const prior = row?.value ?? { notes: [], revision: rev(0) };
            const total = prior.notes.reduce(
              (sum, entry) => sum + entry.text.length,
              0,
            );
            if (
              prior.notes.length >= MAX_NOTES_PER_THREAD ||
              total + noteText.length > MAX_TOTAL_CHARS
            )
              throw new DomainError(
                "quota",
                "notes.capacity",
                "Thread note capacity has been reached.",
              );
            const note: Note = {
              id: ctx.operationId,
              text: noteText,
              createdAt: new Date().toISOString(),
              actorId: call.actor.principalId,
            };
            const next: NotesState = {
              notes: [...prior.notes, note],
              revision: rev(Number(prior.revision) + 1),
            };
            repository.put(key, next, row?.revision ?? null);
            const value = { saved: true, noteId: note.id };
            repository.put(
              receiptKey,
              { digest: digest.value, result: value },
              null,
            );
            this.services.persistence.audit.record({
              owner: owner(pluginId),
              eventType: "notes.saved",
              operationId: ctx.operationId,
              actor: ctx.actor,
              inputDigest: digest,
              summary: { threadId: id, noteId: note.id },
              usageClass: "control",
            });
            this.services.emit?.(
              { moduleId: pluginId, entityType: "thread", entityId: id },
              "thread-note-saved",
              { noteId: note.id },
            );
            return { ...value, duplicate: false };
          });
          return {
            status: "completed",
            result: { value: result },
            effectCertainty: "observed",
          };
        },
      },
    };
  }
  private state(thread: ThreadId): NotesState {
    return (
      this.services
        .repository("pico.example-notes")
        .get<NotesState>(`thread/${thread}`)?.value ?? {
        notes: [],
        revision: rev(0),
      }
    );
  }
}

export function createCompanionPlugins(services: PluginServices) {
  const workspace = new WorkspaceCompanion(
    scopePluginServices(services, "pico.workspace"),
  );
  const help = new BuiltinHelpCompanion(
    scopePluginServices(services, "pico.commands"),
  );
  const notes = new ExampleNotesCompanion(
    scopePluginServices(services, "pico.example-notes"),
  );
  return {
    runtimes: [workspace.runtime, help.runtime, notes.runtime],
    plugins: { workspace, help, notes },
  };
}
