import type { McpServerView } from './mcp.js';
import type { PublicSettings } from '../core/types.js';
import type { CanonicalRecord, Execution, Thread, ThreadModelSelection } from '../core/types.js';
import type { ThreadSnapshot, ThreadInitialSnapshotResponse } from './runtime.js';

type Event<T extends string, P extends object = object> = { type: T } & P;

/** Events that PicoRuntime itself may publish. Keep this union closed and discriminated. */
export type CoreRuntimeEvent =
  | Event<'record', { record: CanonicalRecord }>
  | Event<'execution.updated', { execution: Execution }>
  | Event<'thread.created' | 'thread.updated' | 'thread.hidden', { thread: Thread }>
  | Event<'thread.tools.updated', { threadId: string }>
  | Event<'thread.model-selection.updated', { threadId: string; selection: ThreadModelSelection }>
  | Event<'model.delta', { threadId: string; executionId: string; delta: string; offset: number }>
  | Event<'model.reasoning_summary.delta', { threadId: string; executionId: string; delta: string }>
  | Event<'model.tool_call.preview', { threadId: string; executionId: string; index: number; id?: string; name?: string; argumentsText: string }>
  | Event<'model.draft-ended', { threadId: string; executionId: string }>
  | Event<'model.resume.result', { threadId: string; executionId: string; requestId: string; status: 'available'; text: string; fromOffset: number; nextOffset: number; latestOffset: number }>
  | Event<'model.resume.result', { threadId: string; executionId: string; requestId: string; status: 'gap'; requestedOffset: number; availableFromOffset: number | null; availableThroughOffset: number | null }>
  | Event<'model.resume.result', { threadId: string; executionId: string; requestId: string; status: 'unavailable' }>
  | Event<'runtime.error', { threadId?: string; executionId?: string; source?: string; message: string }>
  | Event<'runtime.notice', { threadId: string; message: string }>
  | Event<'runtime.compaction', { threadId: string; status: 'started' | 'completed' | 'failed' }>
  | Event<'project.created' | 'project.updated', { project: { id: string; name: string; workspacePath: string; createdAt: string } }>
  | Event<'model-catalog.updated' | 'models.updated'>
  | Event<'settings.updated', { settings: PublicSettings }>
  | Event<'connected'>
  | Event<'plugin.updated' | 'plugin.catalog.updated', { pluginId: string }>
  | Event<'mcp.server.updated', { server: McpServerView }>
  | Event<'mcp.server.deleted', { serverId: string }>
  | Event<'mcp.tools.updated', { serverId: string; tools: Array<{ name: string; description: string }> }>;

/** Namespaced plugin events are accepted by subscribers without widening CoreRuntimeEvent. */
export type PluginRuntimeExtension = { type: `plugin.${string}`; [key: string]: unknown };
export type RuntimeEvent = CoreRuntimeEvent | PluginRuntimeExtension;

export type RuntimeEventPayload = RuntimeEvent | ThreadSnapshot | ThreadInitialSnapshotResponse;
