import type { DatabaseSync } from 'node:sqlite';
import type { McpToolTarget } from '../../contracts/tools.js';

type SqlRow = Record<string, unknown>;
const json = <T>(value: unknown, fallback: T): T => {
  if (typeof value !== 'string') return fallback;
  try { return JSON.parse(value) as T; } catch { return fallback; }
};

/** Backfill routing facts using the Store's existing transaction and writer. */
export function migrateToolExecutionRoutes(
  db: DatabaseSync,
  transaction: (work: () => void) => void,
  saveRouting: (executionId: string, threadId: string, source: 'runtime' | 'executor' | 'mcp', target: McpToolTarget | undefined, createdAt: string) => void,
): void {
  transaction(() => {
    if (db.prepare("SELECT 1 FROM store_migrations WHERE name = 'tool-execution-routes-v1'").get()) return;
    const rows = db.prepare(`SELECT x.id, x.thread_id, l.detail_json, l.created_at
      FROM executions x JOIN execution_log l ON l.execution_id = x.id AND l.kind = 'tool-source'
      WHERE x.kind = 'tool' ORDER BY l.created_at DESC, l.id DESC`).all() as SqlRow[];
    const seen = new Set<string>();
    for (const row of rows) {
      const id = String(row.id);
      if (seen.has(id)) continue;
      seen.add(id);
      const detail = json<Record<string, unknown>>(row.detail_json, {});
      if (detail.source !== 'runtime' && detail.source !== 'executor' && detail.source !== 'mcp') continue;
      const target = detail.mcpTarget as McpToolTarget | undefined;
      if (detail.source === 'mcp' && (!target || typeof target.serverId !== 'string' || !target.serverId.trim() || typeof target.toolKey !== 'string' || !target.toolKey.trim())) continue;
      if (detail.source !== 'mcp' && target) continue;
      saveRouting(id, String(row.thread_id), detail.source, target ? { serverId: target.serverId, toolKey: target.toolKey } : undefined, String(row.created_at));
    }
    db.prepare("INSERT INTO store_migrations (name) VALUES ('tool-execution-routes-v1')").run();
  });
}
