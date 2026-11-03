import type { DatabaseSync } from "node:sqlite";
import type { LeaseKey, LeaseView } from "./contracts.js";

export interface LeaseRecord {
  key: LeaseKey;
  generation: string;
  renewalSeq: string;
  expiresAt: number;
  state: "held" | "expired" | "released";
}
export interface LeasePersistence {
  transaction<T>(action: () => T): T;
  get(key: LeaseKey): LeaseRecord | undefined;
  list(environmentId?: string): LeaseRecord[];
  put(record: LeaseRecord): void;
  assertCanAcquire(key: LeaseKey): void;
  prune?(now: number): number;
}

export class MemoryLeasePersistence implements LeasePersistence {
  private readonly rows = new Map<string, LeaseRecord>();
  transaction<T>(action: () => T) {
    return action();
  }
  get(key: LeaseKey) {
    const row = this.rows.get(`${key.environmentId}/${key.leaseId}`);
    return row ? structuredClone(row) : undefined;
  }
  list(environmentId?: string) {
    return [...this.rows.values()]
      .filter((x) => !environmentId || x.key.environmentId === environmentId)
      .map((x) => structuredClone(x));
  }
  put(record: LeaseRecord) {
    this.rows.set(
      `${record.key.environmentId}/${record.key.leaseId}`,
      structuredClone(record),
    );
  }
  assertCanAcquire(_key: LeaseKey) {}
  prune(now: number) {
    let count = 0;
    for (const [key, row] of this.rows)
      if (
        row.state !== "held" &&
        row.expiresAt < now - 7 * 24 * 60 * 60 * 1000
      ) {
        this.rows.delete(key);
        count++;
      }
    return count;
  }
}

/** Durable lease owner stored in the same SQLite ledger as admission and drain fences. */
export class SqliteLeasePersistence implements LeasePersistence {
  constructor(private readonly db: DatabaseSync) {
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY,v TEXT NOT NULL); CREATE TABLE IF NOT EXISTS leases(environmentId TEXT NOT NULL,leaseId TEXT NOT NULL,owner TEXT NOT NULL,source TEXT NOT NULL,generation TEXT NOT NULL,renewalSeq TEXT NOT NULL,expiresAt INTEGER NOT NULL,state TEXT NOT NULL,PRIMARY KEY(environmentId,leaseId));",
    );
  }
  transaction<T>(action: () => T) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  get(key: LeaseKey) {
    const row = this.db
      .prepare("SELECT * FROM leases WHERE environmentId=? AND leaseId=?")
      .get(key.environmentId, key.leaseId) as any;
    if (!row) return;
    return {
      key: {
        environmentId: row.environmentId,
        leaseId: row.leaseId,
        owner: JSON.parse(row.owner),
        source: row.source,
      },
      generation: row.generation,
      renewalSeq: row.renewalSeq,
      expiresAt: row.expiresAt,
      state: row.state,
    } as LeaseRecord;
  }
  list(environmentId?: string) {
    const rows = (
      environmentId
        ? this.db
            .prepare("SELECT * FROM leases WHERE environmentId=?")
            .all(environmentId)
        : this.db.prepare("SELECT * FROM leases").all()
    ) as any[];
    return rows.map(
      (row) =>
        ({
          key: {
            environmentId: row.environmentId,
            leaseId: row.leaseId,
            owner: JSON.parse(row.owner),
            source: row.source,
          },
          generation: row.generation,
          renewalSeq: row.renewalSeq,
          expiresAt: row.expiresAt,
          state: row.state,
        }) as LeaseRecord,
    );
  }
  put(record: LeaseRecord) {
    this.db
      .prepare(
        "INSERT INTO leases(environmentId,leaseId,owner,source,generation,renewalSeq,expiresAt,state) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(environmentId,leaseId) DO UPDATE SET owner=excluded.owner,source=excluded.source,generation=excluded.generation,renewalSeq=excluded.renewalSeq,expiresAt=excluded.expiresAt,state=excluded.state",
      )
      .run(
        record.key.environmentId,
        record.key.leaseId,
        JSON.stringify(record.key.owner),
        record.key.source,
        record.generation,
        record.renewalSeq,
        record.expiresAt,
        record.state,
      );
  }
  assertCanAcquire(key: LeaseKey) {
    if (key.source === "execution") return;
    const draining = this.db
      .prepare("SELECT 1 FROM meta WHERE k=?")
      .get("draining");
    if (draining) throw new Error("executor.draining");
  }
  prune(now: number) {
    return Number(
      this.db
        .prepare("DELETE FROM leases WHERE state!='held' AND expiresAt<?")
        .run(now - 7 * 24 * 60 * 60 * 1000).changes,
    );
  }
}

