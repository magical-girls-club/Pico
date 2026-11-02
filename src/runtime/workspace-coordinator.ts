import { cp, lstat, mkdir, mkdtemp, readdir, realpath, rm, stat } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { ServiceError } from '../contracts/service-error.js';
import type { PicoStore } from '../core/store.js';
import type { ExecutorBinding, Project, Thread } from '../core/types.js';
import type { ContainerExecutor, WorkspaceContainerPlan } from '../executor/container-executor.js';
import { WorkspaceMutationLocks } from './workspace-mutation-locks.js';

type WorkspaceStore = Pick<PicoStore,
  'getThread' | 'listThreads' | 'getSetting' | 'setSetting' | 'getExecutorBinding' |
  'getThreadSubtree' | 'createProjectForThreadSubtree' | 'transaction' | 'listProjectThreads' |
  'getProject' | 'setProjectWorkspace' | 'createProject'>;
type WorkspaceExecutor = Pick<ContainerExecutor,
  'rollbackWorkspaceAttachment' | 'finalizeWorkspaceAttachment' | 'planWorkspaceContainer' |
  'attachWorkspace' | 'copyIndependentWorkspace' | 'setWorkspaceContainerKey'>;
type WorkspaceEvent =
  | { type: 'project.created' | 'project.updated'; project: Project }
  | { type: 'thread.updated'; thread: Thread }
  | { type: 'thread.tools.updated'; threadId: string };

interface WorkspaceLifecycle {
  assertIdle(threads: Thread[]): void;
  resume(threadId: string): void;
  publish(event: WorkspaceEvent): void;
}

/** Owns workspace exclusion, attachment/copying, rollback and publication boundaries. */
export class WorkspaceCoordinator {
  private readonly workspaceMutationLocks = new WorkspaceMutationLocks();

  constructor(
    private readonly store: WorkspaceStore,
    private readonly containerExecutor: WorkspaceExecutor,
    private readonly lifecycle: WorkspaceLifecycle,
  ) {}

  hasThread(threadId: string): boolean {
    return this.workspaceMutationLocks.hasThread(threadId);
  }

  private publish(event: WorkspaceEvent): void {
    this.lifecycle.publish(event);
  }

  assertThreadAvailableForWorkspaceMutation(threadId: string): void {
    if (this.workspaceMutationLocks.hasThread(threadId))
      throw new ServiceError(409, 'Thread workspace is being changed. Try again shortly.');
  }

  assertProjectAvailableForWorkspaceMutation(projectId: string): void {
    if (this.workspaceMutationLocks.hasProject(projectId))
      throw new ServiceError(409, 'Project workspace is being changed. Try again shortly.');
  }

  private lockWorkspaceThreads(threads: Thread[]): () => void {
    const ids = threads.map((thread) => thread.id);
    const unlock = this.workspaceMutationLocks.lockThreads(ids, () => {
      throw new ServiceError(409, 'Thread workspace is already being changed.');
    });
    return () => {
      unlock();
      for (const id of ids) {
        this.lifecycle.resume(id);
      }
    };
  }

  private async lockWorkspacePathThreads(workspacePath: string): Promise<() => void> {
    const canonicalWorkspace = await realpath(workspacePath);
    if (!this.workspaceMutationLocks.lockPath(canonicalWorkspace)) {
      throw new ServiceError(409, 'This workspace is already being changed.');
    }
    try {
      const threads: Thread[] = [];
      for (const thread of this.store.listThreads()) {
        if (!thread.projectId || !thread.workspacePath) continue;
        try {
          if ((await realpath(thread.workspacePath)) === canonicalWorkspace) threads.push(thread);
        } catch {
          // A removed workspace cannot match the validated destination path.
        }
      }
      const projectIds = [...new Set(threads.map((thread) => thread.projectId).filter((id): id is string => Boolean(id)))];
      if (projectIds.some((projectId) => this.workspaceMutationLocks.hasProject(projectId))) {
        throw new ServiceError(409, 'A Project using this workspace is already being changed.');
      }
      this.lifecycle.assertIdle(threads);
      const unlockThreads = this.lockWorkspaceThreads(threads);
      this.workspaceMutationLocks.lockProjects(projectIds);
      return () => {
        this.workspaceMutationLocks.unlockPath(canonicalWorkspace);
        this.workspaceMutationLocks.unlockProjects(projectIds);
        unlockThreads();
      };
    } catch (error) {
      this.workspaceMutationLocks.unlockPath(canonicalWorkspace);
      throw error;
    }
  }

