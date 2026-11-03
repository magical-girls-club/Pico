import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { canonicalJson } from "../codec/json.js";
import { newId } from "../codec/id.js";
import { acquireFileOwnerLock } from "./lock.js";

const FORMAT = "pico.new-state-root.backup.v1";
const MARKER = ".pico-recovery-required.json";
type Entry = {
  path: string;
  kind: "file" | "directory" | "symlink";
  mode: number;
  sha256?: string;
  target?: string;
};
export interface OfflineBackupManifest {
  format: typeof FORMAT;
  createdAt: string;
  sourceFormat: "pico-rewrite";
  payloadDirectory: "payload";
  entries: Entry[];
  backupDigest: string;
}
export interface RecoveryIsolation {
  format: "pico.recovery-isolation.v1";
  recoveryEpoch: string;
  journalId: string;
  backupDigest: string;
  phase: "isolated";
  createdAt: string;
}
export interface RecoveryReceipt {
  destinationRoot: string;
  recoveryEpoch: string;
  journalId: string;
  backupDigest: string;
  phase: "isolated";
}

function hash(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}
function inside(root: string, path: string) {
  const rel = relative(root, path);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}
function assertNewRoot(root: string) {
  const databasePath = join(root, "runtime.sqlite");
  if (!existsSync(databasePath) || !lstatSync(databasePath).isFile())
    throw new Error("recovery.new_state_root_required");
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const legacy = db
      .prepare("SELECT name FROM sqlite_master WHERE name='canonical_records'")
      .get();
    const tables = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='metadata'",
      )
      .get();
    if (legacy || !tables) throw new Error("recovery.legacy_or_invalid_root");
    const metadata = new Map(
      (
        db.prepare("SELECT key,value FROM metadata").all() as Array<{
          key: string;
          value: string;
        }>
      ).map((item) => [item.key, item.value]),
    );
    if (
      !metadata.get("installation") ||
      !metadata.get("recovery") ||
      !metadata.get("journal")
    )
      throw new Error("recovery.new_state_root_required");
  } finally {
    db.close();
  }
}
function acquireRootLocks(root: string) {
  const unlocks: Array<() => void> = [];
  try {
    const primary = resolve(root, "runtime.sqlite.owner.lock");
    unlocks.push(acquireFileOwnerLock(primary));
    const visit = (directory: string) => {
      for (const name of readdirSync(directory)) {
        if (name === MARKER) continue;
        const path = join(directory, name),
          info = lstatSync(path);
        if (info.isSymbolicLink()) continue;
        if (info.isDirectory()) visit(path);
        else if (
          info.isFile() &&
          name.endsWith(".owner.lock") &&
          resolve(path) !== primary
        )
          unlocks.push(acquireFileOwnerLock(path));
      }
    };
    visit(root);
    return () => {
      for (const unlock of unlocks.reverse()) unlock();
    };
  } catch (error) {
    for (const unlock of unlocks.reverse()) unlock();
    throw error;
  }
}
function safeSymlinkTarget(root: string, path: string) {
  const target = readlinkSync(path);
  if (isAbsolute(target) || !inside(root, resolve(dirname(path), target)))
    throw new Error("recovery.symlink_escapes_root");
  return target;
}
function snapshotTree(
  root: string,
  path = root,
  entries: Entry[] = [],
): Entry[] {
  const children = readdirSync(path).sort();
  for (const name of children) {
    if (path === root && name === MARKER) continue;
    if (name.endsWith(".owner.lock")) continue;
    const child = join(path, name),
      info = lstatSync(child),
      rel = relative(root, child).split(sep).join("/");
    if (info.isSymbolicLink()) {
      const target = safeSymlinkTarget(root, child);
      entries.push({
        path: rel,
        kind: "symlink",
        mode: info.mode & 0o777,
        target,
        sha256: hash(target),
      });
    } else if (info.isDirectory()) {
      entries.push({ path: rel, kind: "directory", mode: info.mode & 0o777 });
      snapshotTree(root, child, entries);
    } else if (info.isFile()) {
      entries.push({
        path: rel,
        kind: "file",
        mode: info.mode & 0o777,
        sha256: hash(readFileSync(child)),
      });
    } else throw new Error("recovery.unsupported_filesystem_entry");
  }
  return entries;
}
function copyTree(source: string, destination: string, entries: Entry[]) {
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  for (const entry of entries) {
    const from = join(source, ...entry.path.split("/")),
      to = join(destination, ...entry.path.split("/"));
    if (!inside(destination, to)) throw new Error("recovery.path_invalid");
    if (entry.kind === "directory")
      mkdirSync(to, { recursive: true, mode: entry.mode });
    else {
      mkdirSync(dirname(to), { recursive: true, mode: 0o700 });
      if (entry.kind === "symlink") symlinkSync(entry.target!, to);
      else {
        copyFileSync(from, to);
        chmodSync(to, entry.mode);
      }
    }
  }
  for (const entry of [...entries].reverse())
    if (entry.kind === "directory")
      chmodSync(join(destination, ...entry.path.split("/")), entry.mode);
}
function manifestPayload(
  manifest: Omit<OfflineBackupManifest, "backupDigest">,
) {
  return hash(canonicalJson(manifest));
}
function validRelativePath(value: string) {
  return (
    !!value &&
    !isAbsolute(value) &&
    !value.split("/").some((part) => !part || part === "." || part === "..") &&
    !value.includes("\\")
  );
}
function validateBackup(backupDirectory: string) {
  const root = resolve(backupDirectory),
    manifestPath = join(root, "manifest.json");
  const rootInfo = lstatSync(root),
    manifestInfo = lstatSync(manifestPath);
  if (
    !rootInfo.isDirectory() ||
    rootInfo.isSymbolicLink() ||
    !manifestInfo.isFile() ||
    manifestInfo.isSymbolicLink()
  )
    throw new Error("recovery.backup_invalid");
  const manifest = JSON.parse(
    readFileSync(manifestPath, "utf8"),
  ) as OfflineBackupManifest;
  const { backupDigest, ...payload } = manifest;
  if (
    manifest.format !== FORMAT ||
    manifest.sourceFormat !== "pico-rewrite" ||
    manifest.payloadDirectory !== "payload" ||
    backupDigest !== manifestPayload(payload)
  )
    throw new Error("recovery.manifest_invalid");
  const payloadRoot = join(root, "payload"),
    payloadInfo = lstatSync(payloadRoot),
    expected = new Map<string, Entry>();
  if (!payloadInfo.isDirectory() || payloadInfo.isSymbolicLink())
    throw new Error("recovery.backup_invalid");
  for (const entry of manifest.entries) {
    if (
      !validRelativePath(entry.path) ||
      expected.has(entry.path) ||
      !["file", "directory", "symlink"].includes(entry.kind) ||
      !Number.isInteger(entry.mode) ||
      entry.mode < 0 ||
      entry.mode > 0o777
    )
      throw new Error("recovery.manifest_invalid");
    expected.set(entry.path, entry);
  }
  const observed = snapshotTree(payloadRoot);
  if (observed.length !== expected.size)
    throw new Error("recovery.backup_contents_mismatch");
  for (const entry of observed) {
    const prior = expected.get(entry.path);
    if (
      !prior ||
      prior.kind !== entry.kind ||
      prior.mode !== entry.mode ||
      prior.sha256 !== entry.sha256 ||
      prior.target !== entry.target
    )
      throw new Error("recovery.backup_digest_mismatch");
  }
  assertNewRoot(payloadRoot);
  return { root, payloadRoot, manifest };
}

