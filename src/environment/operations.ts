import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { digestJson } from "../codec/digest.js";
import type {
  EnvironmentOperation,
  EnvironmentRef,
  EnvironmentOperationPhase,
} from "./contracts.js";

const terminal = new Set<EnvironmentOperationPhase>([
  "succeeded",
  "rolled_back",
  "recovery_required",
  "failed",
]);
export class EnvironmentOperationJournal {
  readonly db: DatabaseSync;
  constructor(path: string) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(
      "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS environment_operations(operationId TEXT PRIMARY KEY,intentDigest TEXT NOT NULL,record TEXT NOT NULL);",
    );
  }
  accept(input: {
    operationId: string;
    environment: EnvironmentRef;
    kind: "update" | "restart" | "stop";
    targetVersion?: string;
    previousVersion?: string;
  }): EnvironmentOperation {
    this.prune();
    if (!input.operationId)
      throw new Error("environment.operation_id_required");
    const digest = digestJson({
        operationId: input.operationId,
        environment: input.environment,
        kind: input.kind,
        ...(input.targetVersion ? { targetVersion: input.targetVersion } : {}),
      }),
      existing = this.db
        .prepare(
          "SELECT intentDigest,record FROM environment_operations WHERE operationId=?",
        )
        .get(input.operationId) as any;
    if (existing) {
      if (existing.intentDigest !== digest.value)
        throw new Error("environment.operation_conflict");
      return JSON.parse(existing.record);
    }
    const now = new Date().toISOString(),
      record: EnvironmentOperation = {
        operationId: input.operationId,
        environment: input.environment,
        kind: input.kind,
        phase: "accepted",
        startedAt: now,
        updatedAt: now,
        ...(input.targetVersion ? { targetVersion: input.targetVersion } : {}),
        ...(input.previousVersion
          ? { previousVersion: input.previousVersion }
          : {}),
      };
    this.db
      .prepare("INSERT INTO environment_operations VALUES(?,?,?)")
      .run(input.operationId, digest.value, JSON.stringify(record));
    return record;
  }
  get(operationId: string): EnvironmentOperation | undefined {
    const row = this.db
      .prepare("SELECT record FROM environment_operations WHERE operationId=?")
      .get(operationId) as any;
    return row ? JSON.parse(row.record) : undefined;
  }
  setPreviousVersion(
    operationId: string,
    previousVersion: string,
  ): EnvironmentOperation {
    const current = this.get(operationId);
    if (!current) throw new Error("environment.operation_not_found");
    if (current.previousVersion && current.previousVersion !== previousVersion)
      throw new Error("environment.operation_conflict");
    const next = {
      ...current,
      previousVersion,
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare("UPDATE environment_operations SET record=? WHERE operationId=?")
      .run(JSON.stringify(next), operationId);
    return next;
  }
  listOpen(environmentId?: string): EnvironmentOperation[] {
    const rows = this.db
      .prepare("SELECT record FROM environment_operations")
      .all() as any[];
    return rows
      .map((row) => JSON.parse(row.record) as EnvironmentOperation)
      .filter(
        (row) =>
          !terminal.has(row.phase) &&
          (!environmentId || row.environment.environmentId === environmentId),
      );
  }
  advance(
    operationId: string,
    phase: EnvironmentOperationPhase,
    safeError?: { code: string; message: string },
  ): EnvironmentOperation {
    const current = this.get(operationId);
    if (!current) throw new Error("environment.operation_not_found");
    if (terminal.has(current.phase) && current.phase !== phase)
      throw new Error("environment.operation_terminal");
    const allowed: Record<
      EnvironmentOperationPhase,
      EnvironmentOperationPhase[]
    > = {
      accepted: ["draining", "failed"],
      draining: ["applying", "succeeded", "failed", "recovery_required"],
      applying: ["restarting", "rolling_back", "failed", "recovery_required"],
      restarting: ["verifying", "rolling_back", "recovery_required"],
      verifying: ["succeeded", "rolling_back", "recovery_required"],
      rolling_back: ["restarting", "rolled_back", "recovery_required"],
      succeeded: [],
      rolled_back: [],
      recovery_required: [
        "draining",
        "applying",
        "rolling_back",
        "succeeded",
        "rolled_back",
      ],
      failed: [],
    };
    if (current.phase !== phase && !allowed[current.phase].includes(phase))
      throw new Error("environment.operation_transition_invalid");
    const next: EnvironmentOperation = {
      ...current,
      phase,
      updatedAt: new Date().toISOString(),
      ...(safeError ? { safeError } : {}),
    };
    this.db
      .prepare("UPDATE environment_operations SET record=? WHERE operationId=?")
      .run(JSON.stringify(next), operationId);
    return next;
  }
  close() {
    this.db.close();
  }
  prune() {
    const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
    this.db
      .prepare(
        "DELETE FROM environment_operations WHERE json_extract(record,'$.phase') IN ('succeeded','rolled_back','failed') AND json_extract(record,'$.updatedAt')<?",
      )
      .run(new Date(cutoff).toISOString());
    this.db
      .prepare(
        "DELETE FROM environment_operations WHERE operationId IN (SELECT operationId FROM environment_operations WHERE json_extract(record,'$.phase') IN ('succeeded','rolled_back','failed') ORDER BY json_extract(record,'$.updatedAt') DESC LIMIT -1 OFFSET 10000)",
      )
      .run();
  }
}
