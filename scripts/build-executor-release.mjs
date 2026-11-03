#!/usr/bin/env node
import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outputRoot = resolve(
  process.env.PICO_EXECUTOR_RELEASE_ROOT ?? join(root, ".build", "executor"),
);
const releaseRoot = join(outputRoot, "releases");
const scratch = join(outputRoot, ".release-build");
const entry = join(root, "src", "executor", "main.ts");
const buildScript = fileURLToPath(import.meta.url);
const baseVersion = JSON.parse(
  await readFile(join(root, "package.json"), "utf8"),
).version;
const hash = createHash("sha256");

await rm(scratch, { recursive: true, force: true });
await mkdir(scratch, { recursive: true, mode: 0o700 });
const inspected = await build({
  entryPoints: [entry],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: join(scratch, "inspect.mjs"),
  metafile: true,
  write: true,
  define: {
    "process.env.PICO_AGENT_VERSION": JSON.stringify("source-hash-pending"),
  },
});
const inputs = new Set(
  Object.keys(inspected.metafile.inputs).map((path) => resolve(root, path)),
);
inputs.add(join(root, "package.json"));
inputs.add(buildScript);
try {
  await readFile(join(root, "package-lock.json"));
  inputs.add(join(root, "package-lock.json"));
} catch {
  /* Lockfiles are optional in source checkouts. */
}
for (const path of [...inputs].sort()) {
  const bytes = await readFile(path);
  hash
    .update(relative(root, path).replaceAll("\\", "/"))
    .update("\0")
    .update(bytes)
    .update("\0");
}
const sourceHash = hash.digest("hex");
const version = `${baseVersion}+${sourceHash.slice(0, 12)}`;
const directory = join(releaseRoot, version);
const temporary = `${directory}.tmp-${process.pid}`;
await rm(temporary, { recursive: true, force: true });
await mkdir(temporary, { recursive: true, mode: 0o700 });
try {
  const built = await build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: join(temporary, "main.mjs"),
    metafile: true,
    write: true,
    define: { "process.env.PICO_AGENT_VERSION": JSON.stringify(version) },
  });
  const bytes = await readFile(join(temporary, "main.mjs"));
  const digest = createHash("sha256").update(bytes).digest("hex");
  const candidateManifest = {
    format: "pico.executor.release",
    version,
    sourceHash,
    artifact: "main.mjs",
    sha256: digest,
    byteLength: String(bytes.length),
    createdAt: new Date().toISOString(),
    inputs: Object.keys(built.metafile.inputs).length,
  };
  let manifest = candidateManifest;
  await writeFile(
    join(temporary, "manifest.json"),
    `${JSON.stringify(candidateManifest, null, 2)}\n`,
    { mode: 0o600 },
  );
  await chmod(join(temporary, "main.mjs"), 0o600);
  await fsyncFile(join(temporary, "main.mjs"));
  await fsyncFile(join(temporary, "manifest.json"));
  await mkdir(releaseRoot, { recursive: true, mode: 0o700 });
  try {
    const existing = await lstat(directory);
    if (!existing.isDirectory())
      throw new Error("executor.release_catalog_path_invalid");
    const installed = JSON.parse(
      await readFile(join(directory, "manifest.json"), "utf8"),
    );
    if (
      installed.sha256 !== candidateManifest.sha256 ||
      installed.sourceHash !== sourceHash ||
      installed.version !== version
    )
      throw new Error("executor.release_version_collision");
    manifest = installed;
    await rm(temporary, { recursive: true, force: true });
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    await rename(temporary, directory);
  }
  const currentStage = join(outputRoot, `.main-${process.pid}.tmp`);
  await copyAndVerify(directory, currentStage, manifest);
  await replaceFile(currentStage, join(outputRoot, "main.mjs"));
  const manifestStage = join(outputRoot, `.manifest-${process.pid}.tmp`);
  await writeFile(manifestStage, `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o600,
  });
  await fsyncFile(manifestStage);
  await replaceFile(manifestStage, join(outputRoot, "manifest.json"));
  await fsyncDirectory(outputRoot);
  process.stdout.write(
    `${JSON.stringify({ version, sourceHash, artifact: relative(root, join(outputRoot, "main.mjs")), manifest: relative(root, join(outputRoot, "manifest.json")) })}\n`,
  );
} catch (error) {
  await rm(temporary, { recursive: true, force: true });
  throw error;
} finally {
  await rm(scratch, { recursive: true, force: true });
}

async function copyAndVerify(sourceDirectory, destination, manifest) {
  const bytes = await readFile(join(sourceDirectory, "main.mjs"));
  if (createHash("sha256").update(bytes).digest("hex") !== manifest.sha256)
    throw new Error("executor.release_digest_mismatch");
  await writeFile(destination, bytes, { mode: 0o600 });
  await fsyncFile(destination);
}
async function replaceFile(source, destination) {
  await rename(source, destination);
  await chmod(destination, 0o600);
  await fsyncDirectory(dirname(destination));
}
async function fsyncFile(path) {
  const { open } = await import("node:fs/promises");
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
async function fsyncDirectory(path) {
  const { open } = await import("node:fs/promises");
  try {
    const handle = await open(path, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    /* Directory fsync is unavailable on some platforms. */
  }
}