  private async rollbackWorkspaceAttachments(
    bindings: ExecutorBinding[],
    threads: Thread[],
    cause: unknown,
  ): Promise<void> {
    const failures: Array<{ binding: ExecutorBinding; error: unknown }> = [];
    for (const binding of [...bindings].reverse()) {
      try {
        await this.containerExecutor.rollbackWorkspaceAttachment(binding);
      } catch (error) {
        failures.push({ binding, error });
      }
    }
    if (failures.length) {
      const executorIds = failures.map(({ binding }) => binding.id);
      const affectedThreadIds = threads.filter((thread) => executorIds.includes(thread.executorId)).map((thread) => thread.id);
      throw new Error(`Workspace attachment rollback failed for Executor ${executorIds.join(', ')} (Threads ${affectedThreadIds.join(', ')}); their next use requires container recovery.`, {
        cause: new AggregateError([cause, ...failures.map(({ error }) => error)], 'Workspace attachment failed and rollback was incomplete.'),
      });
    }
  }

  private async finalizeWorkspaceAttachments(bindings: ExecutorBinding[]): Promise<void> {
    const failures: Array<{ executorId: string; message: string }> = [];
    for (const binding of bindings) {
      try {
        await this.containerExecutor.finalizeWorkspaceAttachment(binding);
      } catch (error) {
        failures.push({ executorId: binding.id, message: error instanceof Error ? error.message : String(error) });
      }
    }
    if (failures.length) {
      const current = this.store.getSetting<Array<{ executorId: string; message: string; recordedAt: string }>>(
        'workspace-attachment-cleanup-failures', [],
      );
      this.store.setSetting('workspace-attachment-cleanup-failures', [
        ...current,
        ...failures.map((failure) => ({ ...failure, recordedAt: new Date().toISOString() })),
      ].slice(-100));
    }
  }

  private independentContainerBindings(threads: Thread[]): ExecutorBinding[] {
    const bindings: ExecutorBinding[] = [];
    const seen = new Set<string>();
    for (const thread of [...threads].sort((left, right) => left.createdAt.localeCompare(right.createdAt))) {
      if (thread.executorKind !== 'container' || thread.executorRemote || thread.workspacePath || seen.has(thread.executorId))
        continue;
      const binding = this.store.getExecutorBinding(thread.executorId);
      if (!binding || binding.kind !== 'container' || binding.remoteConnectionId || binding.workspacePath.trim()) continue;
      seen.add(binding.id);
      bindings.push(binding);
    }
    return bindings;
  }

  createProject(name: string | undefined, workspacePath?: string): Promise<Project> {
    return this.createProjectChecked(name, workspacePath);
  }

