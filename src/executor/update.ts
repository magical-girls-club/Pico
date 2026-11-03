import type { DatabaseSync } from "node:sqlite";
import { digestJson } from "../codec/digest.js";
import type { ProcessRunner } from "../environment/lifecycle.js";

export type AgentUpdatePhase =
  | "accepted"
  | "draining"
  | "applying"
  | "restarting"
  | "verifying"
  | "rolling_back"
  | "succeeded"
  | "rolled_back"
  | "recovery_required"
  | "failed";
export interface AgentUpdateOperation {
  operationId: string;
  targetVersion: string;
  previousVersion?: string;
  phase: AgentUpdatePhase;
  startedAt: string;
  updatedAt: string;
  errorCode?: string;
}
export interface AgentUpdateAdapter {
  currentVersion(): Promise<string>;
  apply(operationId: string, targetVersion: string): Promise<void>;
  rollback(operationId: string, previousVersion: string): Promise<void>;
  restart(): Promise<void>;
  observedVersion(): Promise<string>;
}

/** Durable Agent-side update contract. A failed verification executes rollback and verifies the old version. */
export class AgentUpdateCoordinator {
  constructor(
    private readonly db: DatabaseSync,
    private readonly adapter: AgentUpdateAdapter,
    private readonly fence: {
      acquire(operationId: string): unknown;
      release(operationId: string): unknown;
    },
  ) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS agent_updates(operationId TEXT PRIMARY KEY,intentDigest TEXT NOT NULL,record TEXT NOT NULL);",
    );
  }
  get(operationId: string): AgentUpdateOperation | undefined {
    const row = this.db
      .prepare("SELECT record FROM agent_updates WHERE operationId=?")
      .get(operationId) as any;
    return row ? JSON.parse(row.record) : undefined;
  }
  list(): AgentUpdateOperation[] {
    return (
      this.db
        .prepare("SELECT record FROM agent_updates ORDER BY rowid")
        .all() as any[]
    ).map((row) => JSON.parse(row.record));
  }
  async execute(
    operationId: string,
    targetVersion: string,
    expectedRevision: string,
  ): Promise<AgentUpdateOperation> {
    if (!operationId || !targetVersion || !expectedRevision)
      throw new Error("executor.update_intent_required");
    this.prune();
    const intentDigest = digestJson({
      operationId,
      targetVersion,
      expectedRevision,
    }).value;
    let row = this.db
      .prepare(
        "SELECT intentDigest,record FROM agent_updates WHERE operationId=?",
      )
      .get(operationId) as any;
    if (row && row.intentDigest !== intentDigest)
      throw new Error("executor.update_conflict");
    if (!row) {
      const now = new Date().toISOString(),
        record: AgentUpdateOperation = {
          operationId,
          targetVersion,
          phase: "accepted",
          startedAt: now,
          updatedAt: now,
        };
      this.db
        .prepare("INSERT INTO agent_updates VALUES(?,?,?)")
        .run(operationId, intentDigest, JSON.stringify(record));
      row = { intentDigest, record: JSON.stringify(record) };
    }
    let operation = JSON.parse(row.record) as AgentUpdateOperation;
    if (
      ["succeeded", "rolled_back", "recovery_required", "failed"].includes(
        operation.phase,
      )
    )
      return operation;
    let fenced = false;
    try {
      this.fence.acquire(operationId);
      fenced = true;
      if (operation.phase === "accepted") {
        const previousVersion = await this.adapter.currentVersion();
        operation = this.save({
          ...operation,
          previousVersion,
          phase: "draining",
        });
      }
      if (operation.phase === "draining")
        operation = this.save({ ...operation, phase: "applying" });
      if (operation.phase === "applying") {
        await this.adapter.apply(operationId, targetVersion);
        operation = this.save({ ...operation, phase: "restarting" });
      }
      if (operation.phase === "restarting") {
        await this.adapter.restart();
        operation = this.save({ ...operation, phase: "verifying" });
      }
      if (operation.phase === "verifying") {
        const observed = await this.adapter.observedVersion();
        if (observed !== targetVersion)
          throw new Error("executor.update_version_unverified");
        operation = this.save({ ...operation, phase: "succeeded" });
        this.fence.release(operationId);
        fenced = false;
        return operation;
      }
      if (operation.phase === "rolling_back")
        return await this.finishRollback(operation);
      return operation;
    } catch (error) {
      const current = this.get(operationId)!;
      if (current.phase === "accepted") {
        const failed = this.save({
          ...current,
          phase: "failed",
          errorCode: this.code(error),
        });
        if (fenced) this.fence.release(operationId);
        return failed;
      }
      if (current.phase === "succeeded" || current.phase === "rolled_back")
        return current;
      try {
        const rolling = this.save({
          ...current,
          phase: "rolling_back",
          errorCode: this.code(error),
        });
        const rolled = await this.finishRollback(rolling);
        if (rolled.phase === "rolled_back" && fenced) {
          this.fence.release(operationId);
          fenced = false;
        }
        return rolled;
      } catch (rollbackError) {
        const blocked = this.save({
          ...this.get(operationId)!,
          phase: "recovery_required",
          errorCode: this.code(rollbackError),
        });
        return blocked;
      } finally {
        /* recovery_required deliberately retains the admission fence */
      }
    }
  }
  private async finishRollback(
    operation: AgentUpdateOperation,
  ): Promise<AgentUpdateOperation> {
    if (!operation.previousVersion)
      throw new Error("executor.update_previous_version_missing");
    await this.adapter.rollback(
      operation.operationId,
      operation.previousVersion,
    );
    await this.adapter.restart();
    if ((await this.adapter.observedVersion()) !== operation.previousVersion)
      throw new Error("executor.rollback_unverified");
    return this.save({ ...operation, phase: "rolled_back" });
  }
  private save(value: AgentUpdateOperation): AgentUpdateOperation {
    const next = { ...value, updatedAt: new Date().toISOString() };
    this.db
      .prepare("UPDATE agent_updates SET record=? WHERE operationId=?")
      .run(JSON.stringify(next), value.operationId);
    return next;
  }
  private code(error: unknown) {
    return (error instanceof Error ? error.message : "executor.update_failed")
      .split(":")[0]!
      .slice(0, 100);
  }
  private prune() {
    const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
    this.db
      .prepare(
        "DELETE FROM agent_updates WHERE json_extract(record,'$.phase') IN ('succeeded','rolled_back','failed') AND json_extract(record,'$.updatedAt')<?",
      )
      .run(cutoff);
    this.db
      .prepare(
        "DELETE FROM agent_updates WHERE operationId IN (SELECT operationId FROM agent_updates WHERE json_extract(record,'$.phase') IN ('succeeded','rolled_back','failed') ORDER BY json_extract(record,'$.updatedAt') DESC LIMIT -1 OFFSET 128)",
      )
      .run();
  }
}

/** Configured command adapter for a newly installed Agent build. Arguments never pass through a shell. */
export class CommandAgentUpdateAdapter implements AgentUpdateAdapter {
  constructor(
    private readonly runner: ProcessRunner,
    private readonly updateCommand: string[],
    private readonly versionCommand: string[],
    private readonly restartCommand: string[] = [],
  ) {
    if (!updateCommand.length || !versionCommand.length)
      throw new Error("executor.update_command_missing");
  }
  currentVersion() {
    return this.run(this.versionCommand);
  }
  async apply(operationId: string, targetVersion: string) {
    await this.run([
      ...this.updateCommand,
      "apply",
      operationId,
      targetVersion,
    ]);
  }
  async rollback(operationId: string, previousVersion: string) {
    await this.run([
      ...this.updateCommand,
      "rollback",
      operationId,
      previousVersion,
    ]);
  }
  async restart() {
    if (this.restartCommand.length) await this.run(this.restartCommand);
  }
  observedVersion() {
    return this.run(this.versionCommand);
  }
  private async run(command: string[]) {
    const [program, ...args] = command,
      result = await this.runner.run(program!, args);
    if (result.code !== 0) throw new Error("executor.update_command_failed");
    return result.stdout.trim();
  }
}
