import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { SecretStore } from "../../src/application/secrets.js";
import { SQLitePersistence } from "../../src/persistence/index.js";
import { acquireFileOwnerLock } from "../../src/persistence/lock.js";
import {
  backupNewStateRoot,
  readRecoveryIsolation,
  restoreNewStateRoot,
} from "../../src/persistence/offline-recovery.js";
import { ExecutorAgent } from "../../src/executor/agent.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function fixture(root: string) {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const persistence = new SQLitePersistence({
    path: join(root, "runtime.sqlite"),
  });
  const secrets = new SecretStore(join(root, "secrets.sqlite"), persistence);
  const content = persistence.content.put(
    { moduleId: "fixture", entityType: "thread", entityId: "t1" },
    new TextEncoder().encode("durable image bytes"),
    "image/png",
    "fixture-image",
    "strong",
  );
  persistence.owner("fixture").put("content-ref", content, null);
  secrets.put("fixture-key", "encrypted secret fixture");
  persistence.audit.record({
    owner: { moduleId: "fixture", entityType: "thread", entityId: "t1" },
    eventType: "fixture.changed",
    notification: { type: "fixture.changed" },
  });
  persistence.notificationCursor();
  return { persistence, secrets, content };
}

describe("new-format offline backup and isolated restore", () => {
  it("rejects a live owner, then backs up and restores with new authority and journal", async () => {
    const base = mkdtempSync(join(tmpdir(), "pico-offline-recovery-"));
    roots.push(base);
    const source = join(base, "source"),
      backup = join(base, "backup"),
      restored = join(base, "restored");
    const active = fixture(source);
    const oldAuthority = active.persistence.authority;
    expect(() =>
      backupNewStateRoot({ sourceRoot: source, destination: backup }),
    ).toThrow(/owns this state directory/);
    active.secrets.close();
    active.persistence.close();

    const original = new SQLitePersistence({
      path: join(source, "runtime.sqlite"),
    });
    const oldCursor = original.notificationCursor();
    const secretStore = new SecretStore(
      join(source, "secrets.sqlite"),
      original,
    );
    const secretRef = secretStore.put(
      "fixture-key",
      "encrypted secret fixture",
    ).ref;
    secretStore.close();
    original.close();

    const manifest = backupNewStateRoot({
      sourceRoot: source,
      destination: backup,
    });
    expect(manifest.format).toBe("pico.new-state-root.backup.v1");
    expect(
      manifest.entries.some((entry) => entry.path === "secret-master.key"),
    ).toBe(true);
    expect(() =>
      backupNewStateRoot({ sourceRoot: source, destination: backup }),
    ).toThrow("recovery.destination_must_be_new_sibling");

    const receipt = restoreNewStateRoot({
      backupDirectory: backup,
      destinationRoot: restored,
    });
    expect(receipt.phase).toBe("isolated");
    expect(receipt.recoveryEpoch).not.toBe(oldAuthority.recoveryEpoch);
    expect(receipt.journalId).not.toBe(oldCursor.journalId);
    expect(readRecoveryIsolation(restored)).toMatchObject({
      recoveryEpoch: receipt.recoveryEpoch,
      journalId: receipt.journalId,
      backupDigest: receipt.backupDigest,
      phase: "isolated",
    });

    const raw = new DatabaseSync(join(restored, "runtime.sqlite"), {
      readOnly: true,
    });
    expect(
      raw.prepare("SELECT value FROM metadata WHERE key='sequence'").get(),
    ).toEqual({ value: "0" });
    expect(raw.prepare("SELECT COUNT(*) AS n FROM outbox").get()).toEqual({
      n: 0,
    });
    raw.close();
    const restoredStore = new SQLitePersistence({
      path: join(restored, "runtime.sqlite"),
    });
    try {
      expect(restoredStore.authority.installationId).toBe(
        oldAuthority.installationId,
      );
      expect(restoredStore.authority.recoveryEpoch).toBe(receipt.recoveryEpoch);
      expect(restoredStore.notificationCursor()).toEqual({
        journalId: receipt.journalId,
        sequence: "0",
      });
      const ref = restoredStore.owner("fixture").get<any>("content-ref")!.value;
      expect(ref.storeId).toBe(oldAuthority.installationId);
      expect(
        new TextDecoder().decode(
          restoredStore.content.read(ref, {
            moduleId: "fixture",
            entityType: "thread",
            entityId: "t1",
          }),
        ),
      ).toBe("durable image bytes");
      const restoredSecrets = new SecretStore(
        join(restored, "secrets.sqlite"),
        restoredStore,
      );
      try {
        expect((await restoredSecrets.resolve(secretRef))?.value).toBe(
          "encrypted secret fixture",
        );
      } finally {
        restoredSecrets.close();
      }
    } finally {
      restoredStore.close();
    }
    const markerPath = join(restored, ".pico-recovery-required.json");
    const marker = readFileSync(markerPath);
    rmSync(markerPath);
    expect(() => readRecoveryIsolation(restored)).toThrow(
      "recovery.marker_database_mismatch",
    );
    writeFileSync(markerPath, marker, { mode: 0o600 });
    expect(() =>
      restoreNewStateRoot({
        backupDirectory: backup,
        destinationRoot: restored,
      }),
    ).toThrow("recovery.destination_must_be_new");
  });

  it("rejects backups with outward symlinks and detects payload tampering", () => {
    const base = mkdtempSync(join(tmpdir(), "pico-offline-recovery-invalid-"));
    roots.push(base);
    const source = join(base, "source"),
      backup = join(base, "backup"),
      target = join(base, "outside.txt");
    const active = fixture(source);
    active.secrets.close();
    active.persistence.close();
    writeFileSync(target, "outside");
    symlinkSync(target, join(source, "escape"));
    expect(() =>
      backupNewStateRoot({ sourceRoot: source, destination: backup }),
    ).toThrow("recovery.symlink_escapes_root");
    rmSync(join(source, "escape"));
    backupNewStateRoot({ sourceRoot: source, destination: backup });
    writeFileSync(join(backup, "payload", "secret-master.key"), "tampered");
    expect(() =>
      restoreNewStateRoot({
        backupDirectory: backup,
        destinationRoot: join(base, "restored"),
      }),
    ).toThrow("recovery.backup_digest_mismatch");
  });

  it("refuses a live managed Agent owner lock below the data root", () => {
    const base = mkdtempSync(join(tmpdir(), "pico-offline-agent-lock-"));
    roots.push(base);
    const source = join(base, "source"),
      backup = join(base, "backup");
    const active = fixture(source);
    active.secrets.close();
    active.persistence.close();
    const managedAgent = join(source, "agents", "environment-1");
    mkdirSync(managedAgent, { recursive: true });
    const release = acquireFileOwnerLock(
      join(managedAgent, "ledger.sqlite.owner.lock"),
    );
    try {
      expect(() =>
        backupNewStateRoot({ sourceRoot: source, destination: backup }),
      ).toThrow(/owns this state directory/);
    } finally {
      release();
    }
    expect(
      backupNewStateRoot({ sourceRoot: source, destination: backup }).entries,
    ).toBeDefined();
  });

  it("detects a live managed Agent through its actual ledger owner lock", async () => {
    const base = mkdtempSync(join(tmpdir(), "pico-offline-live-agent-"));
    roots.push(base);
    const source = join(base, "source"),
      backup = join(base, "backup");
    const active = fixture(source);
    active.secrets.close();
    active.persistence.close();
    const ledgerPath = join(source, "agents", "environment-1", "ledger.sqlite");
    const agent = new ExecutorAgent({
      ledgerPath,
      workspaceRoot: source,
      filesystemMode: "host",
    });
    await agent.ready;
    try {
      expect(() =>
        backupNewStateRoot({ sourceRoot: source, destination: backup }),
      ).toThrow(/owns this state directory/);
    } finally {
      await agent.close();
    }
    expect(
      backupNewStateRoot({ sourceRoot: source, destination: backup }).entries,
    ).toBeDefined();
  });

  it("preserves safe in-root symlinks and reports their hashes in the manifest", () => {
    const base = mkdtempSync(join(tmpdir(), "pico-offline-recovery-link-"));
    roots.push(base);
    const source = join(base, "source"),
      backup = join(base, "backup"),
      restored = join(base, "restored");
    const active = fixture(source);
    active.secrets.close();
    active.persistence.close();
    mkdirSync(join(source, "agents", "env", "releases", "v1"), {
      recursive: true,
    });
    writeFileSync(
      join(source, "agents", "env", "releases", "v1", "agent.mjs"),
      "release",
    );
    symlinkSync("releases/v1", join(source, "agents", "env", "current"));
    const manifest = backupNewStateRoot({
      sourceRoot: source,
      destination: backup,
    });
    expect(manifest.entries).toContainEqual(
      expect.objectContaining({
        path: "agents/env/current",
        kind: "symlink",
        target: "releases/v1",
      }),
    );
    restoreNewStateRoot({ backupDirectory: backup, destinationRoot: restored });
    expect(
      readFileSync(
        join(restored, "agents", "env", "current", "agent.mjs"),
        "utf8",
      ),
    ).toBe("release");
  });
});
