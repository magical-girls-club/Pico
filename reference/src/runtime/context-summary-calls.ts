import type { CanonicalRecord } from '../core/types.js';
import type { ProjectionProvenance } from '../contracts/runtime.js';
import type { PluginModelCallRecord } from '../contracts/store.js';

/** Current and persisted request provenance select their own summary providers. */
export function projectionSummaryCalls(
  records: readonly CanonicalRecord[],
  provenance: readonly ProjectionProvenance[],
  calls: readonly PluginModelCallRecord[],
): PluginModelCallRecord[] {
  const owners = new Set<string>();
  const add = (items: readonly unknown[]): void => {
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const source = item as Record<string, unknown>;
      if (source.disposition === 'summary' && typeof source.sourcePluginId === 'string') owners.add(source.sourcePluginId);
    }
  };
  add(provenance);
  for (const record of records) {
    const payload = record.payload;
    if (record.kind === 'plugin' && payload.pluginId === 'pico.runtime' && payload.action === 'model-input-recorded' && Array.isArray(payload.projectionProvenance)) {
      add(payload.projectionProvenance);
    }
  }
  return calls.filter((call) => owners.has(call.pluginId));
}
