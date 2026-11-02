import type { Thread } from '../core/types.js';

export type ToolSource = 'executor' | 'runtime' | 'mcp';

export interface McpToolTarget {
  serverId: string;
  toolKey: string;
}

export interface ToolInvocationContext {
  executionId: string;
  signal: AbortSignal;
}

/** Context supplied to Runtime-owned tool callbacks. */
export interface RuntimeToolContext extends ToolInvocationContext {
  thread: Thread;
  workspacePath: string;
}
