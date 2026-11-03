#!/usr/bin/env node
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

const args = process.argv.slice(2);
const flags = Object.fromEntries(
  args
    .filter((value) => value.startsWith("--"))
    .map((value) => {
      const index = value.indexOf("=");
      return index > 0
        ? [value.slice(2, index), value.slice(index + 1)]
        : [value.slice(2), "true"];
    }),
);
const positional = args.filter((value) => !value.startsWith("--"));
const action = positional[0];
const operationId = positional[1];
const requestedVersion = positional[2];
const dataDirectory = resolve(
  process.env.PICO_DATA_DIRECTORY ?? "data/runtime",
);
const directory = resolve(
  flags.directory ?? join(dataDirectory, "agents", "default"),
);
const catalog = resolve(flags.catalog ?? "dist/executor/releases");
const releases = join(directory, "releases");
const operations = join(directory, ".operations");
const pointerPath = join(directory, "release-pointer.json");
if (!["install", "apply", "rollback", "version"].includes(action ?? ""))
  fail("executor.release_action_invalid");

await mkdir(directory, { recursive: true, mode: 0o700 });
await chmod(directory, 0o700);
if (action === "version") {
  const manifest = await currentManifest();
  await new Promise((resolveWrite) =>
    process.stdout.write(`${manifest.version}\n`, resolveWrite),
  );
  process.exit(0);
}
if (!operationId || !requestedVersion) fail("executor.release_intent_required");

const intent = { operationId, action, targetVersion: requestedVersion };
const intentDigest = hash(JSON.stringify(intent));
const lock = await acquireLock(join(directory, ".release-owner.lock"));
try {
  await mkdir(releases, { recursive: true, mode: 0o700 });
  await mkdir(operations, { recursive: true, mode: 0o700 });
  const receiptPath = join(operations, `${hash(operationId)}.json`);
  const previousReceipt = await readJson(receiptPath);
  if (previousReceipt && previousReceipt.intentDigest !== intentDigest)
    fail("executor.release_operation_conflict");
  if (previousReceipt?.phase === "succeeded") {
    const live = await currentManifest();
    if (live.version !== requestedVersion)
      fail("executor.release_receipt_mismatch");
    process.stdout.write(`${JSON.stringify(previousReceipt)}\n`);
  } else {
    await saveJson(receiptPath, {
      ...intent,
      intentDigest,
      phase: "accepted",
      updatedAt: new Date().toISOString(),
    });
    const manifest = await prepareRelease(requestedVersion);
    const pointer = (await readJson(pointerPath)) ?? {
      currentVersion: null,
      rollbackVersion: null,
    };
    if (
      action === "rollback" &&
      pointer.rollbackVersion !== requestedVersion &&
      pointer.currentVersion !== requestedVersion
    )
      fail("executor.release_rollback_not_protected");
    if (
      action === "install" &&
      pointer.currentVersion &&
      pointer.currentVersion !== requestedVersion
    )
      fail("executor.release_already_installed");
    const oldVersion = pointer.currentVersion;
    await switchCurrent(requestedVersion);
    const nextPointer = {
      currentVersion: requestedVersion,
      rollbackVersion:
        oldVersion && oldVersion !== requestedVersion
          ? oldVersion
          : pointer.rollbackVersion,
      updatedAt: new Date().toISOString(),
    };
    await saveJson(pointerPath, nextPointer);
    const receipt = {
      ...intent,
      intentDigest,
      phase: "succeeded",
      previousVersion: oldVersion ?? undefined,
      resultingVersion: manifest.version,
      updatedAt: new Date().toISOString(),
    };
    await saveJson(receiptPath, receipt);
    await pruneReleases(
      new Set(
        [nextPointer.currentVersion, nextPointer.rollbackVersion].filter(
          Boolean,
        ),
      ),
    );
    process.stdout.write(`${JSON.stringify(receipt)}\n`);
  }
} catch (error) {
  if (operationId) {
    const receiptPath = join(operations, `${hash(operationId)}.json`);
    const receipt = await readJson(receiptPath);
    if (receipt && receipt.phase !== "succeeded")
      await saveJson(receiptPath, {
        ...receipt,
        phase: "failed",
        errorCode: safeCode(error),
        updatedAt: new Date().toISOString(),
      }).catch(() => undefined);
  }
  throw error;
} finally {
  await lock.close();
  await rm(join(directory, ".release-owner.lock"), { force: true });
}