/** Snapshot one stopped, new-format Runtime data root as an atomic backup directory. */
export function backupNewStateRoot(input: {
  sourceRoot: string;
  destination: string;
}): OfflineBackupManifest {
  const source = resolve(input.sourceRoot),
    destination = resolve(input.destination);
  if (
    !existsSync(source) ||
    !lstatSync(source).isDirectory() ||
    lstatSync(source).isSymbolicLink()
  )
    throw new Error("recovery.source_invalid");
  if (
    inside(source, destination) ||
    source === destination ||
    existsSync(destination)
  )
    throw new Error("recovery.destination_must_be_new_sibling");
  assertNewRoot(source);
  const unlock = acquireRootLocks(source),
    stage = join(
      dirname(destination),
      `.${destination.split(sep).pop()}.stage-${randomUUID()}`,
    );
  try {
    assertNewRoot(source);
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(join(source, "runtime.sqlite"));
    try {
      const status = db.prepare("PRAGMA integrity_check").get() as {
        integrity_check: string;
      };
      if (status.integrity_check !== "ok")
        throw new Error("recovery.database_integrity_failed");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }
    const entries = snapshotTree(source),
      payloadRoot = join(stage, "payload");
    mkdirSync(stage, { recursive: true, mode: 0o700 });
    copyTree(source, payloadRoot, entries);
    const base = {
      format: FORMAT as typeof FORMAT,
      createdAt: new Date().toISOString(),
      sourceFormat: "pico-rewrite" as const,
      payloadDirectory: "payload" as const,
      entries,
    };
    const manifest: OfflineBackupManifest = {
      ...base,
      backupDigest: manifestPayload(base),
    };
    writeFileSync(
      join(stage, "manifest.json"),
      `${canonicalJson(manifest)}\n`,
      { mode: 0o600, flag: "wx" },
    );
    chmodSync(stage, 0o700);
    renameSync(stage, destination);
    return manifest;
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  } finally {
    unlock();
  }
}