  async createProjectFromThread(threadId: string, name?: string, workspacePath?: string): Promise<{ project: Project; threads: Thread[] }> {
    const root = this.store.getThread(threadId);
    if (!root) throw new ServiceError(404, 'Thread not found');
    if (root.projectId !== null) throw new ServiceError(409, 'Thread already belongs to a Project');
    if (root.parentThreadId !== null) throw new ServiceError(409, 'Only an independent Thread root can become a Project.');
    if (root.archivedAt || root.deletedAt) throw new ServiceError(409, 'Only an active Thread root can become a Project.');
    const members = this.store.getThreadSubtree(threadId);
    this.lifecycle.assertIdle(members);
    const unlock = this.lockWorkspaceThreads(members);
    const attached: ExecutorBinding[] = [];
    const independentBindings = this.independentContainerBindings(members);
    let workspaceContainerPlan: WorkspaceContainerPlan | null = null;
    let unlockWorkspacePathThreads = (): void => undefined;
    let committed = false;
    try {
      const validatedPath = workspacePath?.trim() ? await this.validateWorkspaceDirectory(workspacePath) : '';
      const cleanedName = name?.trim() || (validatedPath ? basename(validatedPath) : 'Project');
      if (validatedPath) {
        unlockWorkspacePathThreads = await this.lockWorkspacePathThreads(validatedPath);
        await this.assertEmptyWorkspaceDirectory(validatedPath);
        workspaceContainerPlan = await this.containerExecutor.planWorkspaceContainer(
          validatedPath,
          independentBindings,
        );
        if (workspaceContainerPlan.attachExecutorId) {
          const binding = independentBindings.find((item) => item.id === workspaceContainerPlan!.attachExecutorId);
          if (!binding) throw new Error('Workspace Container seed Executor was not found.');
          await this.containerExecutor.attachWorkspace(binding, validatedPath);
          attached.push(binding);
        }
        await this.copyIndependentWorkspaces(independentBindings, validatedPath);
      }
      const result = this.store.transaction(() => {
        const created = this.store.createProjectForThreadSubtree(threadId, cleanedName, validatedPath);
        if (!validatedPath) this.store.setSetting(`project-requires-empty-workspace:${created.project.id}`, true);
        if (workspaceContainerPlan) {
          this.containerExecutor.setWorkspaceContainerKey(validatedPath, workspaceContainerPlan.workspaceKey);
        }
        return created;
      });
      committed = true;
      await this.finalizeWorkspaceAttachments(attached);
      const activityById = new Map(this.store.listProjectThreads(result.project.id).map((thread) => [thread.id, thread.lastUserMessageAt]));
      result.threads = result.threads.map((thread) => ({ ...thread, lastUserMessageAt: activityById.get(thread.id) ?? null }));
      this.publish({ type: 'project.created', project: result.project });
      for (const thread of result.threads) {
        this.publish({ type: 'thread.updated', thread });
        this.publish({ type: 'thread.tools.updated', threadId: thread.id });
      }
      return result;
    } catch (error) {
      if (!committed) await this.rollbackWorkspaceAttachments(attached, members, error);
      throw error;
    } finally {
      unlockWorkspacePathThreads();
      unlock();
    }
  }

  async setProjectWorkspace(projectId: string, requestedPath: string): Promise<Project> {
    const project = this.store.getProject(projectId);
    if (!project) throw new ServiceError(404, 'Project not found');
    if (project.workspacePath !== '') throw new ServiceError(409, 'Project workspace has already been set.');
    this.assertProjectAvailableForWorkspaceMutation(projectId);
    const threads = this.store.listProjectThreads(projectId);
    this.lifecycle.assertIdle(threads);
    const unlock = this.lockWorkspaceThreads(threads);
    this.workspaceMutationLocks.lockProjects([projectId]);
    const attached: ExecutorBinding[] = [];
    let workspaceContainerPlan: WorkspaceContainerPlan | null = null;
    let unlockWorkspacePathThreads = (): void => undefined;
    let committed = false;
    try {
      const workspacePath = await this.validateWorkspaceDirectory(requestedPath);
      unlockWorkspacePathThreads = await this.lockWorkspacePathThreads(workspacePath);
      const requiresEmptyWorkspace = this.store.getSetting(`project-requires-empty-workspace:${projectId}`, false);
      if (requiresEmptyWorkspace) {
        await this.assertEmptyWorkspaceDirectory(workspacePath);
      }
      const independentBindings = this.independentContainerBindings(threads);
      const executorIds: string[] = [];
      const seenExecutors = new Set<string>();
      for (const thread of threads) {
        if (thread.executorKind === 'runtime' || thread.executorRemote || thread.workspacePath || seenExecutors.has(thread.executorId)) continue;
        seenExecutors.add(thread.executorId);
        executorIds.push(thread.executorId);
      }
      if (requiresEmptyWorkspace) {
        workspaceContainerPlan = await this.containerExecutor.planWorkspaceContainer(
          workspacePath,
          independentBindings,
        );
        if (workspaceContainerPlan.attachExecutorId) {
          const binding = independentBindings.find((item) => item.id === workspaceContainerPlan!.attachExecutorId);
          if (!binding) throw new Error('Workspace Container seed Executor was not found.');
          await this.containerExecutor.attachWorkspace(binding, workspacePath);
          attached.push(binding);
        }
        await this.copyIndependentWorkspaces(independentBindings, workspacePath);
      } else {
        for (const thread of threads) {
          if (thread.executorKind !== 'container' || thread.executorRemote || thread.workspacePath) continue;
          if (attached.some((binding) => binding.id === thread.executorId)) continue;
          const binding = this.store.getExecutorBinding(thread.executorId);
          if (!binding) throw new Error('Executor binding not found');
          await this.containerExecutor.attachWorkspace(binding, workspacePath);
          attached.push(binding);
        }
      }
      const updated = this.store.transaction(() => {
        const project = this.store.setProjectWorkspace(projectId, workspacePath, executorIds);
        if (project && workspaceContainerPlan) {
          this.containerExecutor.setWorkspaceContainerKey(workspacePath, workspaceContainerPlan.workspaceKey);
        }
        return project;
      });
      if (!updated) throw new ServiceError(404, 'Project not found');
      committed = true;
      await this.finalizeWorkspaceAttachments(attached);
      this.publish({ type: 'project.updated', project: updated });
      for (const thread of threads) {
        const refreshed = this.store.getThread(thread.id);
        if (refreshed) this.publish({ type: 'thread.updated', thread: refreshed });
      }
      return updated;
    } catch (error) {
      if (!committed) await this.rollbackWorkspaceAttachments(attached, threads, error);
      throw error;
    } finally {
      unlockWorkspacePathThreads();
      unlock();
      this.workspaceMutationLocks.unlockProjects([projectId]);
    }
  }

