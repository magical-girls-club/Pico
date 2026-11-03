import { createHash } from "node:crypto";
import {
  chmod,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { prepareManagedExecutor } from "../../src/application/releases.js";

const execFileAsync = promisify(execFile);
const root = process.cwd();
const releaseCli = join(root, "scripts", "executor-release.mjs");

it("builds a source-hashed versioned Agent artifact and matching current manifest", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pico-release-build-"));
  try {
    await execFileAsync(
      process.execPath,
      [join(root, "scripts", "build-executor-release.mjs")],
      {
        cwd: root,
        env: { ...process.env, PICO_EXECUTOR_RELEASE_ROOT: directory },
        timeout: 60_000,
      },
    );
    const manifest = JSON.parse(
      await readFile(join(directory, "manifest.json"), "utf8"),
    ) as { version: string; sha256: string; sourceHash: string };
    const bytes = await readFile(join(directory, "main.mjs"));
    expect(manifest.version).toMatch(/^0\.3\.0-rewrite\+[a-f0-9]{12}$/);
    expect(manifest.sourceHash).toMatch(/^[a-f0-9]{64}$/);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(
      manifest.sha256,
    );
    expect(bytes.toString("utf8")).toContain(manifest.version);
    const releaseManifest = JSON.parse(
      await readFile(
        join(directory, "releases", manifest.version, "manifest.json"),
        "utf8",
      ),
    );
    expect(releaseManifest).toEqual(manifest);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("installs, applies, retries, rolls back, and preserves a verified current release", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pico-release-manager-"));
  const catalog = join(directory, "catalog");
  const state = join(directory, "state");
  try {
    await makeRelease(
      catalog,
      "1.0.0+aaaa",
      'process.stdout.write("1.0.0+aaaa\\n")',
    );
    await makeRelease(
      catalog,
      "1.0.1+bbbb",
      'process.stdout.write("1.0.1+bbbb\\n")',
    );
    await makeRelease(
      catalog,
      "1.0.2+cccc",
      'process.stdout.write("tampered\\n")',
      "0".repeat(64),
    );
    await runRelease(state, catalog, "install", "bootstrap:one", "1.0.0+aaaa");
    expect(runReleaseSync(state, catalog, "version").status).toBe(0);
    expect(
      JSON.parse(
        await readFile(join(state, "current", "manifest.json"), "utf8"),
      ).version,
    ).toBe("1.0.0+aaaa");

    await runRelease(state, catalog, "apply", "operation-two", "1.0.1+bbbb");
    expect(await receipt(state, "operation-two")).toMatchObject({
      phase: "succeeded",
      resultingVersion: "1.0.1+bbbb",
    });
    expect(
      JSON.parse(
        await readFile(join(state, "current", "manifest.json"), "utf8"),
      ).version,
    ).toBe("1.0.1+bbbb");
    await runRelease(state, catalog, "apply", "operation-two", "1.0.1+bbbb");
    expect(await receipt(state, "operation-two")).toMatchObject({
      phase: "succeeded",
      resultingVersion: "1.0.1+bbbb",
    });
    await expect(
      runRelease(state, catalog, "apply", "operation-two", "1.0.0+aaaa"),
    ).rejects.toThrow(/operation_conflict/);

    await expect(
      runRelease(state, catalog, "apply", "operation-bad", "1.0.2+cccc"),
    ).rejects.toThrow(/digest_mismatch/);
    expect(
      JSON.parse(
        await readFile(join(state, "current", "manifest.json"), "utf8"),
      ).version,
    ).toBe("1.0.1+bbbb");
    await runRelease(
      state,
      catalog,
      "rollback",
      "operation-rollback",
      "1.0.0+aaaa",
    );
    expect(
      JSON.parse(
        await readFile(join(state, "current", "manifest.json"), "utf8"),
      ).version,
    ).toBe("1.0.0+aaaa");

    const pointer = JSON.parse(
      await readFile(join(state, "release-pointer.json"), "utf8"),
    );
    expect(pointer.currentVersion).toBe("1.0.0+aaaa");
    expect(pointer.rollbackVersion).toBe("1.0.1+bbbb");
    expect(
      await readFile(join(state, "current", "main.mjs"), "utf8"),
    ).toContain("1.0.0+aaaa");
    await expect(
      readFile(join(state, ".release-owner.lock")),
    ).rejects.toMatchObject({ code: "ENOENT" });

    for (let index = 3; index <= 11; index++) {
      const version = `2.0.${index}+tag`;
      await makeRelease(
        catalog,
        version,
        `process.stdout.write(${JSON.stringify(`${version}\\n`)})`,
      );
      await runRelease(state, catalog, "apply", `operation-${index}`, version);
    }
    const protectedPointer = JSON.parse(
      await readFile(join(state, "release-pointer.json"), "utf8"),
    );
    const installedReleases = await (
      await import("node:fs/promises")
    ).readdir(join(state, "releases"));
    expect(protectedPointer.currentVersion).toBe("2.0.11+tag");
    expect(protectedPointer.rollbackVersion).toBe("2.0.10+tag");
    expect(installedReleases).toContain(protectedPointer.currentVersion);
    expect(installedReleases).toContain(protectedPointer.rollbackVersion);
    expect(installedReleases.length).toBeLessThanOrEqual(8);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it("prepares a host Agent path and installs its source artifact without launching it", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pico-managed-agent-"));
  const source = join(directory, "source");
  const catalog = join(directory, "catalog");
  const state = join(directory, "data");
  try {
    await mkdir(source, { recursive: true });
    const artifact = join(source, "main.mjs");
    const bytes = Buffer.from('process.stdout.write("2.0.0+test\\n");\n');
    await writeFile(artifact, bytes, { mode: 0o600 });
    await writeFile(
      join(source, "manifest.json"),
      JSON.stringify({
        format: "pico.executor.release",
        version: "2.0.0+test",
        artifact: "main.mjs",
        sha256: createHash("sha256").update(bytes).digest("hex"),
        byteLength: String(bytes.length),
      }),
    );
    const prepared = await prepareManagedExecutor({
      stateDirectory: state,
      environmentId: "host-one",
      sourceArtifact: artifact,
      releaseCatalog: catalog,
    });
    expect(prepared.agentPath).toBe(
      join(state, "agents", "host-one", "current", "main.mjs"),
    );
    expect(prepared.updateCommand).toEqual(
      expect.arrayContaining([
        "--directory=" + join(state, "agents", "host-one"),
        "--catalog=" + catalog,
      ]),
    );
    expect(prepared.targetVersion).toBe("2.0.0+test");
    expect(await readFile(prepared.agentPath, "utf8")).toContain("2.0.0+test");
    expect(prepared.updateCommand).toContain(releaseCli);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

async function makeRelease(
  catalog: string,
  version: string,
  source: string,
  overrideDigest?: string,
) {
  const directory = join(catalog, version);
  await mkdir(directory, { recursive: true });
  const bytes = Buffer.from(`${source};\n`);
  await writeFile(join(directory, "main.mjs"), bytes, { mode: 0o600 });
  await writeFile(
    join(directory, "manifest.json"),
    JSON.stringify({
      format: "pico.executor.release",
      version,
      artifact: "main.mjs",
      sha256:
        overrideDigest ?? createHash("sha256").update(bytes).digest("hex"),
      byteLength: String(bytes.length),
    }),
    { mode: 0o600 },
  );
}

async function runRelease(
  directory: string,
  catalog: string,
  action: string,
  operationId?: string,
  version?: string,
) {
  const result = runReleaseSync(
    directory,
    catalog,
    action,
    operationId,
    version,
  );
  if (result.status !== 0)
    throw new Error(
      result.stderr ||
        result.stdout ||
        `executor.release_exit_${result.status}`,
    );
  return { stdout: result.stdout, stderr: result.stderr };
}

function runReleaseSync(
  directory: string,
  catalog: string,
  action: string,
  operationId?: string,
  version?: string,
) {
  const args = [
    releaseCli,
    `--directory=${directory}`,
    `--catalog=${catalog}`,
    action,
  ];
  if (operationId) args.push(operationId);
  if (version) args.push(version);
  return spawnSync(process.execPath, args, {
    timeout: 10_000,
    maxBuffer: 256 * 1024,
    encoding: "utf8",
  });
}

async function receipt(state: string, operationId: string) {
  const name = createHash("sha256").update(operationId).digest("hex");
  return JSON.parse(
    await readFile(join(state, ".operations", `${name}.json`), "utf8"),
  );
}