/** Restore only to a new root and isolate it under fresh authority and notification IDs. */
export function restoreNewStateRoot(input: {
  backupDirectory: string;
  destinationRoot: string;
}): RecoveryReceipt {
  const destination = resolve(input.destinationRoot);
  if (existsSync(destination))
    throw new Error("recovery.destination_must_be_new");
  const backup = validateBackup(input.backupDirectory);
  if (inside(backup.root, destination) || backup.root === destination)
    throw new Error("recovery.destination_must_be_new");
  mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
  const stage = join(
    dirname(destination),
    `.${destination.split(sep).pop()}.restore-${randomUUID()}`,
  );
  try {
    copyTree(backup.payloadRoot, stage, backup.manifest.entries);
    const recoveryEpoch = newId("recovery"),
      journalId = newId("journal");
    const isolation: RecoveryIsolation = {
      format: "pico.recovery-isolation.v1",
      recoveryEpoch,
      journalId,
      backupDigest: backup.manifest.backupDigest,
      phase: "isolated",
      createdAt: new Date().toISOString(),
    };
    const db = new DatabaseSync(join(stage, "runtime.sqlite"));
    try {
      db.exec("BEGIN IMMEDIATE");
      db.prepare("UPDATE metadata SET value=? WHERE key='recovery'").run(
        recoveryEpoch,
      );
      db.prepare("UPDATE metadata SET value=? WHERE key='journal'").run(
        journalId,
      );
      db.prepare(
        "UPDATE metadata SET value='0' WHERE key IN ('sequence','floor')",
      ).run();
      db.prepare("DELETE FROM notifications").run();
      db.prepare("DELETE FROM outbox").run();
      db.prepare(
        "INSERT INTO metadata(key,value) VALUES('restore_isolation',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      ).run(canonicalJson(isolation));
      db.exec("COMMIT");
      const integrity = db.prepare("PRAGMA integrity_check").get() as {
        integrity_check: string;
      };
      if (integrity.integrity_check !== "ok")
        throw new Error("recovery.database_integrity_failed");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw error;
    } finally {
      db.close();
    }
    writeFileSync(join(stage, MARKER), `${canonicalJson(isolation)}\n`, {
      mode: 0o600,
      flag: "wx",
    });
    renameSync(stage, destination);
    return {
      destinationRoot: destination,
      recoveryEpoch,
      journalId,
      backupDigest: backup.manifest.backupDigest,
      phase: "isolated",
    };
  } catch (error) {
    rmSync(stage, { recursive: true, force: true });
    throw error;
  }
}

/** Runtime startup must compare this value with the marker and keep either mismatch isolated. */
export function readRecoveryIsolation(
  dataRoot: string,
): RecoveryIsolation | undefined {
  const root = resolve(dataRoot),
    path = join(root, MARKER),
    databasePath = join(root, "runtime.sqlite");
  let marker: RecoveryIsolation | undefined;
  if (existsSync(path)) {
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink())
      throw new Error("recovery.marker_invalid");
    marker = JSON.parse(readFileSync(path, "utf8")) as RecoveryIsolation;
  }
  if (!existsSync(databasePath)) {
    if (marker) throw new Error("recovery.marker_database_mismatch");
    return undefined;
  }
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const row = db
      .prepare("SELECT value FROM metadata WHERE key='restore_isolation'")
      .get() as { value?: string } | undefined;
    if (!row?.value && !marker) return undefined;
    if (
      !row?.value ||
      !marker ||
      canonicalJson(JSON.parse(row.value)) !== canonicalJson(marker) ||
      marker.format !== "pico.recovery-isolation.v1" ||
      marker.phase !== "isolated"
    )
      throw new Error("recovery.marker_database_mismatch");
    return marker;
  } finally {
    db.close();
  }
}
