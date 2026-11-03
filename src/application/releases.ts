import { execFile } from "node:child_process";
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  chmod,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import type { EnvironmentId } from "../contracts/common.js";

const execFileAsync = promisify(execFile);
const root = process.cwd();
const releaseTool = join(root, "scripts", "executor-release.mjs");
const defaultReleaseCatalog = join(root, ".build", "executor", "releases");

export interface PrepareManagedExecutorOptions {
  stateDirectory: string;
  environmentId: EnvironmentId | string;
  sourceArtifact?: string;
  releaseCatalog?: string;
}

export interface PreparedManagedExecutor {
  agentPath: string;
  updateCommand: string[];
  versionCommand: string[];
  targetVersion: string;
}

/** Installs the selected immutable release without starting the Agent process. */
export async function prepareManagedExecutor(
  options: PrepareManagedExecutorOptions,
): Promise<PreparedManagedExecutor> {
  if (!options.stateDirectory || !options.environmentId)
    throw new Error("application.executor_release_path_required");
  const stateDirectory = resolve(options.stateDirectory);
  const agentDirectory = join(
    stateDirectory,
    "agents",
    safeSegment(options.environmentId),
  );
  const sourceArtifact = resolve(
    options.sourceArtifact ?? join(root, ".build", "executor", "main.mjs"),
  );
  const releaseCatalog = resolve(
    options.releaseCatalog ?? defaultReleaseCatalog,
  );
  const sourceManifest = await inspectExecutorArtifact(sourceArtifact);

  // Keep a custom build artifact discoverable to the updater while preserving immutable versions.
  const catalogArtifact = join(
    releaseCatalog,
    sourceManifest.version,
    "main.mjs",
  );
  try {
    await access(catalogArtifact);
  } catch {
    await mkdir(releaseCatalog, { recursive: true, mode: 0o700 });
    const stage = await mkdtemp(
      join(releaseCatalog, `.stage-${safeSegment(options.environmentId)}-`),
    );
    try {
      await copyFile(sourceArtifact, join(stage, "main.mjs"));
      await chmod(join(stage, "main.mjs"), 0o600);
      await writeFile(
        join(stage, "manifest.json"),
        `${JSON.stringify(sourceManifest, null, 2)}\n`,
        { mode: 0o600 },
      );
      try {
        await rename(stage, dirname(catalogArtifact));
      } catch (error) {
        await access(catalogArtifact).catch(() => {
          throw error;
        });
      }
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }

  const common = [
    process.execPath,
    releaseTool,
    `--directory=${agentDirectory}`,
    `--catalog=${releaseCatalog}`,
  ];
  const current = await installedVersion(agentDirectory).catch(() => undefined);
  if (current !== sourceManifest.version) {
    const operationId = `bootstrap:${sourceManifest.version}`;
    const command = current ? "apply" : "install";
    await execFileAsync(
      process.execPath,
      [...common.slice(1), command, operationId, sourceManifest.version],
      { cwd: root, timeout: 30_000, maxBuffer: 256 * 1024 },
    );
  }

  return {
    agentPath: join(agentDirectory, "current", "main.mjs"),
    updateCommand: common,
    // Environment factory verification uses the live /info handshake; this command is only a CLI fallback.
    versionCommand: [...common, "version"],
    targetVersion: sourceManifest.version,
  };
}

/** Reads and verifies the selected build; publishing its version never installs or restarts an Agent. */
export async function inspectExecutorArtifact(sourceArtifact: string) {
  const sourceManifest = JSON.parse(
    await readFile(join(dirname(sourceArtifact), "manifest.json"), "utf8"),
  ) as {
    format?: string;
    version?: string;
    sha256?: string;
    byteLength?: string;
    artifact?: string;
  };
  const artifactBytes = await readFile(sourceArtifact);
  if (
    sourceManifest.format !== "pico.executor.release" ||
    sourceManifest.artifact !== "main.mjs" ||
    !sourceManifest.version ||
    !/^[0-9A-Za-z.+-]{1,100}$/.test(sourceManifest.version) ||
    !/^[a-f0-9]{64}$/.test(sourceManifest.sha256 ?? "") ||
    String(artifactBytes.length) !== sourceManifest.byteLength ||
    createHash("sha256").update(artifactBytes).digest("hex") !==
      sourceManifest.sha256
  )
    throw new Error("application.executor_release_invalid");

  return sourceManifest as typeof sourceManifest & { version: string };
}

async function installedVersion(
  agentDirectory: string,
): Promise<string | undefined> {
  const currentDirectory = join(agentDirectory, "current");
  const manifest = JSON.parse(
    await readFile(join(currentDirectory, "manifest.json"), "utf8"),
  ) as { version?: string; sha256?: string; byteLength?: string };
  const bytes = await readFile(join(currentDirectory, "main.mjs"));
  if (
    !manifest.version ||
    !manifest.sha256 ||
    String(bytes.length) !== manifest.byteLength ||
    createHash("sha256").update(bytes).digest("hex") !== manifest.sha256
  )
    throw new Error("application.executor_installed_release_invalid");
  return manifest.version;
}

function safeSegment(value: string) {
  const safe = value.replace(/[^a-zA-Z0-9_.-]/g, "_");
  if (!safe || safe === "." || safe === "..")
    throw new Error("application.executor_environment_id_invalid");
  return safe;
}
