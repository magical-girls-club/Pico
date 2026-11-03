import { DatabaseSync } from "node:sqlite";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  opendirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Dir } from "node:fs";
import { tmpdir } from "node:os";
import type {
  ContentRef,
  JsonObject,
  JsonValue,
  Notification,
  NotificationCursor,
  OwnerRef,
  Revision,
  StateAuthorityRef,
} from "../contracts/common.js";
import type {
  AuditInput,
  ContentPort,
  OwnerRepository,
  Persistence,
  Versioned,
} from "../contracts/persistence.js";
import { canonicalJson, cloneJson, parseJson } from "../codec/json.js";
import { counter, newId } from "../codec/id.js";
import { sha256 } from "../codec/digest.js";
import { DomainError } from "../codec/errors.js";
import { acquireFileOwnerLock } from "./lock.js";

export interface PersistenceOptions {
  path: string;
  contentDirectory?: string;
  clock?: () => number;
  outboxMaxBytes?: number;
  outboxMaxEvents?: number;
  auditMaxBytes?: number;
  auditTtlMs?: number;
  notificationMaxBytes?: number;
  notificationMaxEvents?: number;
  notificationTtlMs?: number;
  softContentTtlMs?: number;
  orphanContentGraceMs?: number;
}
type Row = Record<string, unknown>;
const ownerKey = (owner: OwnerRef) => canonicalJson(owner);
function requiredString(value: unknown): string {
  if (typeof value !== "string")
    throw new DomainError("internal", "store.row", "Invalid stored state.");
  return value;
}
function safe(value: unknown, depth = 0): JsonValue {
  if (depth > 10) return "[depth limited]";
  if (value === null || typeof value === "boolean" || typeof value === "number")
    return value;
  if (typeof value === "string")
    return value
      .slice(0, 16_384)
      .replace(/\bBearer\s+[^\s"']+/gi, "Bearer [redacted]");
  if (Array.isArray(value))
    return value.slice(0, 100).map((v) => safe(v, depth + 1));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .slice(0, 100)
        .map(([key, v]) => [
          key,
          /authorization|cookie|secret|password|credential|api[_-]?key|(?:^|_)token(?:$|_)/i.test(
            key,
          )
            ? "[redacted]"
            : safe(v, depth + 1),
        ]),
    );
  return null;
}

export class SQLitePersistence implements Persistence {
  readonly authority: StateAuthorityRef;
  readonly audit: { record(input: AuditInput): string };
  readonly content: ContentPort;
  private readonly db: DatabaseSync;
  private readonly root: string;
  private readonly clock: () => number;
  private readonly options: PersistenceOptions;
  private readonly unlock: () => void;
  private readonly listeners = new Set<(event: Notification) => void>();
  private depth = 0;
  private exporting = false;
  private closed = false;
  private stagedEvents: Notification[][] = [];
  private sweepDirectory: Dir | undefined;

  constructor(
    input: PersistenceOptions | string = {
      path: ".pico-rewrite/runtime.sqlite",
    },
  ) {
    this.options = typeof input === "string" ? { path: input } : input;
    this.clock = this.options.clock ?? Date.now;
    const memory = this.options.path === ":memory:";
    if (!memory)
      mkdirSync(dirname(resolve(this.options.path)), {
        recursive: true,
        mode: 0o700,
      });
    this.root = resolve(
      this.options.contentDirectory ??
        (memory
          ? mkdtempSync(join(tmpdir(), "pico-content-"))
          : join(dirname(resolve(this.options.path)), "content")),
    );
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    this.unlock = memory
      ? () => undefined
      : acquireFileOwnerLock(`${resolve(this.options.path)}.owner.lock`);
    this.db = new DatabaseSync(this.options.path);
    try {
      if (
        this.db
          .prepare(
            "SELECT name FROM sqlite_master WHERE name='canonical_records'",
          )
          .get()
      )
        throw new DomainError(
          "unsupported",
          "store.legacy",
          "Legacy state is unsupported. Select a new data directory.",
        );
      this.db.exec(
        "PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;",
      );
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS metadata(key TEXT PRIMARY KEY,value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS entities(namespace TEXT NOT NULL,key TEXT NOT NULL,revision TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(namespace,key));
        CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY,sequence TEXT,payload TEXT NOT NULL,bytes INTEGER NOT NULL,created INTEGER NOT NULL,usage_class TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS audit_events(id TEXT PRIMARY KEY,payload TEXT NOT NULL,bytes INTEGER NOT NULL,created INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS notifications(id TEXT PRIMARY KEY,sequence TEXT UNIQUE NOT NULL,payload TEXT NOT NULL,bytes INTEGER NOT NULL,created INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS blobs(id TEXT PRIMARY KEY,digest TEXT NOT NULL,mime TEXT NOT NULL,bytes INTEGER NOT NULL,created INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS content_refs(owner TEXT NOT NULL,content_id TEXT NOT NULL,purpose TEXT NOT NULL,strength TEXT NOT NULL,PRIMARY KEY(owner,content_id,purpose));
        CREATE INDEX IF NOT EXISTS refs_content ON content_refs(content_id);
        CREATE INDEX IF NOT EXISTS outbox_created ON outbox(created);
        CREATE INDEX IF NOT EXISTS audit_created ON audit_events(created);
        CREATE INDEX IF NOT EXISTS notifications_created ON notifications(created);
      `);
      this.authority = {
        installationId: this.meta("installation", newId("runtime")),
        recoveryEpoch: this.meta("recovery", newId("recovery")),
      };
      this.meta("journal", newId("journal"));
      this.meta("sequence", "0");
      this.meta("floor", "0");
      if (!memory) chmodSync(this.options.path, 0o600);
    } catch (error) {
      this.db.close();
      this.unlock();
      throw error;
    }
    this.audit = { record: (event) => this.recordAudit(event) };
    this.content = {
      put: (owner, bytes, mediaType, purpose, strength = "strong") =>
        this.putContent(owner, bytes, mediaType, purpose, strength),
      read: (ref, owner) => this.readContent(ref, owner),
      attach: (owner, ref, purpose, strength = "strong") =>
        this.attachContent(owner, ref, purpose, strength),
      release: (owner, ref, purpose) => {
        this.db
          .prepare(
            "DELETE FROM content_refs WHERE owner=? AND content_id=? AND purpose=?",
          )
          .run(ownerKey(owner), ref.contentId, purpose);
      },
    };
    this.flushOutbox();
  }

  private meta(key: string, initial?: string): string {
    const row = this.db
      .prepare("SELECT value FROM metadata WHERE key=?")
      .get(key) as Row | undefined;
    if (row) return requiredString(row.value);
    if (initial === undefined)
      throw new DomainError(
        "internal",
        "store.metadata",
        "Required state metadata is missing.",
      );
    this.db
      .prepare("INSERT INTO metadata(key,value) VALUES(?,?)")
      .run(key, initial);
    return initial;
  }
  private setMeta(key: string, value: string): void {
    this.db.prepare("UPDATE metadata SET value=? WHERE key=?").run(value, key);
  }

  owner(namespace: string): OwnerRepository {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9./:_-]{0,127}$/.test(namespace))
      throw new DomainError(
        "validation",
        "store.namespace",
        "Invalid state namespace.",
      );
    const get = <T>(key: string): Versioned<T> | undefined => {
      const row = this.db
        .prepare(
          "SELECT key,revision,value FROM entities WHERE namespace=? AND key=?",
        )
        .get(namespace, key) as Row | undefined;
      return row
        ? {
            key: requiredString(row.key),
            revision: counter<"revision">(requiredString(row.revision)),
            value: parseJson(requiredString(row.value), {
              maxBytes: 32 * 1024 * 1024,
            }) as T,
          }
        : undefined;
    };
    return {
      namespace,
      get,
      list: <T>(prefix = "") =>
        (
          this.db
            .prepare(
              "SELECT key,revision,value FROM entities WHERE namespace=? AND key LIKE ? ESCAPE '\\' ORDER BY key",
            )
            .all(namespace, `${prefix.replace(/[\\%_]/g, "\\$&")}%`) as Row[]
        ).map((row) => ({
          key: requiredString(row.key),
          revision: counter<"revision">(requiredString(row.revision)),
          value: parseJson(requiredString(row.value), {
            maxBytes: 32 * 1024 * 1024,
          }) as T,
        })),
      put: <T>(key: string, value: T, expectedRevision?: Revision | null) =>
        this.transaction(() => {
          if (!key || key.length > 4096)
            throw new DomainError(
              "validation",
              "store.key",
              "Invalid entity key.",
            );
          const current = get<T>(key);
          if (
            (expectedRevision === null && current) ||
            (expectedRevision !== undefined &&
              expectedRevision !== null &&
              current?.revision !== expectedRevision)
          )
            throw new DomainError(
              "conflict",
              "store.revision",
              "The entity has changed.",
            );
          const revision = counter<"revision">(
            BigInt(current?.revision ?? "0") + 1n,
          );
          const encoded = canonicalJson(value);
          this.db
            .prepare(
              "INSERT INTO entities(namespace,key,revision,value) VALUES(?,?,?,?) ON CONFLICT(namespace,key) DO UPDATE SET revision=excluded.revision,value=excluded.value",
            )
            .run(namespace, key, revision, encoded);
          return { key, revision, value: cloneJson(value) };
        }),
      delete: (key: string, expectedRevision?: Revision) =>
        this.transaction(() => {
          const current = get(key);
          if (!current) return false;
          if (
            expectedRevision !== undefined &&
            current.revision !== expectedRevision
          )
            throw new DomainError(
              "conflict",
              "store.revision",
              "The entity has changed.",
            );
          this.db
            .prepare("DELETE FROM entities WHERE namespace=? AND key=?")
            .run(namespace, key);
          return true;
        }),
      transaction: <T>(action: () => T) => this.transaction(action),
    };
  }

  transaction<T>(action: () => T): T {
    if (this.closed)
      throw new DomainError(
        "unavailable",
        "store.closed",
        "The state store is closed.",
      );
    const level = this.depth;
    this.db.exec(level ? `SAVEPOINT pico_${level}` : "BEGIN IMMEDIATE");
    this.depth++;
    this.stagedEvents.push([]);
    try {
      const result = action();
      if (result && typeof result === "object" && "then" in result)
        throw new DomainError(
          "internal",
          "store.async_transaction",
          "Asynchronous work is not allowed inside a state transaction.",
        );
      this.db.exec(level ? `RELEASE pico_${level}` : "COMMIT");
      const events = this.stagedEvents.pop()!;
      this.depth--;
      if (level)
        this.stagedEvents[this.stagedEvents.length - 1]!.push(...events);
      else {
        for (const event of events)
          queueMicrotask(() => {
            if (!this.closed)
              for (const listener of this.listeners) {
                try {
                  listener(cloneJson(event));
                } catch {
                  /* A failed observer cannot undo a commit. */
                }
              }
          });
        if (!this.exporting) {
          try {
            this.flushOutbox();
          } catch {
            /* Durable outbox stays queued and admission is bounded. */
          }
        }
      }
      return result;
    } catch (error) {
      try {
        this.db.exec(
          level
            ? `ROLLBACK TO pico_${level}; RELEASE pico_${level}`
            : "ROLLBACK",
        );
      } finally {
        this.stagedEvents.pop();
        this.depth--;
      }
      throw error;
    }
  }

  private recordAudit(input: AuditInput): string {
    return this.transaction(() => {
      const payload: JsonObject = {
        eventId: newId("event"),
        owner: input.owner as unknown as JsonObject,
        eventType: input.eventType,
        occurredAt: new Date(this.clock()).toISOString(),
        ...(input.operationId ? { operationId: input.operationId } : {}),
        ...(input.attemptId ? { attemptId: input.attemptId } : {}),
        ...(input.parentOperationId
          ? { parentOperationId: input.parentOperationId }
          : {}),
        ...(input.actor ? { actor: safe(input.actor) } : {}),
        ...(input.inputDigest ? { inputDigest: safe(input.inputDigest) } : {}),
        ...(input.resultDigest
          ? { resultDigest: safe(input.resultDigest) }
          : {}),
        ...(input.summary !== undefined
          ? { summary: safe(input.summary) }
          : {}),
        ...(input.notification !== undefined
          ? {
              notification: safe(input.notification),
              revision: input.revision ?? "0",
            }
          : {}),
      };
      const encoded = canonicalJson(payload),
        bytes = Buffer.byteLength(encoded);
      const usage = input.usageClass ?? "new_work";
      const count = this.db
        .prepare(
          "SELECT COUNT(*) AS n,COALESCE(SUM(bytes),0) AS bytes FROM outbox WHERE usage_class=?",
        )
        .get(usage) as Row;
      const maxBytes =
        usage === "control"
          ? 4 * 1024 * 1024
          : (this.options.outboxMaxBytes ?? 16 * 1024 * 1024);
      const maxEvents =
        usage === "control" ? 1000 : (this.options.outboxMaxEvents ?? 10_000);
      if (
        Number(count.n) >= maxEvents ||
        Number(count.bytes) + bytes > maxBytes
      )
        throw new DomainError(
          "quota",
          "audit.backpressure",
          "Reliable audit capacity is full.",
        );
      const sequence =
        input.notification === undefined
          ? null
          : String(BigInt(this.meta("sequence")) + 1n);
      if (sequence !== null) this.setMeta("sequence", sequence);
      this.db
        .prepare(
          "INSERT INTO outbox(id,sequence,payload,bytes,created,usage_class) VALUES(?,?,?,?,?,?)",
        )
        .run(
          String(payload.eventId),
          sequence,
          encoded,
          bytes,
          this.clock(),
          usage,
        );
      return String(payload.eventId);
    });
  }

  flushOutbox(): void {
    if (this.exporting || this.closed) return;
    this.exporting = true;
    try {
      this.transaction(() => {
        const rows = this.db
          .prepare("SELECT * FROM outbox ORDER BY rowid LIMIT 1000")
          .all() as Row[];
        for (const row of rows) {
          this.db
            .prepare(
              "INSERT OR IGNORE INTO audit_events(id,payload,bytes,created) VALUES(?,?,?,?)",
            )
            .run(
              String(row.id),
              String(row.payload),
              Number(row.bytes),
              Number(row.created),
            );
          if (row.sequence !== null) {
            const payload = parseJson(String(row.payload)) as JsonObject;
            const event: Notification = {
              eventId: String(row.id),
              cursor: {
                journalId: this.meta("journal"),
                sequence: counter<"notification">(String(row.sequence)),
              },
              contract: { name: "pico.web.notifications", major: 1 },
              owner: payload.owner as unknown as OwnerRef,
              entityRevision: counter<"revision">(
                String(payload.revision ?? "0"),
              ),
              change: (payload.notification &&
              typeof payload.notification === "object" &&
              !Array.isArray(payload.notification)
                ? payload.notification
                : { value: payload.notification ?? null }) as JsonObject,
            };
            if (typeof payload.operationId === "string")
              event.operation = {
                owner: event.owner,
                operationId: payload.operationId,
              };
            const text = canonicalJson(event);
            const inserted = this.db
              .prepare(
                "INSERT OR IGNORE INTO notifications(id,sequence,payload,bytes,created) VALUES(?,?,?,?,?)",
              )
              .run(
                event.eventId,
                event.cursor.sequence,
                text,
                Buffer.byteLength(text),
                this.clock(),
              );
            if (inserted.changes)
              this.stagedEvents[this.stagedEvents.length - 1]!.push(event);
          }
          this.db.prepare("DELETE FROM outbox WHERE id=?").run(String(row.id));
        }
        this.reclaimJournal(
          "audit_events",
          this.options.auditMaxBytes ?? 256 * 1024 * 1024,
          this.options.auditTtlMs ?? 7 * 86_400_000,
          100_000,
        );
        this.reclaimJournal(
          "notifications",
          this.options.notificationMaxBytes ?? 16 * 1024 * 1024,
          this.options.notificationTtlMs ?? 900_000,
          this.options.notificationMaxEvents ?? 10_000,
        );
      });
    } finally {
      this.exporting = false;
    }
  }

  private reclaimJournal(
    table: "audit_events" | "notifications",
    maxBytes: number,
    ttlMs: number,
    maxCount: number,
  ): void {
    const total = this.db
      .prepare(
        `SELECT COALESCE(SUM(bytes),0) bytes,COUNT(*) count FROM ${table}`,
      )
      .get() as Row;
    const rows = this.db
      .prepare(
        `SELECT rowid,id,bytes,created${table === "notifications" ? ",sequence" : ""} FROM ${table} ORDER BY rowid LIMIT 256`,
      )
      .all() as Row[];
    let bytes = Number(total.bytes),
      count = Number(total.count);
    for (const row of rows) {
      if (
        Number(row.created) > this.clock() - ttlMs &&
        bytes <= maxBytes &&
        count <= maxCount
      )
        break;
      if (table === "notifications")
        this.setMeta("floor", String(row.sequence));
      this.db.prepare(`DELETE FROM ${table} WHERE id=?`).run(String(row.id));
      bytes -= Number(row.bytes);
      count--;
    }
  }

  notificationCursor(): NotificationCursor {
    return {
      journalId: this.meta("journal"),
      sequence: counter<"notification">(this.meta("sequence")),
    };
  }
  notifications(
    after: NotificationCursor,
    limit = 1000,
  ):
    | { kind: "events"; events: Notification[]; through: NotificationCursor }
    | { kind: "resync_required"; reasonCode: string } {
    this.flushOutbox();
    if (after.journalId !== this.meta("journal"))
      return { kind: "resync_required", reasonCode: "journal_changed" };
    const seq = BigInt(counter(after.sequence));
    if (seq < BigInt(this.meta("floor")))
      return { kind: "resync_required", reasonCode: "window_expired" };
    if (seq > BigInt(this.meta("sequence")))
      return { kind: "resync_required", reasonCode: "cursor_invalid" };
    const rows = this.db
      .prepare(
        "SELECT payload FROM notifications WHERE length(sequence)>? OR (length(sequence)=? AND sequence>?) ORDER BY length(sequence),sequence LIMIT ?",
      )
      .all(
        after.sequence.length,
        after.sequence.length,
        after.sequence,
        Math.min(10_000, Math.max(1, limit)),
      ) as Row[];
    const events = rows.map(
      (row) => parseJson(String(row.payload)) as unknown as Notification,
    );
    return { kind: "events", events, through: events.at(-1)?.cursor ?? after };
  }
  subscribe(listener: (event: Notification) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  auditPage(limit = 100, before?: string): JsonValue[] {
    return (
      this.db
        .prepare(
          "SELECT rowid,payload FROM audit_events WHERE rowid<? ORDER BY rowid DESC LIMIT ?",
        )
        .all(
          before ? Number(before) : Number.MAX_SAFE_INTEGER,
          Math.min(1000, Math.max(1, limit)),
        ) as Row[]
    ).map((row) => ({
      rowId: String(row.rowid),
      ...(parseJson(String(row.payload)) as JsonObject),
    }));
  }
  private putContent(
    owner: OwnerRef,
    bytes: Uint8Array,
    mediaType: string,
    purpose: string,
    strength: "strong" | "soft",
  ): ContentRef {
    if (bytes.byteLength > 32 * 1024 * 1024)
      throw new DomainError(
        "quota",
        "content.limit",
        "Content exceeds the configured payload budget.",
      );
    const digest = sha256(bytes),
      id = digest.value,
      path = join(this.root, id);
    if (!existsSync(path)) {
      const temporary = join(this.root, `${id}.${newId()}.tmp`);
      const fd = openSync(temporary, "wx", 0o600);
      try {
        writeFileSync(fd, bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, path);
      const directory = openSync(this.root, "r");
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    }
    const ref: ContentRef = {
      storeId: this.authority.installationId,
      contentId: id,
      digest,
      mediaType,
      byteLength: counter<"bytes">(bytes.byteLength),
    };
    this.transaction(() => {
      this.db
        .prepare(
          "INSERT OR IGNORE INTO blobs(id,digest,mime,bytes,created) VALUES(?,?,?,?,?)",
        )
        .run(id, digest.value, mediaType, bytes.byteLength, this.clock());
      this.attachContent(owner, ref, purpose, strength);
    });
    return ref;
  }
  private attachContent(
    owner: OwnerRef,
    ref: ContentRef,
    purpose: string,
    strength: "strong" | "soft",
  ): void {
    if (
      ref.storeId !== this.authority.installationId ||
      !/^[a-f0-9]{64}$/.test(ref.contentId)
    )
      throw new DomainError(
        "forbidden",
        "content.store",
        "The content belongs to another store.",
      );
    const row = this.db
      .prepare("SELECT * FROM blobs WHERE id=?")
      .get(ref.contentId) as Row | undefined;
    if (
      !row ||
      row.digest !== ref.digest.value ||
      String(row.bytes) !== ref.byteLength
    )
      throw new DomainError(
        "not_found",
        "content.missing",
        "Content is missing or has a different identity.",
      );
    this.db
      .prepare(
        "INSERT INTO content_refs(owner,content_id,purpose,strength) VALUES(?,?,?,?) ON CONFLICT(owner,content_id,purpose) DO UPDATE SET strength=excluded.strength",
      )
      .run(ownerKey(owner), ref.contentId, purpose, strength);
  }
  private readContent(ref: ContentRef, owner: OwnerRef): Uint8Array {
    if (
      ref.storeId !== this.authority.installationId ||
      !/^[a-f0-9]{64}$/.test(ref.contentId)
    )
      throw new DomainError(
        "forbidden",
        "content.store",
        "The content belongs to another store.",
      );
    if (
      !this.db
        .prepare("SELECT 1 FROM content_refs WHERE owner=? AND content_id=?")
        .get(ownerKey(owner), ref.contentId)
    )
      throw new DomainError(
        "forbidden",
        "content.owner",
        "This owner does not hold a content reference.",
      );
    let bytes: Uint8Array;
    try {
      bytes = readFileSync(join(this.root, ref.contentId));
    } catch {
      throw new DomainError(
        "not_found",
        "content.missing",
        "Content is unavailable.",
      );
    }
    if (
      sha256(bytes).value !== ref.digest.value ||
      String(bytes.byteLength) !== ref.byteLength
    )
      throw new DomainError(
        "internal",
        "content.integrity",
        "Content integrity verification failed.",
      );
    return bytes;
  }
  stats(): {
    entities: number;
    outbox: number;
    auditBytes: number;
    notificationBytes: number;
    references: number;
  } {
    const scalar = (sql: string) =>
      Number((this.db.prepare(sql).get() as Row).n);
    return {
      entities: scalar("SELECT COUNT(*) n FROM entities"),
      outbox: scalar("SELECT COUNT(*) n FROM outbox"),
      auditBytes: scalar("SELECT COALESCE(SUM(bytes),0) n FROM audit_events"),
      notificationBytes: scalar(
        "SELECT COALESCE(SUM(bytes),0) n FROM notifications",
      ),
      references: scalar("SELECT COUNT(*) n FROM content_refs"),
    };
  }
  maintenance(): void {
    this.flushOutbox();
    this.transaction(() => {
      const grace =
        this.clock() - (this.options.orphanContentGraceMs ?? 3_600_000);
      const softCutoff =
        this.clock() - (this.options.softContentTtlMs ?? 86_400_000);
      const candidates = this.db
        .prepare(
          `SELECT b.id,b.created FROM blobs b WHERE b.created<?
        AND NOT EXISTS(SELECT 1 FROM content_refs r WHERE r.content_id=b.id AND r.strength='strong') LIMIT 128`,
        )
        .all(grace) as Row[];
      for (const blob of candidates) {
        const refs = this.db
          .prepare("SELECT 1 FROM content_refs WHERE content_id=? LIMIT 1")
          .get(String(blob.id));
        if (refs && Number(blob.created) > softCutoff) continue;
        // Delete durable references and metadata first. The next pass removes the physical orphan.
        this.db
          .prepare("DELETE FROM content_refs WHERE content_id=?")
          .run(String(blob.id));
        this.db.prepare("DELETE FROM blobs WHERE id=?").run(String(blob.id));
      }
    });
    this.sweepDirectory ??= opendirSync(this.root);
    for (let visited = 0; visited < 256; visited++) {
      const entry = this.sweepDirectory.readSync();
      if (!entry) {
        this.sweepDirectory.closeSync();
        this.sweepDirectory = undefined;
        break;
      }
      const name = entry.name;
      if (!/^[a-f0-9]{64}(?:\.[a-zA-Z0-9_-]+\.tmp)?$/.test(name)) continue;
      if (this.db.prepare("SELECT 1 FROM blobs WHERE id=?").get(name)) continue;
      const path = join(this.root, name);
      try {
        if (
          statSync(path).mtimeMs <
          this.clock() - (this.options.orphanContentGraceMs ?? 3_600_000)
        )
          unlinkSync(path);
      } catch {
        /* Concurrent crash cleanup is retried. */
      }
    }
    this.db.exec(
      "PRAGMA wal_checkpoint(PASSIVE); PRAGMA incremental_vacuum(128);",
    );
  }
  close(): void {
    if (this.closed) return;
    try {
      this.flushOutbox();
    } finally {
      this.closed = true;
      this.listeners.clear();
      this.sweepDirectory?.closeSync();
      this.sweepDirectory = undefined;
      this.db.close();
      this.unlock();
    }
  }
}
export function openPersistence(
  options: PersistenceOptions,
): SQLitePersistence {
  return new SQLitePersistence(options);
}
