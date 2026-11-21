import type {
  ActorRef,
  CommandContext,
  CommandReply,
  JsonObject,
  OwnerRef,
  QueryReply,
  Revision,
  ThreadId,
} from "../contracts/common.js";
import type { ModelPort, ModelSelection } from "../contracts/model.js";
import type {
  ModelDescriptor,
  ProviderInstance,
  ProviderInstanceView,
} from "../contracts/model.js";
import type { ProviderAdapter } from "../model/provider-adapters.js";
import type { PluginModelRegistrationsPort } from "../model/plugin-registrations.js";
import type { Persistence, OwnerRepository } from "../contracts/persistence.js";
import type {
  FixedToolCall,
  PermissionCheck,
  ToolDescriptor,
  ToolOutcome,
} from "../contracts/tool.js";
import type { ToolDispatchPort } from "../runtime/contracts.js";
import type { ContextServicePort } from "../context/contracts.js";
import type {
  ThreadCoordinatorPort,
  ThreadView,
} from "../runtime/contracts.js";

export interface PluginManifest {
  pluginId: string;
  pluginVersion: string;
  hostApi: { name: string; major: number };
  entrypoints: { runtime?: string; executor?: string; ui?: string };
  uiAssetsRoot?: string;
  capabilities: string[];
  stateSchemas: Array<{
    schemaId: string;
    revision: Revision;
    dialect: string;
    schema: JsonObject;
  }>;
  contributions?: Array<{ kind: string; id: string; priority?: number }>;
  tools?: Array<{
    descriptor: ToolDescriptor;
    modelVisibleByDefault: boolean;
    callSetConstraints?: Array<{
      argument: string;
      values: string[];
      rule: "exclusive";
    }>;
  }>;
  commands?: Array<{ name: string; description: string; usage?: string }>;
  routes?: Array<{
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    path: string;
    capability: string;
  }>;
  modelCalls?: Array<{ purpose: string; selectionMode: "thread" | "fixed" }>;
  projectionPriority?: number;
  enabledByDefault?: boolean;
}
export interface PluginStatePort {
  get<T = unknown>(
    pluginId: string,
    key: string,
  ): { value: T; revision: Revision; schemaId: string } | undefined;
  list<T = unknown>(
    pluginId: string,
    prefix?: string,
  ): Array<{ key: string; value: T; revision: Revision; schemaId: string }>;
  put<T>(
    ctx: CommandContext,
    input: {
      pluginId: string;
      key: string;
      schemaId: string;
      value: T;
      expectedRevision?: Revision | null;
    },
  ): CommandReply<{ revision: Revision }>;
  delete(
    ctx: CommandContext,
    input: { pluginId: string; key: string; expectedRevision: Revision },
  ): CommandReply<{ deleted: boolean }>;
}
export interface PluginAuxModel {
  invoke(input: {
    ctx: CommandContext;
    pluginId: string;
    purpose: string;
    selection: ModelSelection;
    prompt: string;
    sources: import("../contracts/common.js").SourceRef[];
    operationId: string;
  }): Promise<import("../contracts/model.js").ModelCompletion>;
}
export interface PermissionServicePort {
  check(
    call: FixedToolCall,
    options?: { allowAsk?: boolean },
  ): PermissionCheck;
  waitForDecision?(
    approvalId: string,
    signal: AbortSignal,
  ): Promise<"allowed" | "denied" | "cancelled" | "expired">;
  autoReview?(
    call: FixedToolCall,
    approvalId: string,
    signal: AbortSignal,
  ): Promise<"allowed" | "denied" | "unavailable" | undefined>;
  listApprovals?(filter?: {
    threadId?: string;
    status?: ApprovalView["status"];
  }): ApprovalView[];
  configureReviewer?(
    ctx: CommandContext,
    input: {
      threadId: string;
      enabled: boolean;
      denyWithoutApproval: boolean;
      expectedRevision?: Revision;
    },
  ): CommandReply<{ revision: Revision }>;
  reviewerPolicy?(
    threadId: string,
  ):
    | { enabled: boolean; denyWithoutApproval: boolean; revision: Revision }
    | undefined;
  decide(
    ctx: CommandContext,
    input: {
      approvalId: string;
      decision: "allow_once" | "allow_remember" | "deny";
      expectedRevision?: Revision;
    },
  ): CommandReply<{
    status: "allowed" | "denied" | "cancelled";
    grantId?: string;
  }>;
  setRules(
    ctx: CommandContext,
    input: {
      scope: OwnerRef;
      rules: PermissionRule[];
      expectedRevision?: Revision;
    },
  ): CommandReply<{ revision: Revision }>;
  query(approvalId: string): QueryReply<ApprovalView>;
  cancel(
    ctx: CommandContext,
    approvalId: string,
  ): CommandReply<{ cancelled: boolean }>;
  rules(scope: OwnerRef): PermissionRule[];
  setRules(
    ctx: CommandContext,
    input: {
      scope: OwnerRef;
      rules: PermissionRule[];
      expectedRevision?: Revision;
    },
  ): CommandReply<{ revision: Revision }>;
}
export interface ApprovalView {
  approvalId: string;
  executionId: string;
  threadId: string;
  toolId: string;
  actualArgsDigest: string;
  status: "pending" | "allowed" | "denied" | "cancelled" | "expired";
  revision: Revision;
  createdAt: string;
}
export interface PermissionRule {
  toolId: string;
  effect: "allow" | "deny" | "ask";
  argumentDigest?: string;
  source: "user" | "integration" | "inherited";
  actorId?: string;
  createdAt: string;
}
export interface PluginServices {
  persistence: Persistence;
  state: PluginStatePort;
  models: ModelPort;
  auxModel: PluginAuxModel;
  dispatcher: ToolDispatchPort;
  permissions: PermissionServicePort;
  toolCatalog?: () => ToolDescriptor[];
  repository(pluginId: string): OwnerRepository;
  commands?: CommandServices;
  context: ContextServicePort;
  threads: () => ThreadCoordinatorPort;
  spawnThread?: (
    ctx: CommandContext,
    input: {
      parentThreadId: ThreadId;
      title: string;
      message?: string;
      threadId?: ThreadId;
    },
  ) => Promise<CommandReply<ThreadView>>;
  relationships?: {
    get(threadId: ThreadId):
      | {
          threadId: ThreadId;
          parentThreadId: string | null;
          rootThreadId: ThreadId;
          projectId: string | null;
          ownerPrincipalId: string;
        }
      | undefined;
    children(threadId: ThreadId): ThreadView[];
  };
  projects: {
    get(
      projectId: string,
    ):
      | { id: string; name: string; workspacePath?: string; context?: string }
      | undefined;
    forThread(
      threadId: string,
    ):
      | { id: string; name: string; workspacePath?: string; context?: string }
      | undefined;
    list?(): Array<{ id: string; name: string; workspacePath?: string }>;
  };
  /** Narrow read-only view of the selected execution workspace. */
  workspace?: {
    get(threadId: ThreadId):
      | {
          kind: "runtime" | "host" | "container" | "remote-host";
          label: string;
          workspacePath: string | null;
          environmentId?: string;
        }
      | undefined;
  };
  secrets: {
    put(key: string, value: string): { ref: string; revision: string };
    resolve(
      ref: string,
      revision?: string,
    ): Promise<{ value: string; revision: string } | undefined>;
    replace?(
      ref: string,
      expectedRevision: string,
      value: string,
    ): { ref: string; revision: string };
    remove(ref: string): void;
  };
  providerAdapters?: {
    register(typeId: string, adapter: ProviderAdapter): () => void;
  };
  /** Host-owned staged provider/model adapter registry lifecycle. */
  modelRegistrations?: PluginModelRegistrationsPort;
  modelCatalog?: {
    listProviders(): ProviderInstanceView[];
    putProvider(
      ctx: CommandContext,
      instance: ProviderInstance,
      models: ModelDescriptor[],
      expectedRevision?: Revision,
    ): CommandReply<ProviderInstanceView>;
    removeProvider(
      ctx: CommandContext,
      id: string,
      expectedRevision?: Revision,
    ): CommandReply<{ removed: true }>;
    discoverModels(
      ctx: CommandContext,
      id: string,
    ): Promise<CommandReply<ProviderInstanceView>>;
  };
  leases: {
    renew(input: {
      threadId: string;
      pluginId: string;
      leaseId: string;
      ttlMs: number;
    }): Promise<void>;
    release(input: {
      threadId: string;
      pluginId: string;
      leaseId: string;
    }): Promise<void>;
  };
  modelsUsage?: () => unknown[];
  modelsInvocations?: {
    forExecution(threadId: ThreadId, executionId: string): unknown;
  };
  integrations?: {
    mcp?: McpPort;
    qq?: QqManagementPort;
    mcpAdmin?: McpAdminPort;
  };
  emit?(owner: OwnerRef, eventType: string, summary: JsonObject): void;
}
export interface PluginCommandContext {
  commandContext: CommandContext;
  threadId?: ThreadId;
  actor: ActorRef;
  arguments: string;
}
export interface PluginCommandResult {
  text: string;
  data?: JsonObject;
}
export interface PluginCommand {
  pluginId: string;
  name: string;
  description: string;
  execute(
    input: PluginCommandContext,
  ): Promise<PluginCommandResult> | PluginCommandResult;
}
export interface PluginHttpRequest {
  method: string;
  path: string;
  actor: ActorRef;
  params: Record<string, string>;
  query: Record<string, string>;
  body: JsonObject;
  context: CommandContext;
}
export interface PluginHttpRoute {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  capability: string;
  handle(request: PluginHttpRequest): Promise<unknown> | unknown;
}
export interface PluginCommandPort {
  invoke(
    input: PluginCommandContext & { name: string },
  ): Promise<PluginCommandResult>;
}
export interface CommandServices {
  register(command: PluginCommand): void;
  unregister(pluginId: string): void;
  invoke(
    input: PluginCommandContext & { name: string },
  ): Promise<PluginCommandResult>;
  list(): Array<{ pluginId: string; name: string; description: string }>;
}
export interface ProviderTypeContribution {
  id: string;
  label: string;
  description: string;
  addPage?: string;
  editPage?: string;
  protocols: Array<"chat-completions" | "responses">;
  credentialMode: "optional" | "oauth" | "none";
}
export interface ModelParameterControl {
  id: string;
  label: string;
  type: "number" | "boolean" | "select" | "text";
  choices?: string[];
  min?: number;
  max?: number;
  step?: number;
  group?: string;
  description?: string;
  defaultValue?: import("../contracts/common.js").JsonValue;
  choiceLabels?: Record<string, string>;
}
export interface ModelAdapterControlTarget {
  id: string;
  name: string;
  protocol: "chat-completions" | "responses";
}
export interface ModelAdapterContribution {
  id: string;
  label: string;
  description: string;
  protocols: Array<"chat-completions" | "responses">;
  parameterSchema: JsonObject;
  controls: ModelParameterControl[];
  controlsForModel?: (
    model: ModelAdapterControlTarget,
  ) => ModelParameterControl[];
  selectionToParameters?: (
    options: Record<string, string | number | boolean>,
    model?: ModelAdapterControlTarget,
  ) => JsonObject;
  selectionFromParameters?: (
    parameters: JsonObject,
    model?: ModelAdapterControlTarget,
  ) => Record<string, string | number | boolean>;
  temperature: {
    supported: boolean;
    min?: number;
    max?: number;
    step?: number;
    fixedValue?: number;
    description?: string;
  };
}
export interface PluginUiContribution {
  entryId: string;
  label: string;
  description?: string;
  entrypoint?: string;
  entry?: string;
  placement: string;
  slot?:
    | "thread.card"
    | "thread.toolbar"
    | "composer.action"
    | "composer.model"
    | "composer.status"
    | "sidebar.panel"
    | "tool.result"
    | "mcp.server.card";
  id?: string;
  component?: string;
  supportsPopover?: boolean;
  toolNames?: string[];
  /** Existing WebUI slash-command affordance; does not require an iframe entrypoint. */
  command?: string;
  providers?: string[];
  providerType?: string;
  /** Navigable plugin page; thread-bound UI should use a thread slot instead. */
  page?: { id: string; group?: string; externalAuthOrigins?: string[] };
  pipeline?: Array<{ stage: string; order: number }>;
}
export interface PluginCatalogContribution {
  providerTypes?: ProviderTypeContribution[];
  modelAdapters?: ModelAdapterContribution[];
  themes?: Array<{
    id: string;
    label: string;
    appearance: "light" | "dark";
    variables: Record<string, string>;
    coverage?: "complete";
    inheritRoles?: string[];
    background?: { entry: string; path: string };
    brandIcon?: { entry: string; path: string };
    brandLabel?: string;
    pairedThemeId?: string;
  }>;
  panels?: Array<{
    id: string;
    label: string;
    placement: string;
    schema: JsonObject;
  }>;
  pages?: Array<{
    id: string;
    label: string;
    group?: string;
    entryId?: string;
    externalAuthOrigins?: string[];
  }>;
  pipelines?: Array<{ id: string; stage: string; order: number }>;
  ui?: PluginUiContribution[];
}
export interface PluginRuntime {
  manifest: PluginManifest;
  /** Opaque refs only; roots use this list to preserve current plugin credentials during Vault sweeps. */
  secretReferences?(): string[];
  initialize?(services: PluginServices): Promise<void> | void;
  dispose?(): Promise<void> | void;
  routes?: PluginHttpRoute[];
  commands?: PluginCommand[];
  toolHandlers?: Record<
    string,
    (call: FixedToolCall, signal: AbortSignal) => Promise<ToolOutcome>
  >;
  project?(
    input: PluginProjectionInput,
  ): Promise<PluginProjectionContribution[]> | PluginProjectionContribution[];
  contributions?: PluginCatalogContribution;
}
export interface PluginToolView {
  pluginId: string;
  descriptor: ToolDescriptor;
  modelVisibleByDefault: boolean;
  handlerRef: string;
  callSetConstraints?: Array<{
    argument: string;
    values: string[];
    rule: "exclusive";
  }>;
}
export interface PluginProjectionInput {
  threadId: ThreadId;
  actor: ActorRef;
  context: import("../context/contracts.js").ContextReadView;
}
export interface PluginProjectionContribution {
  owner: string;
  placement: "before_history" | "after_history";
  text: string;
  sources: import("../contracts/common.js").SourceRef[];
  toolResultMedia?: Array<{
    invocationId: string;
    callId: string;
    media: import("../contracts/model.js").PromptImage[];
    notice?: string;
    sources?: import("../contracts/common.js").SourceRef[];
  }>;
}
export interface McpPort {
  list(): unknown[];
  connect(input: JsonObject): Promise<unknown>;
  disconnect(serverId: string): Promise<void>;
  call(
    serverId: string,
    tool: string,
    args: JsonObject,
    signal?: AbortSignal,
  ): Promise<unknown>;
}
export interface QqPort {
  configure(input: JsonObject): CommandReply<JsonObject>;
  status(): JsonObject;
  accept(event: JsonObject): Promise<CommandReply<JsonObject>>;
  send(
    route: JsonObject,
    text: string,
    operationId: string,
  ): Promise<CommandReply<JsonObject>>;
}
export interface QqManagementPort extends QqPort {
  configureWithContext?(
    ctx: CommandContext,
    input: JsonObject,
  ): CommandReply<JsonObject>;
  configuration?(): JsonObject | null;
  reconnect?(
    ctx: CommandContext,
  ): Promise<CommandReply<JsonObject>> | CommandReply<JsonObject>;
}
export interface McpAdminPort {
  list(): unknown[];
  create(ctx: CommandContext, input: JsonObject): Promise<unknown>;
  update(
    ctx: CommandContext,
    serverId: string,
    input: JsonObject,
  ): Promise<unknown>;
  remove(ctx: CommandContext, serverId: string): Promise<unknown>;
  start(
    ctx: CommandContext,
    serverId: string,
    input: JsonObject,
  ): Promise<unknown>;
  stop(ctx: CommandContext, serverId: string): Promise<unknown>;
  setVisibility(
    ctx: CommandContext,
    serverId: string,
    input: JsonObject,
  ): Promise<unknown>;
}
