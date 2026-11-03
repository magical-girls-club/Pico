import { DatabaseSync } from "node:sqlite";
import { randomUUID, createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type {
  ExecutionIdentity,
  ExecutionReceipt,
  ProducerBinding,
  SubmitRequest,
  Terminal,
} from "./contracts.js";
import type { ToolOutcome } from "../contracts/tool.js";
import { canonicalJson } from "../codec/json.js";
import type { ProcessIdentityProof } from "./process-identity.js";
import { acquireFileOwnerLock } from "../persistence/lock.js";

const json = (v: unknown) => canonicalJson(v);
const sha = (v: unknown) => ({
  algorithm: "sha256" as const,
  value: createHash("sha256")
    .update(
      typeof v === "string"
        ? v
        : v instanceof Uint8Array
          ? v
          : canonicalJson(v),
    )
    .digest("hex"),
});
export class ExecutorLedger {
  readonly db: DatabaseSync;
  readonly authority: { executorInstallationId: string; recoveryEpoch: string };
  private boot = randomUUID();
  private releaseOwnerLock: (() => void) | undefined;
  constructor(path: string, installationId = randomUUID()) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    const releaseOwnerLock =
      path === ":memory:"
        ? undefined
        : acquireFileOwnerLock(`${resolve(path)}.owner.lock`);
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(path);
      this.db = db;
      this.db.exec(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY,v TEXT NOT NULL); CREATE TABLE IF NOT EXISTS producers(slot TEXT PRIMARY KEY,epoch TEXT NOT NULL,nextSeq TEXT NOT NULL,state TEXT NOT NULL,runtimeAuthority TEXT NOT NULL); CREATE TABLE IF NOT EXISTS producer_ops(operationId TEXT PRIMARY KEY,digest TEXT NOT NULL,result TEXT NOT NULL); CREATE TABLE IF NOT EXISTS executions(key TEXT PRIMARY KEY,identity TEXT NOT NULL,receipt TEXT NOT NULL,request TEXT NOT NULL,acceptedAt INTEGER NOT NULL,deadline INTEGER NOT NULL,claimed INTEGER NOT NULL DEFAULT 0,ack INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS output(executionKey TEXT NOT NULL,stream TEXT NOT NULL,channel TEXT NOT NULL,data BLOB NOT NULL,PRIMARY KEY(executionKey,stream)); CREATE TABLE IF NOT EXISTS process_identity(executionKey TEXT PRIMARY KEY,pid INTEGER NOT NULL,bootId TEXT NOT NULL,startToken TEXT NOT NULL,processGroupId INTEGER NOT NULL,registeredAt INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS leases(environmentId TEXT NOT NULL,leaseId TEXT NOT NULL,owner TEXT NOT NULL,source TEXT NOT NULL,generation TEXT NOT NULL,renewalSeq TEXT NOT NULL,expiresAt INTEGER NOT NULL,state TEXT NOT NULL,PRIMARY KEY(environmentId,leaseId)); CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY,createdAt INTEGER NOT NULL,eventType TEXT NOT NULL,operationId TEXT,identity TEXT,payload TEXT NOT NULL); CREATE INDEX IF NOT EXISTS audit_created_idx ON audit(createdAt);",
      );
      const get = this.db
        .prepare("SELECT v FROM meta WHERE k=?")
        .get("authority") as { v: string } | undefined;
      this.authority = get
        ? JSON.parse(get.v)
        : {
            executorInstallationId: installationId,
            recoveryEpoch: randomUUID(),
          };
      this.db
        .prepare("INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)")
        .run("authority", json(this.authority));
      this.releaseOwnerLock = releaseOwnerLock;
    } catch (error) {
      try {
        db?.close();
      } catch {
        /* Preserve the original constructor failure. */
      }
      releaseOwnerLock?.();
      throw error;
    }
  }
  get bootId() {
    return this.boot;
  }
  private assertAuthority(identity: ExecutionIdentity) {
    if (json(identity.authority) !== json(this.authority))
      throw new Error("executor.authority_changed");
  }
  private audit(
    eventType: string,
    operationId: string | undefined,
    identity: ExecutionIdentity | undefined,
    payload: unknown,
  ) {
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO audit(createdAt,eventType,operationId,identity,payload) VALUES(?,?,?,?,?)",
      )
      .run(
        now,
        eventType,
        operationId ?? null,
        identity ? json(identity) : null,
        json(payload),
      );
    this.db
      .prepare("DELETE FROM audit WHERE createdAt<?")
      .run(now - 7 * 24 * 60 * 60 * 1000);
    this.db
      .prepare(
        "DELETE FROM audit WHERE id IN (SELECT id FROM audit ORDER BY id DESC LIMIT -1 OFFSET 100000)",
      )
      .run();
  }
  key(i: ExecutionIdentity) {
    return `${i.authority.executorInstallationId}/${i.authority.recoveryEpoch}/${i.producerSlot}/${i.producerEpoch}/${i.submissionSeq}`;
  }
  transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const v = fn();
      this.db.exec("COMMIT");
      return v;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  openProducer(
    operationId: string,
    runtimeAuthority: { installationId: string; recoveryEpoch: string },
    previousFenceReceipt?: string,
  ): ProducerBinding {
    return this.transaction(() => {
      if (!operationId) throw new Error("executor.operation_id_required");
      const intent = json(runtimeAuthority),
        digest = sha({
          kind: "openProducer",
          runtimeAuthority,
          ...(previousFenceReceipt ? { previousFenceReceipt } : {}),
        });
      const old = this.db
        .prepare("SELECT digest,result FROM producer_ops WHERE operationId=?")
        .get(operationId) as any;
      if (old) {
        if (old.digest !== digest.value)
          throw new Error("executor.operation_conflict");
        return JSON.parse(old.result);
      }
      let row = this.db
        .prepare(
          "SELECT * FROM producers WHERE runtimeAuthority=? AND state='open' ORDER BY rowid LIMIT 1",
        )
        .get(intent) as any;
      if (!row) {
        const prior = this.db.prepare("SELECT * FROM producers").all() as any[],
          sameInstallation = prior.filter((x) => {
            try {
              return (
                JSON.parse(x.runtimeAuthority).installationId ===
                runtimeAuthority.installationId
              );
            } catch {
              return false;
            }
          });
        if (sameInstallation.some((x) => x.state === "open"))
          throw new Error("executor.producer_already_open");
        if (sameInstallation.some((x) => x.state === "fenced")) {
          const fence = this.db
            .prepare("SELECT v FROM meta WHERE k=?")
            .get(`fence:${previousFenceReceipt ?? ""}`) as any;
          if (
            !previousFenceReceipt ||
            !fence ||
            JSON.parse(fence.v).targetAuthority !== intent
          )
            throw new Error("executor.fence_receipt_required");
        } else if (previousFenceReceipt)
          throw new Error("executor.fence_receipt_invalid");
        if (
          (this.db.prepare("SELECT COUNT(*) n FROM producers").get() as any)
            .n >= 64
        )
          throw new Error("executor.producer_slots_full");
        const slot = randomUUID();
        row = {
          slot,
          epoch: "1",
          nextSeq: "0",
          state: "open",
          runtimeAuthority: intent,
        };
        this.db
          .prepare("INSERT INTO producers VALUES(?,?,?,?,?)")
          .run(slot, row.epoch, row.nextSeq, row.state, intent);
      }
      const binding: ProducerBinding = {
        authority: this.authority,
        producerSlot: row.slot,
        producerEpoch: row.epoch,
        nextSubmissionSeq: row.nextSeq,
        state: row.state,
        runtimeAuthority,
      };
      this.db
        .prepare("INSERT INTO producer_ops VALUES(?,?,?)")
        .run(operationId, digest.value, json(binding));
      this.audit("producer.registered", operationId, undefined, {
        producerSlot: binding.producerSlot,
        producerEpoch: binding.producerEpoch,
        runtimeAuthority,
      });
      return binding;
    });
  }
  fenceProducer(
    operationId: string,
    slot: string,
    epoch: string,
    newRuntimeAuthority: { installationId: string; recoveryEpoch: string },
    reason: string,
  ) {
    return this.transaction(() => {
      if (!operationId || !reason)
        throw new Error("executor.operation_id_required");
      const digest = sha({
          kind: "fenceProducer",
          slot,
          epoch,
          newRuntimeAuthority,
          reason,
        }),
        old = this.db
          .prepare("SELECT digest,result FROM producer_ops WHERE operationId=?")
          .get(operationId) as any;
      if (old) {
        if (old.digest !== digest.value)
          throw new Error("executor.operation_conflict");
        return JSON.parse(old.result);
      }
      const row = this.db
        .prepare("SELECT * FROM producers WHERE slot=?")
        .get(slot) as any;
      if (!row || row.epoch !== epoch)
        throw new Error("executor.producer_not_found");
      const oldAuthority = JSON.parse(row.runtimeAuthority);
      if (
        oldAuthority.installationId !== newRuntimeAuthority.installationId ||
        oldAuthority.recoveryEpoch === newRuntimeAuthority.recoveryEpoch
      )
        throw new Error("executor.recovery_authority_mismatch");
      this.db
        .prepare("UPDATE producers SET state='fenced' WHERE slot=?")
        .run(slot);
      const fenceReceipt = randomUUID(),
        receipt = {
          operationId,
          producerSlot: slot,
          producerEpoch: epoch,
          state: "fenced",
          fenceReceipt,
          reason,
        };
      this.db.prepare("INSERT INTO meta(k,v) VALUES(?,?)").run(
        `fence:${fenceReceipt}`,
        json({
          targetAuthority: json(newRuntimeAuthority),
          producerSlot: slot,
          producerEpoch: epoch,
        }),
      );
      this.db
        .prepare("INSERT INTO producer_ops VALUES(?,?,?)")
        .run(operationId, digest.value, json(receipt));
      this.audit("producer.fenced", operationId, undefined, {
        producerSlot: slot,
        producerEpoch: epoch,
        fenceReceipt,
      });
      return receipt;
    });
  }
  retireProducer(
    operationId: string,
    slot: string,
    epoch: string,
  ): ProducerBinding {
    return this.transaction(() => {
      const intent = { kind: "retireProducer", slot, epoch },
        digest = sha(intent),
        prior = this.db
          .prepare("SELECT digest,result FROM producer_ops WHERE operationId=?")
          .get(operationId) as any;
      if (prior) {
        if (prior.digest !== digest.value)
          throw new Error("executor.operation_conflict");
        return JSON.parse(prior.result);
      }
      const producer = this.db
        .prepare("SELECT * FROM producers WHERE slot=?")
        .get(slot) as any;
      if (!producer || producer.epoch !== epoch)
        throw new Error("executor.producer_not_found");
      const outstanding = this.db
        .prepare(
          "SELECT COUNT(*) n FROM executions WHERE json_extract(identity,'$.producerSlot')=? AND json_extract(identity,'$.producerEpoch')=? AND (json_extract(receipt,'$.terminal') IS NULL OR json_extract(receipt,'$.ackState')!='acknowledged')",
        )
        .get(slot, epoch) as any;
      if (outstanding.n) throw new Error("executor.producer_not_retirable");
      const nextEpoch = (BigInt(epoch) + 1n).toString();
      this.db
        .prepare(
          "UPDATE producers SET epoch=?,nextSeq='0',state='open' WHERE slot=?",
        )
        .run(nextEpoch, slot);
      const runtimeAuthority = JSON.parse(producer.runtimeAuthority),
        binding: ProducerBinding = {
          authority: this.authority,
          producerSlot: slot,
          producerEpoch: nextEpoch,
          nextSubmissionSeq: "0",
          state: "open",
          runtimeAuthority,
        };
      this.db
        .prepare("INSERT INTO producer_ops VALUES(?,?,?)")
        .run(operationId, digest.value, json(binding));
      this.audit("producer.retired", operationId, undefined, {
        producerSlot: slot,
        oldEpoch: epoch,
        newEpoch: nextEpoch,
      });
      return binding;
    });
  }
  submit(req: SubmitRequest): ExecutionReceipt {
    return this.transaction(() => {
      if (this.isDraining()) throw new Error("executor.draining");
      if (json(req.identity.authority) !== json(this.authority))
        throw new Error("executor.wrong_authority");
      const key = this.key(req.identity);
      const old = this.db
        .prepare("SELECT receipt,request FROM executions WHERE key=?")
        .get(key) as any;
      if (old) {
        const previous = JSON.parse(old.receipt) as ExecutionReceipt;
        if (previous.inputDigest.value !== req.inputDigest.value)
          throw new Error("executor.identity_conflict");
        return previous;
      }
      const p = this.db
        .prepare("SELECT * FROM producers WHERE slot=?")
        .get(req.identity.producerSlot) as any;
      if (!p || p.state !== "open" || p.epoch !== req.identity.producerEpoch)
        throw new Error("executor.producer_fenced");
      if (req.identity.submissionSeq !== p.nextSeq)
        throw new Error(
          BigInt(req.identity.submissionSeq) < BigInt(p.nextSeq)
            ? "executor.sequence_expired"
            : "executor.sequence_gap",
        );
      const pending = (
        this.db
          .prepare(
            "SELECT COUNT(*) n FROM executions WHERE json_extract(receipt,'$.status')='pending'",
          )
          .get() as any
      ).n;
      if (pending >= 256) throw new Error("executor.queue_full");
      const r: ExecutionReceipt = {
        identity: req.identity,
        executionId: req.executionId,
        inputDigest: req.inputDigest,
        receiptRevision: "1",
        status: "pending",
        effectCertainty: "none",
        result: { kind: "not_ready" },
        outputStreams: [],
        ackState: "not_applicable",
      };
      const now = Date.now(),
        ttl = 60000;
      this.db
        .prepare(
          "INSERT INTO executions(key,identity,receipt,request,acceptedAt,deadline) VALUES(?,?,?,?,?,?)",
        )
        .run(
          key,
          json(req.identity),
          json(r),
          json(req),
          now,
          now + req.limits.startWithinMs,
        );
      this.db
        .prepare(
          "INSERT INTO leases(environmentId,leaseId,owner,source,generation,renewalSeq,expiresAt,state) VALUES(?,?,?,?,?,?,?,?)",
        )
        .run(
          this.authority.executorInstallationId,
          key,
          json({
            moduleId: "executor",
            entityType: "execution",
            entityId: req.executionId,
          }),
          "execution",
          "1",
          "0",
          now + ttl,
          "held",
        );
      this.db
        .prepare("UPDATE producers SET nextSeq=? WHERE slot=?")
        .run((BigInt(p.nextSeq) + 1n).toString(), req.identity.producerSlot);
      this.audit("execution.accepted", req.operationId, req.identity, {
        executionId: req.executionId,
        inputDigest: req.inputDigest,
        tool: req.tool,
      });
      return r;
    });
  }
  isDraining() {
    return Boolean(
      this.db.prepare("SELECT 1 FROM meta WHERE k=?").get("draining"),
    );
  }
  fenceManagement(
    operationId: string,
    reason:
      "management" | "update" | "restart" | "stop" | "idle" = "management",
  ) {
    return this.transaction(() => {
      if (!operationId) throw new Error("executor.operation_id_required");
      const existing = this.db
        .prepare("SELECT v FROM meta WHERE k=?")
        .get("drain_operation") as any;
      if (existing) {
        if (existing.v !== operationId)
          throw new Error("executor.management_fence_conflict");
        const currentReason =
          (
            this.db
              .prepare("SELECT v FROM meta WHERE k=?")
              .get("drain_reason") as any
          )?.v ?? "management";
        if (currentReason !== reason)
          throw new Error("executor.management_fence_conflict");
        return { draining: true, operationId, reason };
      }
      if (this.inFlightCount()) throw new Error("executor.drain_busy");
      if (reason === "idle") {
        const leases = this.db
          .prepare(
            "SELECT COUNT(*) n FROM leases WHERE state='held' AND expiresAt>?",
          )
          .get(Date.now()) as any;
        if (leases.n) throw new Error("executor.drain_leases_busy");
      }
      this.db
        .prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('draining','true')")
        .run();
      this.db
        .prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('drain_operation',?)")
        .run(operationId);
      this.db
        .prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('drain_reason',?)")
        .run(reason);
      this.audit("agent.draining", operationId, undefined, { reason });
      return { draining: true, operationId, reason };
    });
  }
  managementOperationId() {
    const row = this.db
      .prepare("SELECT v FROM meta WHERE k=?")
      .get("drain_operation") as any;
    return row?.v as string | undefined;
  }
  managementReason() {
    const row = this.db
      .prepare("SELECT v FROM meta WHERE k=?")
      .get("drain_reason") as any;
    return row?.v as string | undefined;
  }
  authorizeShutdown(operationId: string) {
    return this.transaction(() => {
      if (
        !operationId ||
        !this.isDraining() ||
        this.managementOperationId() !== operationId
      )
        throw new Error("executor.shutdown_requires_management_fence");
      const reason = this.managementReason();
      if (!["stop", "idle", "restart"].includes(String(reason)))
        throw new Error("executor.shutdown_reason_invalid");
      if (this.inFlightCount() !== 0) throw new Error("executor.shutdown_busy");
      this.audit("agent.shutdown.accepted", operationId, undefined, { reason });
      return { accepted: true, operationId, reason };
    });
  }
  releaseManagement(operationId: string) {
    return this.transaction(() => {
      const existing = this.db
        .prepare("SELECT v FROM meta WHERE k=?")
        .get("drain_operation") as any;
      if (!existing) return { draining: false, operationId };
      if (existing.v !== operationId)
        throw new Error("executor.management_fence_conflict");
      this.db
        .prepare(
          "DELETE FROM meta WHERE k IN ('draining','drain_operation','drain_reason')",
        )
        .run();
      this.audit("agent.resumed", operationId, undefined, {});
      return { draining: false, operationId };
    });
  }
  isRecoveryRequired() {
    return Boolean(
      this.db.prepare("SELECT 1 FROM meta WHERE k=?").get("recovery_required"),
    );
  }
  setRecoveryRequired(value: boolean) {
    if (value)
      this.db
        .prepare("INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)")
        .run("recovery_required", "true");
    else this.db.prepare("DELETE FROM meta WHERE k=?").run("recovery_required");
  }
  setDraining(value: boolean) {
    this.transaction(() => this.setDrainingInTransaction(value));
  }
  setDrainingInTransaction(value: boolean) {
    if (value)
      this.db
        .prepare("INSERT OR REPLACE INTO meta(k,v) VALUES(?,?)")
        .run("draining", "true");
    else this.db.prepare("DELETE FROM meta WHERE k=?").run("draining");
    this.audit(
      value ? "agent.draining" : "agent.resumed",
      undefined,
      undefined,
      {},
    );
  }
  inFlightCount() {
    return (
      this.db
        .prepare(
          "SELECT COUNT(*) n FROM executions WHERE json_extract(receipt,'$.status') IN ('pending','running')",
        )
        .get() as any
    ).n as number;
  }
  renewExecutionLeases(ttlMs = 60000) {
    this.transaction(() => {
      const rows = this.db
        .prepare(
          "SELECT e.key,l.renewalSeq FROM executions e JOIN leases l ON l.leaseId=e.key WHERE json_extract(e.receipt,'$.status') IN ('pending','running') AND l.source='execution' AND l.state='held'",
        )
        .all() as any[];
      const now = Date.now();
      for (const row of rows) {
        this.db
          .prepare("UPDATE leases SET renewalSeq=?,expiresAt=? WHERE leaseId=?")
          .run((BigInt(row.renewalSeq) + 1n).toString(), now + ttlMs, row.key);
      }
    });
  }
  auditWorkspaceRead(
    workspaceId: string,
    filename: string,
    byteLength: number,
    digest: string,
  ) {
    this.audit("workspace.file_read", undefined, undefined, {
      workspaceId,
      filename: filename.slice(0, 255),
      byteLength,
      digest,
    });
  }
  private update(key: string, r: ExecutionReceipt) {
    r.receiptRevision = (BigInt(r.receiptRevision) + 1n).toString();
    this.db
      .prepare("UPDATE executions SET receipt=? WHERE key=?")
      .run(json(r), key);
  }
  listPending() {
    return this.db
      .prepare(
        "SELECT key,request,receipt,deadline FROM executions WHERE json_extract(receipt,'$.status')='pending'",
      )
      .all() as any[];
  }
  recoverPending() {
    return this.transaction(() => {
      const rows = this.db
        .prepare(
          "SELECT key,receipt FROM executions WHERE json_extract(receipt,'$.status')='pending'",
        )
        .all() as any[];
      for (const row of rows) {
        const r = JSON.parse(row.receipt) as ExecutionReceipt;
        r.status = "failed";
        r.effectCertainty = "none";
        r.result = {
          kind: "available",
          outcome: {
            status: "failed",
            error: {
              category: "unavailable",
              code: "executor.start_window_unverifiable",
              message:
                "Agent restarted before claim; remaining start time cannot be proven",
            },
            effectCertainty: "none",
          },
        };
        r.error = {
          category: "unavailable",
          code: "executor.start_window_unverifiable",
          message:
            "Agent restarted before claim; remaining start time cannot be proven",
        };
        this.terminal(r);
        this.update(row.key, r);
        this.db
          .prepare("DELETE FROM leases WHERE leaseId=? AND source='execution'")
          .run(row.key);
        this.audit("execution.recovered_unverifiable", undefined, r.identity, {
          terminal: r.terminal,
        });
      }
      return rows.length;
    });
  }
  runningAtRestart() {
    return this.db
      .prepare(
        "SELECT e.key,e.identity,e.receipt,e.request,p.pid,p.bootId,p.startToken,p.processGroupId FROM executions e LEFT JOIN process_identity p ON p.executionKey=e.key WHERE json_extract(e.receipt,'$.status')='running'",
      )
      .all() as Array<{
      key: string;
      identity: string;
      receipt: string;
      request: string;
      pid: number | null;
      bootId: string | null;
      startToken: string | null;
      processGroupId: number | null;
    }>;
  }
  registerProcess(identity: ExecutionIdentity, proof: ProcessIdentityProof) {
    return this.transaction(() => {
      const key = this.key(identity),
        row = this.db
          .prepare("SELECT receipt FROM executions WHERE key=?")
          .get(key) as any;
      if (!row || JSON.parse(row.receipt).status !== "running")
        throw new Error("executor.execution_not_running");
      this.db
        .prepare("INSERT OR REPLACE INTO process_identity VALUES(?,?,?,?,?,?)")
        .run(
          key,
          proof.pid,
          proof.bootId,
          proof.startToken,
          proof.processGroupId,
          Date.now(),
        );
      this.audit("execution.process_registered", undefined, identity, {
        pid: proof.pid,
        bootId: proof.bootId,
        startToken: proof.startToken,
        processGroupId: proof.processGroupId,
      });
    });
  }
  processProof(identity: ExecutionIdentity): ProcessIdentityProof | undefined {
    const row = this.db
      .prepare(
        "SELECT pid,bootId,startToken,processGroupId FROM process_identity WHERE executionKey=?",
      )
      .get(this.key(identity)) as any;
    return row
      ? {
          pid: row.pid,
          bootId: row.bootId,
          startToken: row.startToken,
          processGroupId: row.processGroupId,
          state: "running",
        }
      : undefined;
  }
  claim(
    identity: ExecutionIdentity,
  ): { request: SubmitRequest; receipt: ExecutionReceipt } | undefined {
    return this.transaction(() => {
      this.assertAuthority(identity);
      const key = this.key(identity),
        row = this.db
          .prepare(
            "SELECT request,receipt,claimed,deadline FROM executions WHERE key=?",
          )
          .get(key) as any;
      if (!row || row.claimed || JSON.parse(row.receipt).status !== "pending")
        return;
      const running = (
        this.db
          .prepare(
            "SELECT COUNT(*) n FROM executions WHERE json_extract(receipt,'$.status')='running'",
          )
          .get() as any
      ).n;
      if (running >= 8) return;
      if (Date.now() > row.deadline) {
        const r = JSON.parse(row.receipt) as ExecutionReceipt;
        r.status = "failed";
        r.effectCertainty = "none";
        r.result = {
          kind: "available",
          outcome: {
            status: "failed",
            error: {
              category: "expired",
              code: "executor.start_deadline",
              message: "Execution start window expired",
            },
            effectCertainty: "none",
          },
        };
        this.terminal(r);
        this.update(key, r);
        this.db
          .prepare("DELETE FROM leases WHERE leaseId=? AND source='execution'")
          .run(key);
        this.audit("execution.start_deadline", undefined, identity, {
          terminal: r.terminal,
        });
        return;
      }
      this.db.prepare("UPDATE executions SET claimed=1 WHERE key=?").run(key);
      const r = JSON.parse(row.receipt) as ExecutionReceipt;
      r.status = "running";
      r.effectCertainty = "unknown";
      this.update(key, r);
      this.audit("execution.claimed", undefined, identity, {
        receiptRevision: r.receiptRevision,
      });
      return { request: JSON.parse(row.request), receipt: r };
    });
  }
  terminal(r: ExecutionReceipt) {
    const t = {
      terminalRevision: (BigInt(r.receiptRevision) + 1n).toString(),
      terminalDigest: sha({
        identity: r.identity,
        executionId: r.executionId,
        status: r.status,
        effectCertainty: r.effectCertainty,
        result: r.result,
        ...(r.error ? { error: r.error } : {}),
      }),
    };
    r.terminal = t;
    r.ackState = "unacknowledged";
  }
  settle(
    identity: ExecutionIdentity,
    outcome: ToolOutcome,
    operationId?: string,
  ) {
    return this.transaction(() => {
      const key = this.key(identity),
        row = this.db
          .prepare("SELECT receipt FROM executions WHERE key=?")
          .get(key) as any;
      if (!row) return;
      const r = JSON.parse(row.receipt) as ExecutionReceipt;
      if (r.terminal) return;
      r.status = outcome.status;
      r.effectCertainty = outcome.effectCertainty;
      r.result = { kind: "available", outcome };
      for (const stream of r.outputStreams) stream.complete = true;
      this.terminal(r);
      this.update(key, r);
      this.db
        .prepare("DELETE FROM leases WHERE leaseId=? AND source='execution'")
        .run(key);
      this.db
        .prepare("DELETE FROM process_identity WHERE executionKey=?")
        .run(key);
      this.audit("execution.terminal", operationId, identity, {
        status: r.status,
        effectCertainty: r.effectCertainty,
        terminal: r.terminal,
      });
      return r;
    });
  }
  resolveRecovered(
    identity: ExecutionIdentity,
    operationId: string,
    reason: string,
  ) {
    return this.transaction(() => {
      this.assertAuthority(identity);
      const key = this.key(identity),
        row = this.db
          .prepare("SELECT receipt FROM executions WHERE key=?")
          .get(key) as any;
      if (!row) throw new Error("executor.not_found");
      const r = JSON.parse(row.receipt) as ExecutionReceipt;
      if (r.status !== "running" || r.terminal)
        throw new Error("executor.recovery_state_conflict");
      const outcome: ToolOutcome = {
        status: "interrupted",
        reason,
        effectCertainty: "unknown",
      };
      r.status = "interrupted";
      r.effectCertainty = "unknown";
      r.result = { kind: "available", outcome };
      r.error = {
        category: "unavailable",
        code: "executor.recovered_unknown",
        message:
          "The prior process ended or was explicitly confirmed absent; side effects may be partial",
      };
      for (const stream of r.outputStreams) stream.complete = false;
      this.terminal(r);
      this.update(key, r);
      this.db
        .prepare("DELETE FROM leases WHERE leaseId=? AND source='execution'")
        .run(key);
      this.db
        .prepare("DELETE FROM process_identity WHERE executionKey=?")
        .run(key);
      this.audit("execution.recovery_resolved", operationId, identity, {
        reason,
        terminal: r.terminal,
      });
      if (!this.inFlightCount()) this.setRecoveryRequired(false);
      return r;
    });
  }
  cancel(
    identity: ExecutionIdentity,
    inputDigest: string,
    reason = "cancelled",
  ) {
    return this.transaction(() => {
      this.assertAuthority(identity);
      const key = this.key(identity),
        row = this.db
          .prepare("SELECT receipt,request FROM executions WHERE key=?")
          .get(key) as any;
      if (row) {
        const r = JSON.parse(row.receipt) as ExecutionReceipt;
        if (r.inputDigest.value !== inputDigest)
          throw new Error("executor.input_digest_conflict");
        if (r.status === "pending") {
          r.status = "interrupted";
          r.effectCertainty = "none";
          r.result = {
            kind: "available",
            outcome: { status: "interrupted", reason, effectCertainty: "none" },
          };
          this.terminal(r);
          this.update(key, r);
          this.db
            .prepare(
              "DELETE FROM leases WHERE leaseId=? AND source='execution'",
            )
            .run(key);
        }
        return r;
      }
      const p = this.db
        .prepare("SELECT * FROM producers WHERE slot=?")
        .get(identity.producerSlot) as any;
      if (!p || p.state !== "open" || p.epoch !== identity.producerEpoch)
        throw new Error("executor.producer_fenced");
      if (identity.submissionSeq !== p.nextSeq)
        throw new Error(
          BigInt(identity.submissionSeq) < BigInt(p.nextSeq)
            ? "executor.sequence_expired"
            : "executor.sequence_gap",
        );
      const r: ExecutionReceipt = {
        identity,
        executionId: `cancelled:${this.key(identity)}`,
        inputDigest: { algorithm: "sha256", value: inputDigest },
        receiptRevision: "1",
        status: "interrupted",
        effectCertainty: "none",
        result: {
          kind: "available",
          outcome: { status: "interrupted", reason, effectCertainty: "none" },
        },
        outputStreams: [],
        ackState: "not_applicable",
      };
      this.terminal(r);
      this.db
        .prepare(
          "INSERT INTO executions(key,identity,receipt,request,acceptedAt,deadline) VALUES(?,?,?,?,?,?)",
        )
        .run(
          key,
          json(identity),
          json(r),
          json({ cancelled: true, inputDigest }),
          Date.now(),
          Date.now(),
        );
      this.db
        .prepare("UPDATE producers SET nextSeq=? WHERE slot=?")
        .run((BigInt(p.nextSeq) + 1n).toString(), identity.producerSlot);
      this.audit("execution.cancelled_before_accept", undefined, identity, {
        terminal: r.terminal,
      });
      return r;
    });
  }
  query(identity: ExecutionIdentity) {
    const row = this.db
      .prepare("SELECT receipt,acceptedAt,deadline FROM executions WHERE key=?")
      .get(this.key(identity)) as any;
    if (!row) return;
    const receipt = JSON.parse(row.receipt) as ExecutionReceipt;
    return {
      receipt,
      timing:
        receipt.status === "pending"
          ? {
              kind: "waiting",
              remainingStartMs: Math.max(0, row.deadline - Date.now()),
            }
          : receipt.status === "running"
            ? { kind: "running", remainingRunMs: 0 }
            : { kind: "settled" },
      observedAt: new Date().toISOString(),
    };
  }
  queryResult(identity: ExecutionIdentity) {
    if (json(identity.authority) !== json(this.authority))
      throw new Error("executor.authority_changed");
    const view = this.query(identity);
    if (view) return { kind: "found" as const, value: view };
    const producer = this.db
      .prepare("SELECT epoch,nextSeq FROM producers WHERE slot=?")
      .get(identity.producerSlot) as any;
    if (
      producer &&
      (producer.epoch !== identity.producerEpoch ||
        BigInt(identity.submissionSeq) < BigInt(producer.nextSeq))
    )
      return {
        kind: "expired" as const,
        reasonCode: "executor.receipt_expired",
      };
    return { kind: "not_found" as const };
  }
  addOutput(
    identity: ExecutionIdentity,
    channel: string,
    bytes: Uint8Array,
    max: number,
  ) {
    return this.transaction(() => {
      const key = this.key(identity);
      const old = this.db
        .prepare("SELECT data FROM output WHERE executionKey=? AND channel=?")
        .get(key, channel) as any;
      const prior = old ? new Uint8Array(old.data) : new Uint8Array();
      if (prior.length + bytes.length > max)
        throw new Error("executor.output_limit");
      const total = (
        this.db
          .prepare("SELECT COALESCE(SUM(length(data)),0) n FROM output")
          .get() as any
      ).n as number;
      if (total + bytes.length > 128 * 1024 * 1024)
        throw new Error("executor.diagnostic_budget");
      const merged = new Uint8Array(prior.length + bytes.length);
      merged.set(prior);
      merged.set(bytes, prior.length);
      this.db
        .prepare("INSERT OR REPLACE INTO output VALUES(?,?,?,?)")
        .run(key, channel, channel, merged);
      const row = this.db
        .prepare("SELECT receipt FROM executions WHERE key=?")
        .get(key) as any;
      const r = JSON.parse(row.receipt) as ExecutionReceipt;
      let d = r.outputStreams.find((x) => x.channel === channel);
      if (!d) {
        d = {
          streamId: channel,
          channel: channel as any,
          unit: "byte",
          durableEnd: "0",
          complete: false,
        };
        r.outputStreams.push(d);
        d = r.outputStreams[r.outputStreams.length - 1]!;
      }
      d.durableEnd = String(merged.length);
      this.update(key, r);
      return merged.length;
    });
  }
  readOutput(
    identity: ExecutionIdentity,
    stream: string,
    offset: number,
    limit: number,
  ) {
    this.assertAuthority(identity);
    if (
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1
    )
      throw new Error("executor.invalid_output_range");
    const receiptRow = this.db
      .prepare("SELECT receipt FROM executions WHERE key=?")
      .get(this.key(identity)) as { receipt: string } | undefined;
    const descriptor = receiptRow
      ? (JSON.parse(receiptRow.receipt) as ExecutionReceipt).outputStreams.find(
          (candidate) => candidate.streamId === stream,
        )
      : undefined;
    if (!descriptor)
      return {
        streamId: stream,
        offset: String(offset),
        end: "0",
        chunks: [],
        gap: { availableFrom: "0", reasonCode: "executor.output_not_found" },
      };
    const row = this.db
      .prepare("SELECT data FROM output WHERE executionKey=? AND channel=?")
      .get(this.key(identity), descriptor.channel) as any;
    if (!row) {
      return {
        streamId: stream,
        offset: String(offset),
        end: descriptor.durableEnd,
        chunks: [],
        gap: {
          availableFrom: descriptor.durableEnd,
          reasonCode: "executor.output_expired",
        },
      };
    }
    const bytes = new Uint8Array(row.data),
      end = Math.min(bytes.length, offset + Math.min(limit, 1024 * 1024));
    const chunk = bytes.subarray(offset, end);
    return {
      streamId: stream,
      offset: String(offset),
      end: String(end),
      chunks: chunk.length
        ? [
            {
              offset: String(offset),
              data: Buffer.from(chunk).toString("base64"),
              digest: sha(chunk),
            },
          ]
        : [],
    };
  }
  acknowledge(identity: ExecutionIdentity, terminal: Terminal) {
    return this.transaction(() => {
      this.assertAuthority(identity);
      const key = this.key(identity),
        row = this.db
          .prepare("SELECT receipt FROM executions WHERE key=?")
          .get(key) as any;
      if (!row) throw new Error("executor.not_found");
      const r = JSON.parse(row.receipt) as ExecutionReceipt;
      if (
        !r.terminal ||
        r.terminal.terminalRevision !== terminal.terminalRevision ||
        terminal.terminalDigest.algorithm !== "sha256" ||
        r.terminal.terminalRevision !== terminal.terminalRevision ||
        r.terminal.terminalDigest.value !== terminal.terminalDigest.value
      )
        throw new Error("executor.terminal_conflict");
      if (r.ackState === "acknowledged") return r;
      r.ackState = "acknowledged";
      r.result = { kind: "transferred", digest: r.terminal.terminalDigest };
      this.update(key, r);
      this.audit("execution.acknowledged", undefined, identity, {
        terminal: r.terminal,
      });
      this.db.prepare("DELETE FROM output WHERE executionKey=?").run(key);
      this.db
        .prepare("UPDATE executions SET request=? WHERE key=?")
        .run(json({ acknowledged: true, inputDigest: r.inputDigest }), key);
      const older = this.db
        .prepare(
          "SELECT key FROM executions WHERE json_extract(identity,'$.producerSlot')=? AND json_extract(receipt,'$.ackState')='acknowledged' ORDER BY acceptedAt DESC LIMIT -1 OFFSET 256",
        )
        .all(identity.producerSlot) as any[];
      for (const item of older) {
        this.db
          .prepare("DELETE FROM output WHERE executionKey=?")
          .run(item.key);
        this.db.prepare("DELETE FROM executions WHERE key=?").run(item.key);
      }
      return r;
    });
  }
  close() {
    try {
      this.db.close();
    } finally {
      this.releaseOwnerLock?.();
      this.releaseOwnerLock = undefined;
    }
  }
}