  private async validateWorkspaceDirectory(requestedPath: string): Promise<string> {
    const path = await realpath(resolve(requestedPath.trim()));
    const info = await stat(path);
    if (!info.isDirectory()) throw new ServiceError(400, 'Workspace path must be a directory');
    return path;
  }

  private async mergeWorkspaceFiles(source: string, target: string): Promise<void> {
    for (const entry of await readdir(source, { withFileTypes: true })) {
      const from = join(source, entry.name);
      const to = join(target, entry.name);
      let existing;
      try {
        existing = await lstat(to);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (existing) {
        if (!entry.isDirectory() || !existing.isDirectory()) {
          throw new ServiceError(409, `Independent Container workspaces contain conflicting paths: ${entry.name}`);
        }
        await this.mergeWorkspaceFiles(from, to);
      } else {
        await cp(from, to, { recursive: true, force: false, errorOnExist: true, preserveTimestamps: true, verbatimSymlinks: true });
      }
    }
  }

  private async copyIndependentWorkspaces(bindings: ExecutorBinding[], workspace: string): Promise<void> {
    if (!bindings.length) return;
    const staging = await mkdtemp(join(workspace, '.pico-workspace-migration-'));
    let publishing = false;
    try {
      const merged = join(staging, 'merged');
      await mkdir(merged);
      for (const [index, binding] of bindings.entries()) {
        const source = join(staging, `source-${index}`);
        await mkdir(source);
        await this.containerExecutor.copyIndependentWorkspace(binding, source);
        await this.mergeWorkspaceFiles(source, merged);
      }
      // Detect outside writes before publishing; the private staging directory is expected.
      const remaining = (await readdir(workspace)).filter((entry) => entry !== basename(staging));
      if (remaining.length) throw new ServiceError(409, 'The workspace folder changed during migration and is no longer empty.');
      publishing = true;
      for (const entry of await readdir(merged)) {
        await cp(join(merged, entry), join(workspace, entry), {
          recursive: true, force: false, errorOnExist: true, preserveTimestamps: true, verbatimSymlinks: true,
        });
      }
    } catch (error) {
      if (publishing) {
        throw new Error('Workspace copying failed. Some copied files may remain in the destination; original Container files are preserved.', { cause: error });
      }
      throw error;
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  private async assertEmptyWorkspaceDirectory(path: string): Promise<void> {
    if ((await readdir(path)).length > 0) {
      throw new ServiceError(409, 'The workspace folder must be empty when creating a Project from an independent Thread.');
    }
  }

  private async createProjectChecked(name: string | undefined, workspacePath?: string): Promise<Project> {
    const requestedPath = workspacePath?.trim();
    if (!requestedPath && !name?.trim())
      throw new ServiceError(400, 'name is required when a workspace is not set.');
    const path = requestedPath ? await this.validateWorkspaceDirectory(requestedPath) : '';
    if (path && this.workspaceMutationLocks.hasPath(path)) {
      throw new ServiceError(409, 'This workspace is being changed. Try again shortly.');
    }
    const cleanedName = name?.trim() || basename(path) || 'Project';
    const project = this.store.createProject(cleanedName, path);
    this.publish({ type: 'project.created', project });
    return project;
  }

}
