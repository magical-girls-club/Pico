import type { CanonicalRecord } from '../compat/web-dto.js';
export function isHistoryBranchChange(record:CanonicalRecord):boolean {
 const payload=record.payload as Record<string,unknown>;
 return record.kind==='plugin'&&payload.pluginId==='pico.runtime'&&(payload.action==='context-rewound'||payload.action==='context-restored');
}
