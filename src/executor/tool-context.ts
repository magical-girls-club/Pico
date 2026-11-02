import type { ToolInvocationContext } from '../contracts/tools.js';

/** Executor tools know their workspace and execution, but never the Runtime Thread. */
export interface ExecutorToolContext extends ToolInvocationContext {
  workspacePath: string;
  /** Execution working directory, distinct from an optional Project workspace. */
  workingDirectory?: string;
  /** Host tools can address paths outside the Project workspace. */
  filesystemMode?: 'host' | 'scoped';
}
