/** Single owner for the exclusion sets used by workspace changes. */
export class WorkspaceMutationLocks {
  private readonly threads = new Set<string>();
  private readonly projects = new Set<string>();
  private readonly paths = new Set<string>();
  hasThread(id: string): boolean { return this.threads.has(id); }
  hasProject(id: string): boolean { return this.projects.has(id); }
  hasPath(path: string): boolean { return this.paths.has(path); }
  lockThreads(ids: readonly string[], conflict: () => never): () => void {
    if (ids.some((id) => this.threads.has(id))) conflict();
    ids.forEach((id) => this.threads.add(id));
    return () => ids.forEach((id) => this.threads.delete(id));
  }
  lockProjects(ids: readonly string[]): void { ids.forEach((id) => this.projects.add(id)); }
  unlockProjects(ids: readonly string[]): void { ids.forEach((id) => this.projects.delete(id)); }
  lockPath(path: string): boolean { if (this.paths.has(path)) return false; this.paths.add(path); return true; }
  unlockPath(path: string): void { this.paths.delete(path); }
}
