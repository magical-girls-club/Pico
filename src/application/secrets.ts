import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Persistence, OwnerRepository } from "../contracts/persistence.js";
import { DomainError } from "../codec/errors.js";
import { SQLitePersistence } from "../persistence/index.js";

interface SecretHead {
  ref: string;
  revision: number;
  revoked: boolean;
  createdAt: number;
  updatedAt: number;
}
interface SecretRevision {
  ref: string;
  revision: number;
  cipher: string;
  createdAt: number;
}
interface SecretPin {
  ref: string;
  revision: number;
  ownerId: string;
  createdAt: number;
}
export interface SecretStoreOptions {
  unprotectedRevisionWindow?: number;
  revisionTtlMs?: number;
  orphanGraceMs?: number;
  maxReferences?: number;
  maxPins?: number;
}

/** Private encrypted credential capability. Its repository is never returned to callers. */
export class SecretStore {
  private readonly key!: Buffer;
  private readonly repo: OwnerRepository;
  private readonly ownedPersistence?: SQLitePersistence;
  private readonly persistence: Persistence;
  private readonly now: () => number;
  private readonly options: Required<SecretStoreOptions>;
  private closed = false;

  constructor(
    path: string,
    persistence?: Persistence,
    options: SecretStoreOptions = {},
  ) {
    const directory = dirname(resolve(path));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    try {
      const keyPath = join(directory, "secret-master.key");
      if (!existsSync(keyPath)) {
        const fd = openSync(keyPath, "wx", 0o600);
        try {
          writeFileSync(fd, randomBytes(32));
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
      }
      chmodSync(keyPath, 0o600);
      this.key = readFileSync(keyPath);
      if (this.key.length !== 32)
        throw new DomainError(
          "internal",
          "secret.key",
          "Invalid secret master key.",
        );
      if (persistence) this.persistence = persistence;
      else {
        this.ownedPersistence = new SQLitePersistence({ path });
        this.persistence = this.ownedPersistence;
      }
      this.repo = this.persistence.owner("secrets");
      this.now = Date.now;
      this.options = {
        unprotectedRevisionWindow: options.unprotectedRevisionWindow ?? 128,
        revisionTtlMs: options.revisionTtlMs ?? 7 * 24 * 60 * 60 * 1000,
        orphanGraceMs: options.orphanGraceMs ?? 24 * 60 * 60 * 1000,
        maxReferences: options.maxReferences ?? 4096,
        maxPins: options.maxPins ?? 8192,
      };
      if (
        !Number.isSafeInteger(this.options.unprotectedRevisionWindow) ||
        this.options.unprotectedRevisionWindow < 1 ||
        !Number.isSafeInteger(this.options.maxReferences) ||
        this.options.maxReferences < 1 ||
        !Number.isSafeInteger(this.options.maxPins) ||
        this.options.maxPins < 1
      )
        throw new DomainError(
          "validation",
          "secret.options",
          "Secret retention limits are invalid.",
        );
    } catch (error) {
      this.key?.fill(0);
      this.ownedPersistence?.close();
      throw error;
    }
  }

  put(key: string, value: string): { ref: string; revision: string } {
    if (!key || key.length > 512)
      throw new DomainError(
        "validation",
        "secret.input",
        "Invalid secret input.",
      );
    const ref = `secret:${createHash("sha256").update(key).digest("hex")}`;
    return this.write(ref, value);
  }

  putIfAbsent(key: string, value: string): { ref: string; revision: string } {
    if (!key || key.length > 512)
      throw new DomainError(
        "validation",
        "secret.input",
        "Invalid secret input.",
      );
    if (!value || Buffer.byteLength(value) > 64 * 1024)
      throw new DomainError(
        "validation",
        "secret.input",
        "Invalid secret input.",
      );
    const ref = `secret:${createHash("sha256").update(key).digest("hex")}`;
    this.ensureOpen();
    return this.persistence.transaction(() => {
      const head = this.getHead(ref);
      if (head && !head.revoked && this.getRevision(ref, head.revision)) {
        this.touchHead(head);
        return { ref, revision: String(head.revision) };
      }
      return this.write(ref, value);
    });
  }

  replace(
    ref: string,
    expectedRevision: string,
    value: string,
  ): { ref: string; revision: string } {
    return this.write(ref, value, expectedRevision);
  }

  retain(ref: string, revision: string, ownerId: string): void {
    this.ensureOpen();
    this.validateRefOwner(ref, ownerId);
    const numericRevision = this.parseRevision(revision);
    this.persistence.transaction(() => {
      const head = this.getHead(ref);
      const row = this.getRevision(ref, numericRevision);
      const key = this.pinKey(ownerId, ref, numericRevision);
      const existingPin = this.repo.get<SecretPin>(key);
      if (!head || !row || (head.revoked && !existingPin))
        throw new DomainError(
          "not_found",
          "secret.revision",
          "Credential revision is unavailable.",
        );
      if (
        !existingPin &&
        this.repo.list<SecretPin>("pin/").length >= this.options.maxPins
      )
        throw new DomainError(
          "quota",
          "secret.pin_capacity",
          "Frozen credential retention capacity is full.",
        );
      if (!existingPin)
        this.repo.put(
          key,
          { ref, revision: numericRevision, ownerId, createdAt: this.now() },
          null,
        );
      this.touchHead(head);
    });
  }

  release(ownerId: string): void {
    this.ensureOpen();
    if (!ownerId || ownerId.length > 512)
      throw new DomainError(
        "validation",
        "secret.owner",
        "Invalid retention owner.",
      );
    this.persistence.transaction(() => {
      const pins = this.repo
        .list<SecretPin>("pin/")
        .filter((row) => row.value.ownerId === ownerId);
      const refs = new Set(pins.map((row) => row.value.ref));
      for (const pin of pins) this.repo.delete(pin.key, pin.revision);
      for (const ref of refs) this.pruneRevisions(ref);
    });
  }

  async resolve(
    ref: string,
    revision?: string,
  ): Promise<{ value: string; revision: string }> {
    this.ensureOpen();
    const head = this.getHead(ref);
    if (!head || (head.revoked && revision === undefined))
      throw new DomainError(
        "forbidden",
        "secret.unavailable",
        "The credential has been removed.",
      );
    const selected =
      revision === undefined ? head.revision : this.parseRevision(revision);
    const row = this.getRevision(ref, selected);
    if (!row || (head.revoked && !this.hasPin(ref, selected)))
      throw new DomainError(
        "not_found",
        "secret.revision",
        "Credential revision is unavailable.",
      );
    try {
      const bytes = Buffer.from(row.cipher, "base64");
      const decipher = createDecipheriv(
        "aes-256-gcm",
        this.key,
        bytes.subarray(0, 12),
      );
      decipher.setAuthTag(bytes.subarray(12, 28));
      decipher.setAAD(Buffer.from(`${ref}:${selected}`));
      const value = Buffer.concat([
        decipher.update(bytes.subarray(28)),
        decipher.final(),
      ]).toString("utf8");
      this.persistence.transaction(() => this.touchHead(head));
      return { value, revision: String(selected) };
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError(
        "internal",
        "secret.integrity",
        "Credential integrity verification failed.",
      );
    }
  }

  /** Revoke current configuration access; frozen pinned revisions remain readable. */
  remove(ref: string): void {
    this.ensureOpen();
    this.persistence.transaction(() => {
      const head = this.getHead(ref);
      if (!head) return;
      if (!this.hasAnyPin(ref)) {
        this.deleteAll(ref);
        return;
      }
      this.repo.put(
        this.headKey(ref),
        { ...head, revoked: true, updatedAt: this.now() },
        this.repo.get<SecretHead>(this.headKey(ref))!.revision,
      );
      this.pruneRevisions(ref);
    });
  }

  /** Sweep staging/orphan references against an explicit set of durable config refs. */
  sweepOrphans(
    referencedRefs: Iterable<string>,
    graceMs = this.options.orphanGraceMs,
  ): number {
    this.ensureOpen();
    const keep = new Set(referencedRefs);
    const cutoff = this.now() - Math.max(0, graceMs);
    return this.persistence.transaction(() => {
      let removed = 0;
      for (const item of this.repo.list<SecretHead>("head/")) {
        const head = item.value;
        this.pruneRevisions(head.ref);
        if (
          keep.has(head.ref) ||
          head.updatedAt > cutoff ||
          this.hasAnyPin(head.ref)
        )
          continue;
        this.deleteAll(head.ref);
        removed++;
      }
      return removed;
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.key.fill(0);
    this.ownedPersistence?.close();
  }

  private write(ref: string, value: string, expectedRevision?: string) {
    this.ensureOpen();
    if (!value || Buffer.byteLength(value) > 64 * 1024)
      throw new DomainError(
        "validation",
        "secret.input",
        "Invalid secret input.",
      );
    return this.persistence.transaction(() => {
      const old = this.getHead(ref);
      if (
        expectedRevision !== undefined &&
        String(old?.revision) !== expectedRevision
      )
        throw new DomainError(
          "conflict",
          "secret.revision_changed",
          "The credential has changed.",
        );
      if (old && !old.revoked) {
        const current = this.getRevision(ref, old.revision);
        if (current && this.decrypt(ref, current) === value) {
          this.touchHead(old);
          return { ref, revision: String(old.revision) };
        }
      }
      if (
        !old &&
        this.repo.list<SecretHead>("head/").length >= this.options.maxReferences
      )
        throw new DomainError(
          "quota",
          "secret.references",
          "Secret reference capacity is full.",
        );
      if (old?.revoked && this.hasAnyPin(ref))
        throw new DomainError(
          "busy",
          "secret.reference_pinned",
          "Credential is still retained by a frozen operation.",
        );

      this.pruneRevisions(ref);
      const priorPins = this.pinnedRevisions(ref);
      const revisionRows = this.revisions(ref);
      const unprotectedCount = revisionRows.filter(
        (row) =>
          row.value.revision !== old?.revision &&
          !priorPins.has(row.value.revision),
      ).length;
      if (unprotectedCount >= this.options.unprotectedRevisionWindow) {
        const now = this.now();
        const expired = revisionRows.filter(
          (row) =>
            row.value.revision !== old?.revision &&
            !priorPins.has(row.value.revision) &&
            row.value.createdAt <= now - this.options.revisionTtlMs,
        );
        for (const row of expired) this.repo.delete(row.key, row.revision);
      }
      const maxProtected = this.options.unprotectedRevisionWindow;
      if (priorPins.size + 1 > maxProtected)
        throw new DomainError(
          "quota",
          "secret.protected_revisions",
          "Active credential revisions are at capacity.",
        );

      const nextRevision = (old?.revision ?? 0) + 1;
      const record: SecretRevision = {
        ref,
        revision: nextRevision,
        cipher: this.encrypt(ref, nextRevision, value),
        createdAt: this.now(),
      };
      this.repo.put(this.revisionKey(ref, nextRevision), record, null);
      const head: SecretHead = {
        ref,
        revision: nextRevision,
        revoked: false,
        createdAt: old?.createdAt ?? this.now(),
        updatedAt: this.now(),
      };
      this.repo.put(
        this.headKey(ref),
        head,
        this.repo.get<SecretHead>(this.headKey(ref))?.revision ?? null,
      );
      this.pruneRevisions(ref);
      return { ref, revision: String(nextRevision) };
    });
  }

  private pruneRevisions(ref: string): void {
    const head = this.getHead(ref);
    if (!head) return;
    const pins = this.pinnedRevisions(ref);
    if (head.revoked && pins.size === 0) {
      this.deleteAll(ref);
      return;
    }
    const rows = this.revisions(ref);
    const historical = rows
      .filter(
        (row) =>
          row.value.revision !== head.revision && !pins.has(row.value.revision),
      )
      .sort((a, b) => b.value.revision - a.value.revision);
    const keep = new Set(
      historical
        .slice(0, this.options.unprotectedRevisionWindow)
        .map((row) => row.value.revision),
    );
    const ttlCutoff = this.now() - this.options.revisionTtlMs;
    for (const row of historical)
      if (!keep.has(row.value.revision) || row.value.createdAt <= ttlCutoff)
        this.repo.delete(row.key, row.revision);
  }

  private revisions(ref: string) {
    return this.repo.list<SecretRevision>(`revision/${this.refKey(ref)}/`);
  }
  private getRevision(ref: string, revision: number) {
    return this.repo.get<SecretRevision>(this.revisionKey(ref, revision))
      ?.value;
  }
  private getHead(ref: string) {
    return this.repo.get<SecretHead>(this.headKey(ref))?.value;
  }
  private touchHead(head: SecretHead) {
    const current = this.repo.get<SecretHead>(this.headKey(head.ref));
    if (!current) return;
    this.repo.put(
      this.headKey(head.ref),
      { ...current.value, updatedAt: this.now() },
      current.revision,
    );
  }
  private pinnedRevisions(ref: string): Set<number> {
    return new Set(
      this.repo
        .list<SecretPin>("pin/")
        .filter((row) => row.value.ref === ref)
        .map((row) => row.value.revision),
    );
  }
  private hasPin(ref: string, revision: number) {
    return this.repo
      .list<SecretPin>("pin/")
      .some((row) => row.value.ref === ref && row.value.revision === revision);
  }
  private hasAnyPin(ref: string) {
    return this.repo
      .list<SecretPin>("pin/")
      .some((row) => row.value.ref === ref);
  }
  private deleteAll(ref: string) {
    for (const row of this.revisions(ref))
      this.repo.delete(row.key, row.revision);
    const head = this.repo.get<SecretHead>(this.headKey(ref));
    if (head) this.repo.delete(this.headKey(ref), head.revision);
  }
  private encrypt(ref: string, revision: number, value: string): string {
    const nonce = randomBytes(12),
      cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    cipher.setAAD(Buffer.from(`${ref}:${revision}`));
    const encrypted = Buffer.concat([
      cipher.update(value, "utf8"),
      cipher.final(),
    ]);
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString(
      "base64",
    );
  }
  private decrypt(ref: string, row: SecretRevision): string {
    const bytes = Buffer.from(row.cipher, "base64"),
      decipher = createDecipheriv(
        "aes-256-gcm",
        this.key,
        bytes.subarray(0, 12),
      );
    decipher.setAuthTag(bytes.subarray(12, 28));
    decipher.setAAD(Buffer.from(`${ref}:${row.revision}`));
    return Buffer.concat([
      decipher.update(bytes.subarray(28)),
      decipher.final(),
    ]).toString("utf8");
  }
  private headKey(ref: string) {
    return `head/${this.refKey(ref)}`;
  }
  private revisionKey(ref: string, revision: number) {
    return `revision/${this.refKey(ref)}/${revision}`;
  }
  private pinKey(ownerId: string, ref: string, revision: number) {
    const ownerKey = createHash("sha256").update(ownerId).digest("hex");
    const revisionKey = createHash("sha256")
      .update(`${ref}:${revision}`)
      .digest("hex");
    return `pin/${ownerKey}/${revisionKey}`;
  }
  private refKey(ref: string) {
    return createHash("sha256").update(ref).digest("hex");
  }
  private parseRevision(revision: string) {
    if (
      !/^\d+$/.test(revision) ||
      !Number.isSafeInteger(Number(revision)) ||
      Number(revision) < 1
    )
      throw new DomainError(
        "validation",
        "secret.revision",
        "Invalid credential revision.",
      );
    return Number(revision);
  }
  private validateRefOwner(ref: string, ownerId: string) {
    if (!/^secret:[0-9a-f]{64}$/.test(ref) || !ownerId || ownerId.length > 512)
      throw new DomainError(
        "validation",
        "secret.owner",
        "Invalid credential retention reference.",
      );
  }
  private ensureOpen() {
    if (this.closed)
      throw new DomainError(
        "unavailable",
        "secret.closed",
        "Secret store is closed.",
      );
  }
}