async function prepareRelease(version) {
  if (!/^[0-9A-Za-z.+-]{1,100}$/.test(version))
    fail("executor.release_version_invalid");
  const source = join(catalog, version);
  const sourcePath = await realpath(source).catch(() =>
    fail("executor.release_missing"),
  );
  if (!sourcePath.startsWith(`${catalog}${sep}`))
    fail("executor.release_path_invalid");
  const manifest = await readJson(join(sourcePath, "manifest.json"));
  if (
    !manifest ||
    manifest.format !== "pico.executor.release" ||
    manifest.version !== version ||
    manifest.artifact !== "main.mjs" ||
    !/^[a-f0-9]{64}$/.test(manifest.sha256)
  )
    fail("executor.release_manifest_invalid");
  const bytes = await readFile(join(sourcePath, "main.mjs"));
  if (
    String(bytes.length) !== manifest.byteLength ||
    hash(bytes) !== manifest.sha256
  )
    fail("executor.release_digest_mismatch");
  const destination = join(releases, version),
    finalManifest = await readJson(join(destination, "manifest.json"));
  if (finalManifest) {
    if (
      finalManifest.version !== version ||
      finalManifest.sha256 !== manifest.sha256 ||
      hash(await readFile(join(destination, "main.mjs"))) !== manifest.sha256
    )
      fail("executor.installed_release_corrupt");
    return finalManifest;
  }
  const staging = join(
    releases,
    `.stage-${hash(version).slice(0, 12)}-${process.pid}`,
  );
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { mode: 0o700 });
  await writeFile(join(staging, "main.mjs"), bytes, { mode: 0o600 });
  await saveJson(join(staging, "manifest.json"), manifest);
  await fsyncFile(join(staging, "main.mjs"));
  await fsyncFile(join(staging, "manifest.json"));
  await fsyncDirectory(staging);
  await rename(staging, destination);
  await fsyncDirectory(releases);
  return manifest;
}

async function switchCurrent(version) {
  const linkPath = join(directory, "current");
  try {
    const existing = await lstat(linkPath);
    if (!existing.isSymbolicLink())
      fail("executor.current_path_not_managed_link");
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  const staging = join(directory, `.current-${process.pid}-${Date.now()}`);
  await symlink(
    join("releases", version),
    staging,
    process.platform === "win32" ? "junction" : "dir",
  );
  await rename(staging, linkPath);
  await fsyncDirectory(directory);
}

async function currentManifest() {
  const path = join(directory, "current", "manifest.json");
  const manifest = await readJson(path);
  if (
    !manifest ||
    hash(await readFile(join(directory, "current", "main.mjs"))) !==
      manifest.sha256
  )
    fail("executor.current_release_invalid");
  return manifest;
}

async function pruneReleases(protectedVersions) {
  const names = (await readdir(releases, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".stage-"))
    .map((entry) => entry.name);
  const keep = new Set(protectedVersions);
  const stale = names
    .filter((name) => !keep.has(name))
    .sort()
    .reverse();
  for (const name of stale.slice(6))
    await rm(join(releases, name), { recursive: true, force: true });
}

async function acquireLock(path) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const handle = await open(path, "wx", 0o600);
      await handle.writeFile(
        `${JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() })}\n`,
      );
      await handle.sync();
      return handle;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const owner = await readJson(path);
      if (
        owner?.pid &&
        owner.pid !== process.pid &&
        process.platform !== "win32"
      ) {
        try {
          process.kill(owner.pid, 0);
        } catch (probe) {
          if (probe?.code === "ESRCH") {
            await rm(path, { force: true });
            continue;
          }
        }
      }
      fail("executor.release_busy");
    }
  }
  fail("executor.release_busy");
}

async function saveJson(path, value) {
  const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  await fsyncFile(temp);
  await rename(temp, path);
  await chmod(path, 0o600);
  await fsyncDirectory(dirname(path));
}
async function readJson(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}
async function fsyncFile(path) {
  const file = await open(path, "r");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}
async function fsyncDirectory(path) {
  try {
    const file = await open(path, "r");
    try {
      await file.sync();
    } finally {
      await file.close();
    }
  } catch {
    /* Directory sync is unsupported on some platforms. */
  }
}
function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}
function safeCode(error) {
  return String(error?.message ?? "executor.release_failed")
    .split(":")[0]
    .slice(0, 100);
}
function fail(code) {
  throw new Error(code);
}
