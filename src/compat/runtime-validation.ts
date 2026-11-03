import type {
  ThreadInitialSnapshotResponse,
  ThreadSnapshot,
  RuntimeEvent,
} from "./runtime-dto.js";
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
export function decodeThreadSnapshot(value: unknown): ThreadSnapshot | null {
  if (
    !object(value) ||
    !object(value.thread) ||
    typeof value.thread.id !== "string" ||
    !object(value.eventCursor) ||
    typeof value.eventCursor.journalId !== "string" ||
    typeof value.eventCursor.sequence !== "string" ||
    !/^(0|[1-9][0-9]*)$/.test(value.eventCursor.sequence) ||
    !Array.isArray(value.records) ||
    !Array.isArray(value.executions) ||
    !Array.isArray(value.children) ||
    !object(value.modelSelection)
  )
    return null;
  if (
    typeof value.hasEarlierRecords !== "boolean" ||
    typeof value.historyPageSize !== "number"
  )
    return null;
  return value as unknown as ThreadSnapshot;
}
export function decodeThreadInitialSnapshotResponse(
  value: unknown,
): ThreadInitialSnapshotResponse | null {
  if (
    !object(value) ||
    !(value.mode === "initial" || value.mode === "complete")
  )
    return null;
  const snapshot = decodeThreadSnapshot(value.snapshot);
  return snapshot
    ? ({ mode: value.mode, snapshot } as ThreadInitialSnapshotResponse)
    : null;
}
export function decodeRuntimeEvent(value: unknown): RuntimeEvent | null {
  if (!object(value) || typeof value.type !== "string") return null;
  return value as RuntimeEvent;
}
