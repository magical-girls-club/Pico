import type { Request } from "express";
import type {
  CommandContext,
  CommandReply,
  JsonObject,
  Revision,
} from "../contracts/common.js";
import type { ModelSelection } from "../contracts/model.js";
import type { WorkspaceTargetRef } from "../executor/contracts.js";
import type { ContextServicePort } from "../context/contracts.js";
import type {
  EnvironmentLifecycle,
  EnvironmentRef,
  EnvironmentObservation,
} from "../environment/contracts.js";
import type { Persistence } from "../contracts/persistence.js";
import type { ModelService } from "../model/service.js";
import type { PluginHost, PluginView } from "../plugins/host.js";
import type { PluginHttpRequest } from "../plugins/contracts.js";
import type {
  ThreadCoordinatorPort,
  ThreadView,
  ExecutionView,
  HistoryItemView,
} from "../runtime/contracts.js";

export interface ProjectRecord {
  id: string;
  name: string;
  workspacePath?: string;
  createdAt: string;
  revision: Revision;
}
/** Application-owned associations only. Runtime owns title, archive, branch and execution state. */
export interface ThreadMetadata {
  threadId: string;
  projectId: string | null;
  workspacePath: string;
  validatedWorkspace?: WorkspaceTargetRef;
  bindingRef: string;
  parentThreadId?: string | null;
  createdByAgent?: boolean;
  ownerPrincipalId?: string;
  hiddenAt?: string | null;
  lastUserMessageAt?: string | null;
  revision: Revision;
}
export interface ExecutorConnectionRecord {
  id: string;
  name: string;
  endpointUrl: string;
  workspaceRoot: string;
  createdAt: string;
  credentialConfigured: boolean;
  secretRef?: string;
  credentialRevision?: Revision;
  revision: Revision;
}
export type ExecutorConnectionView = Omit<
  ExecutorConnectionRecord,
  "secretRef"