export class LeaseCoordinator {
  constructor(
    readonly ttlMs = 60000,
    private readonly now = () => Date.now(),
    private readonly persistence: LeasePersistence = new MemoryLeasePersistence(),
  ) {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < 1)
      throw new Error("environment.lease_ttl_invalid");
  }
  acquire(key: LeaseKey): LeaseView {
    return this.persistence.transaction(() => {
      this.persistence.assertCanAcquire(key);
      const old = this.persistence.get(key);
      if (old && old.state === "held" && old.expiresAt > this.now())
        return this.view(old);
      const row: LeaseRecord = {
        key,
        generation: (BigInt(old?.generation ?? "0") + 1n).toString(),
        renewalSeq: "0",
        expiresAt: this.now() + this.ttlMs,
        state: "held",
      };
      this.persistence.put(row);
      return this.view(row);
    });
  }
  renew(key: LeaseKey, generation: string, seq: string): LeaseView {
    return this.persistence.transaction(() => {
      const row = this.persistence.get(key);
      if (
        !row ||
        row.generation !== generation ||
        row.state !== "held" ||
        row.expiresAt <= this.now()
      )
        throw new Error("environment.lease_expired");
      const n = BigInt(seq),
        current = BigInt(row.renewalSeq);
      if (n < current) throw new Error("environment.lease_stale");
      if (n === current) return this.view(row);
      row.renewalSeq = n.toString();
      row.expiresAt = this.now() + this.ttlMs;
      this.persistence.put(row);
      return this.view(row);
    });
  }
  release(
    key: LeaseKey,
    generation: string,
    seq: string,
  ): LeaseView | undefined {
    return this.persistence.transaction(() => {
      const row = this.persistence.get(key);
      if (!row) return;
      const n = BigInt(seq),
        current = BigInt(row.renewalSeq);
      if (row.generation !== generation)
        throw new Error("environment.lease_stale_generation");
      if (n < current) throw new Error("environment.lease_stale");
      if (row.state === "released") return this.view(row);
      row.renewalSeq = n.toString();
      row.state = "released";
      row.expiresAt = this.now();
      this.persistence.put(row);
      return this.view(row);
    });
  }
  observe(key: LeaseKey): LeaseView | undefined {
    const row = this.persistence.get(key);
    return row ? this.view(row) : undefined;
  }
  active(environmentId?: string) {
    return this.persistence
      .list(environmentId)
      .filter((x) => x.state === "held" && x.expiresAt > this.now())
      .map((x) => this.view(x));
  }
  transaction<T>(action: () => T) {
    return this.persistence.transaction(action);
  }
  prune() {
    return this.persistence.transaction(
      () => this.persistence.prune?.(this.now()) ?? 0,
    );
  }
  private view(row: LeaseRecord): LeaseView {
    return {
      key: row.key,
      revision: { generation: row.generation, renewalSeq: row.renewalSeq },
      state:
        row.state === "held" && row.expiresAt <= this.now()
          ? "expired"
          : row.state,
      remainingMs: Math.max(0, row.expiresAt - this.now()),
    };
  }
}