>;
export interface ExecutorBindingRecord {
  id: string;
  environmentId?: string;
  kind: "runtime" | "host" | "container" | "remote-host";
  label: string;
  workspacePath: string;
  connectionId?: string;
  revision: Revision;
}
export interface ApplicationSettings {
  get<T = unknown>(key: string): T | undefined;
  set<T>(
    context: CommandContext,
    key: string,
    value: T,
    expectedRevision?: Revision,
  ): CommandReply<{ revision: Revision }>;
}
/** Public application metadata owners only; no SQLite rows or repository handles cross this boundary. */
export interface ApplicationState extends ApplicationSettings {
  projects: {
    list(): ProjectRecord[];
    get(id: string): ProjectRecord | undefined;
    create(
      context: CommandContext,
      input: { id: string; name: string; workspacePath?: string },
    ): CommandReply<ProjectRecord>;
    setWorkspace(
      context: CommandContext,
      input: {
        projectId: string;
        workspacePath: string;
        expectedRevision?: Revision;
      },
    ): CommandReply<ProjectRecord>;
  };
  threadMetadata: {
    get(threadId: string): ThreadMetadata | undefined;
    list(): ThreadMetadata[];
    put(
      context: CommandContext,
      value: ThreadMetadata,
      expectedRevision?: Revision,
    ): CommandReply<ThreadMetadata>;
    hide(
      context: CommandContext,
      threadId: string,
      expectedRevision?: Revision,
    ): CommandReply<ThreadMetadata>;
  };
  bindings: {
    list(): ExecutorBindingRecord[];
    get(id: string): ExecutorBindingRecord | undefined;
    put(
      context: CommandContext,
      value: ExecutorBindingRecord,
      expectedRevision?: Revision,
    ): CommandReply<ExecutorBindingRecord>;
    remove(
      context: CommandContext,
      id: string,
      expectedRevision?: Revision,
    ): CommandReply<{ removed: boolean }>;
  };
  executorConnections: {
    list(): ExecutorConnectionRecord[];
    get(id: string): ExecutorConnectionRecord | undefined;
    put(
      context: CommandContext,
      value: ExecutorConnectionRecord,
      expectedRevision?: Revision,
    ): CommandReply<ExecutorConnectionRecord>;
    remove(
      context: CommandContext,
      id: string,
      expectedRevision?: Revision,
    ): CommandReply<{ removed: boolean }>;
  };
}
export interface ThreadLifecyclePort {
  create(
    context: CommandContext,
    input: {
      threadId: string;
      projectId?: string;
      title: string;
      executorKind: "runtime" | "host" | "container" | "remote";
      remoteConnectionId?: string;
      remoteWorkspacePath?: string;
    },
  ): Promise<CommandReply<ThreadView>>;
  assignProject(
    context: CommandContext,
    input: { threadId: string; name: string; workspacePath?: string },
  ): Promise<CommandReply<{ project: ProjectRecord; threads: ThreadView[] }>>;
  delete(
    context: CommandContext,
    input: { threadId: string; expectedRevision?: Revision },
  ): Promise<CommandReply<{ deleted: true }>>;
}
export interface ConnectionsPort {
  list(): ExecutorConnectionView[];
  get(id: string): ExecutorConnectionView | undefined;
  upsert(
    context: CommandContext,
    id: string | undefined,
    input: {
      name?: string;
      endpointUrl?: string;
      workspaceRoot?: string;
      accessToken?: string;
      expectedRevision?: Revision;
    },
  ): CommandReply<ExecutorConnectionView>;
}
export interface DraftBufferPort {
  read(
    threadId: string,
    executionId: string,
    input: {
      invocationId?: string;
      attemptId?: string;
      streamId?: string;
      from: string;
      maxUnits: number;
    },
  ): unknown;
  handoffState(
    threadId: string,
    executionIds: string[],
  ): Array<{
    executionId: string;
    status: string | null;
    assistantSeq: number | null;
  }>;
}
export interface WorkspaceReaderPort {
  readThreadFile(
    threadId: string,
    input: { path: string; signal?: AbortSignal },
  ): Promise<{ bytes: Uint8Array; mediaType: string; fileName: string }>;
}
export interface ModelCatalogPort {
  view(): unknown;
  providerTypes(): unknown[];
  listAdapters(modelId: string): unknown[];
  viewSelection(selection: ModelSelection): unknown;
  fromViewSelection(value: unknown): ModelSelection;
  addProvider(
    context: CommandContext,
    input: {
      typeId: string;
      label?: string;
      config?: Record<string, unknown>;
      credential?: string;
    },
  ): Promise<unknown> | unknown;
  updateProvider(
    context: CommandContext,
    id: string,
    input: Record<string, unknown>,
  ): Promise<unknown> | unknown;
  removeProvider(
    context: CommandContext,
    id: string,
  ): Promise<unknown> | unknown;
  refreshProvider(
    context: CommandContext,
    id: string,
  ): Promise<unknown> | unknown;
  getThreadSelection(threadId: string): ModelSelection;
  setThreadSelection(
    context: CommandContext,
    input: {
      threadId: string;
      selection: ModelSelection;
      expectedRevision?: Revision;
    },
  ): CommandReply<{ selection: ModelSelection; revision: Revision }>;
  pluginSelections(): Record<
    string,
    {
      mode: "thread" | "fixed";
      selection?: import("../compat/model-catalog.js").CatalogSelection;
    }
  >;
  setPluginSelection(
    context: CommandContext,
    pluginId: string,
    selection: ModelSelection | null,
  ): CommandReply<{ revision: Revision }>;
}
export interface PluginQueryPort {
  view(): {
    catalog: PluginView[];
    themes: unknown[];
    uiEntries: Array<{ pluginId: string; entrypoint: string }>;
    contributions: unknown[];
    pages: unknown[];
    providers: unknown[];
    pipelines: unknown[];
    errors: string[];
  };
  setEnabled(
    context: CommandContext,
    pluginId: string,
    enabled: boolean,
  ): CommandReply<PluginView>;
  route(pluginId: string, request: PluginHttpRequest): Promise<unknown>;
  execute(input: {
    context: CommandContext;
    pluginId: string;
    threadId: string | null;
    command: string;
    arguments: string;
  }): Promise<unknown>;
}
export interface McpServicePort {
  list(): unknown[];
  create(context: CommandContext, input: JsonObject): Promise<unknown>;
  update(
    context: CommandContext,
    serverId: string,
    input: JsonObject,
  ): Promise<unknown>;
  remove(context: CommandContext, serverId: string): Promise<unknown>;
  start(
    context: CommandContext,
    serverId: string,
    input: JsonObject,
  ): Promise<unknown>;
  stop(context: CommandContext, serverId: string): Promise<unknown>;
  setVisibility(
    context: CommandContext,
    serverId: string,
    input: JsonObject,
  ): Promise<unknown>;
}
export interface ThreadSnapshotRead {
  thread: ThreadView;
  metadata: ThreadMetadata;
  binding: ExecutorBindingRecord;
  connection?: ExecutorConnectionRecord;
  branch: { branchId: string };
  records: HistoryItemView[];
  executions: Array<ExecutionView & Record<string, unknown>>;
  children: ThreadView[];
  modelSelection: ModelSelection;
  contextUsage: {
    inputTokens: number;
    source: "provider" | "provider+estimate" | "estimate";
  } | null;
  activePathRecordIds?: string[];
  activePathExecutionIds?: string[];
  hasInactiveHistory?: boolean;
  historyBranches?: unknown[];
  eventCursor: { journalId: string; sequence: string };
  domainRevisions: Record<string, string>;
  hasEarlierRecords: boolean;
  historyPageSize: number;
}
export interface ThreadSnapshotQueryPort {
  snapshot(
    threadId: string,
    input: { limit: number; beforeSeq?: string; initial?: boolean },
  ): ThreadSnapshotRead;
  recordUnitId(threadId: string, recordId: string): string | undefined;
  modelInputs(threadId: string, executionId: string): unknown;
}
export interface ThreadToolsPort {
  list(threadId: string): unknown[];
  setEnabled(
    context: CommandContext,
    threadId: string,
    input: { name: string; enabled: boolean },
  ): unknown[];
}
export interface ApplicationCommandsPort {
  list(): Array<{ name: string; description: string; pluginId: string }>;
  execute(input: {
    context: CommandContext;
    pluginId: string;
    threadId: string | null;
    id: string;
    name: string;
    arguments: string;
  }): Promise<unknown>;
}
export interface ApplicationApi {
  persistence: Persistence;
  runtime: ThreadCoordinatorPort;
  context: ContextServicePort;
  models: ModelService;
  plugins: PluginHost;
  secrets: {
    put(
      context: CommandContext,
      key: string,
      value: string,
    ): { ref: string; revision: string };
    resolve(
      ref: string,
      revision?: string,
    ): Promise<{ value: string; revision: string } | undefined>;
    remove(context: CommandContext, ref: string): void;
  };
  state: ApplicationState;
  connections: ConnectionsPort;
  threadLifecycle: ThreadLifecyclePort;
  modelCatalog: ModelCatalogPort;
  pluginQueries: PluginQueryPort;
  drafts: DraftBufferPort;
  environments: {
    lifecycle: EnvironmentLifecycle;
    resolve(threadId: string): EnvironmentRef | undefined;
    probe(threadId: string): Promise<EnvironmentObservation>;
    update(threadId: string, context: CommandContext): Promise<unknown>;
    restart(threadId: string, context: CommandContext): Promise<unknown>;
  };
  mcp: McpServicePort;
  workspaces: WorkspaceReaderPort;
  threadQueries: ThreadSnapshotQueryPort;
  threadTools: ThreadToolsPort;
  commands: ApplicationCommandsPort;
  commandContext(request: Request, operationId?: string): CommandContext;
}
export type PublicRuntimeRows = {
  threads: ThreadView[];
  executions: ExecutionView[];
  history: HistoryItemView[];
};
