import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { isIP } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = fileURLToPath(new URL("../", import.meta.url)).replace(/\/$/, "");
const state = join(root, "data/deploy");
const baseline = join(state, "current.json");
const unit = "pico-runtime-rewrite.service";
const confirm = "confirm-unauthenticated-non-loopback";
const { values } = parseArgs({
  options: {
    plan: { type: "boolean" },
    full: { type: "boolean" },
    checks: { type: "boolean" },
    skipExecutorImageBuild: { type: "boolean" },
    host: { type: "string" },
    port: { type: "string" },
    [confirm]: { type: "boolean" },
  },
});

function command(program, args, options = {}) {
  return execFileSync(program, args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...options,
  });
}

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
const releaseRoot = (release) => join(state, "releases", release.id);
const entry = (release) => join(releaseRoot(release), "dist/server/main.mjs");
const previous = existsSync(baseline) ? readJson(baseline) : undefined;

function workspaceFiles() {
  return command("git", [
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
    "--deduplicate",
  ])
    .split("\0")
    .filter((path) => path && existsSync(join(root, path)))
    .sort();
}

function isSource(path) {
  return /^(src\/|public\/|scripts\/|test\/|Dockerfile\.executor$|[^/]+\.(json|ts|html|mjs|js)$)/.test(
    path,
  );
}

function sources(destination, files = workspaceFiles()) {
  return Object.fromEntries(
    files.filter(isSource).map((path) => {
      const from = join(root, path);
      if (!lstatSync(from).isFile())
        throw new Error(`Source is not a regular file: ${path}`);
      const bytes = readFileSync(from);
      if (destination) {
        const to = join(destination, path);
        mkdirSync(dirname(to), { recursive: true });
        writeFileSync(to, bytes, { mode: lstatSync(from).mode & 0o777 });
      }
      return [path, sha(bytes)];
    }),
  );
}

function target(validateInterface = true) {
  const host = values.host ?? previous?.host ?? "127.0.0.1";
  const rawPort = values.port ?? String(previous?.port ?? 4173);
  const port = Number(rawPort);
  const family = isIP(host);
  const wildcard = host === "0.0.0.0" || host === "::";
  const loopback =
    host === "localhost" ||
    host === "::1" ||
    (family === 4 && host.startsWith("127."));
  if (
    !/^\d+$/.test(rawPort) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    throw new Error("Port must be between 1 and 65535.");
  if (!family && host !== "localhost")
    throw new Error("Use a numeric bind address or localhost.");
  if (
    validateInterface &&
    !wildcard &&
    !loopback &&
    !Object.values(networkInterfaces())
      .flat()
      .some((item) => item.address === host)
  )
    throw new Error(`The host does not own address ${host}.`);
  return { host, port, loopback, wildcard, noToken: Boolean(values[confirm]) };
}

function service() {
  const out = command("systemctl", [
    "--user",
    "show",
    unit,
    "-p",
    "MainPID",
    "-p",
    "ActiveState",
    "-p",
    "LoadState",
    "-p",
    "Transient",
  ]);
  const status = Object.fromEntries(
    out
      .trim()
      .split("\n")
      .map((line) => line.split("=")),
  );
  return { pid: Number(status.MainPID ?? 0), ...status };
}

function verifyOwner(release, status = service()) {
  if (
    !release ||
    !status.pid ||
    status.Transient !== "yes" ||
    status.ActiveState !== "active" ||
    readlinkSync(`/proc/${status.pid}/cwd`) !== root ||
    readFileSync(`/proc/${status.pid}/cmdline`, "utf8").split("\0")[1] !==
      entry(release)
  )
    throw new Error(`Cannot establish ownership of ${unit}.`);
  return status.pid;
}

function listeners(port) {
  return command("ss", ["-H", "-ltnp", "sport", "=", `:${port}`])
    .trim()
    .split("\n")
    .filter(Boolean);
}

function preflight(next, pid) {
  const conflicting = listeners(next.port).filter((row) => {
    if (pid && row.includes(`pid=${pid},`)) return false;
    const address = row
      .trim()
      .split(/\s+/)[3]
      ?.replace(/:\d+$/, "")
      .replace(/^\[|\]$/g, "");
    return (
      !address ||
      next.wildcard ||
      next.host === "localhost" ||
      ["*", "0.0.0.0", "::", next.host].includes(address)
    );
  });
  if (conflicting.length)
    throw new Error(`Port ${next.port} conflicts with another listener.`);
}

function environmentToken(pid) {
  if (!pid) return undefined;
  return readFileSync(`/proc/${pid}/environ`, "utf8")
    .split("\0")
    .find((item) => item.startsWith("PICO_ACCESS_TOKEN="))
    ?.slice("PICO_ACCESS_TOKEN=".length);
}

function tokenFor(next, oldToken) {
  const token = process.env.PICO_ACCESS_TOKEN;
  if (next.noToken) {
    if (token)
      throw new Error(
        "Unset PICO_ACCESS_TOKEN in the invoking shell to confirm unauthenticated mode.",
      );
    return undefined;
  }
  const chosen = token || oldToken;
  if (chosen && Buffer.byteLength(chosen) < 32)
    throw new Error("PICO_ACCESS_TOKEN must contain at least 32 bytes.");
  if (!chosen && !next.loopback)
    throw new Error(
      `Set PICO_ACCESS_TOKEN in the invoking shell or pass --${confirm}.`,
    );
  return chosen;
}

function start(release, token) {
  const env = {
    PICO_HOST: release.host,
    PICO_PORT: String(release.port),
    PICO_DATA_DIRECTORY: release.dataDirectory,
    PICO_RELEASE_DIRECTORY: join(releaseRoot(release), "dist"),
    PICO_DEPLOYMENT_CONTROL: join(state, "control", release.id),
    ...release.config,
  };
  command(
    "systemd-run",
    [
      "--user",
      "--collect",
      `--unit=${unit}`,
      "--service-type=exec",
      `--working-directory=${root}`,
      "--expand-environment=no",
      "--property=Restart=no",
      "--property=KillMode=mixed",
      "--property=SendSIGKILL=no",
      "--property=TimeoutStopSec=60s",
      `--property=UnsetEnvironment=${[
        ...(!token ? ["PICO_ACCESS_TOKEN"] : []),
        ...[
          "PICO_PODMAN_ROOT",
          "PICO_EXECUTOR_IMAGE",
          "PICO_PLUGIN_ASSETS",
        ].filter((key) => !(key in env)),
      ].join(" ")}`,
      ...Object.entries(env).map(([key, value]) => `--setenv=${key}=${value}`),
      ...(token ? ["--setenv=PICO_ACCESS_TOKEN"] : []),
      process.execPath,
      entry(release),
      ...(release.noToken ? [`--${confirm}`] : []),
    ],
    { env: { ...process.env, ...(token ? { PICO_ACCESS_TOKEN: token } : {}) } },
  );
}

function verifyAsset(directory, name, bytes) {
  if (sha(bytes) !== sha(readFileSync(join(directory, name))))
    throw new Error(`Served bytes differ: ${name}`);
}

async function verify(release, token) {
  const host =
    release.host === "0.0.0.0"
      ? "127.0.0.1"
      : release.host === "::"
        ? "::1"
        : release.host;
  const url = `http://${isIP(host) === 6 ? `[${host}]` : host}:${release.port}`;
  let failure;
  for (let attempt = 0; attempt < 30; attempt++) {
    let cookie;
    const get = async (path, options = {}) => {
      const response = await fetch(url + path, {
        signal: AbortSignal.timeout(3000),
        redirect: "error",
        ...options,
        headers: { ...(cookie ? { cookie } : {}), ...options.headers },
      });
      if (!response.ok)
        throw new Error(`${path} returned HTTP ${response.status}`);
      return response;
    };
    try {
      const pid = verifyOwner(release);
      if (!listeners(release.port).some((row) => row.includes(`pid=${pid},`)))
        throw new Error("No listener owned by the service.");
      const auth = await (await get("/api/auth/status")).json();
      if (auth.authRequired !== Boolean(token) || auth.authenticated !== !token)
        throw new Error("Unexpected authentication mode.");
      if (token) {
        const response = await get("/api/auth/session", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token }),
        });
        cookie = response.headers.get("set-cookie")?.split(";")[0];
        if (!cookie) throw new Error("Pico did not create a session.");
      }
      const health = await (await get("/api/health")).json();
      const info = await (await get("/api/info")).json();
      const plugins = await (await get("/api/plugins")).json();
      if (
        health.ok !== true ||
        info.defaultWorkspace !== root ||
        !Array.isArray(plugins.catalog) ||
        !Array.isArray(plugins.errors) ||
        plugins.errors.length
      )
        throw new Error("Runtime health, workspace or plugin check failed.");
      const directory = join(releaseRoot(release), "dist/client");
      const html = await (await get("/")).text();
      verifyAsset(directory, "index.html", html);
      const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)];
      if (!assets.length) throw new Error("WebUI has no built assets.");
      for (const [, path] of assets)
        verifyAsset(
          directory,
          path.slice(1),
          Buffer.from(await (await get(path)).arrayBuffer()),
        );
      return { pid, url, pluginCount: plugins.catalog.length };
    } catch (error) {
      failure = error;
    } finally {
      if (cookie) await get("/api/auth/session", { method: "DELETE" });
    }
    await sleep(500);
  }
  throw failure;
}

function build(destination) {
  const files = sources(destination);
  const npmEnv = { ...process.env };
  delete npmEnv.PICO_ACCESS_TOKEN;
  delete npmEnv.PICO_EXECUTOR_RELEASE_ROOT;
  const npm = (args) =>
    command("npm", args, { cwd: destination, env: npmEnv, stdio: "inherit" });
  const lock = readJson(join(destination, "package-lock.json")).packages;
  const installedPath = join(root, "node_modules/.package-lock.json");
  const installed = existsSync(installedPath)
    ? readJson(installedPath).packages
    : {};
  const pkg = readJson(join(destination, "package.json"));
  const direct = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
  if (
    direct.every((name) => installed[`node_modules/${name}`]) &&
    Object.entries(installed).every(
      ([name, item]) =>
        lock[name]?.version === item.version &&
        lock[name]?.integrity === item.integrity &&
        existsSync(join(root, name, "package.json")),
    )
  ) {
    cpSync(join(root, "node_modules"), join(destination, "node_modules"), {
      recursive: true,
      verbatimSymlinks: true,
      filter: (path) =>
        ![".vitest-cache", ".vite", ".vite-temp", ".cache"].some(
          (cache) => path === join(root, "node_modules", cache),
        ),
    });
  } else {
    npm(["ci", "--prefer-offline"]);
  }
  npm(["run", "build"]);
  return files;
}

function buildExecutorImage(destination, image, podmanRoot) {
  const context = mkdtempSync(join(tmpdir(), "pico-executor-image-"));
  const files = [
    "Dockerfile.executor",
    "dist/executor/releases",
    "dist/executor/main.mjs",
    "dist/executor/manifest.json",
    "scripts/executor-release.mjs",
    "scripts/start-executor-container.sh",
  ];
  try {
    for (const file of files) {
      const from = join(destination, file);
      const to = join(context, file);
      mkdirSync(dirname(to), { recursive: true });
      if (lstatSync(from).isDirectory()) cpSync(from, to, { recursive: true });
      else copyFileSync(from, to);
    }
    command(
      "podman",
      [
        "--root",
        podmanRoot,
        "build",
        "--file",
        join(context, "Dockerfile.executor"),
        "--tag",
        image,
        context,
      ],
      { cwd: root, stdio: "inherit" },
    );
  } finally {
    rmSync(context, { recursive: true, force: true });
  }
}

function verifyExecutorImageExists(image, podmanRoot) {
  try {
    command("podman", ["--root", podmanRoot, "image", "exists", image]);
  } catch {
    throw new Error(
      `Executor image ${image} is not available in Podman's configured storage.`,
    );
  }
}

function publishExecutorCatalog(destination) {
  const from = join(destination, "dist/executor/releases");
  const catalog = join(root, "dist/executor/releases");
  mkdirSync(catalog, { recursive: true });
  for (const version of readdirSync(from)) {
    const source = join(from, version);
    const target = join(catalog, version);
    if (existsSync(target)) {
      const expected = readJson(join(source, "manifest.json"));
      const existing = readJson(join(target, "manifest.json"));
      if (
        existing.version !== expected.version ||
        existing.sourceHash !== expected.sourceHash ||
        existing.sha256 !== expected.sha256 ||
        sha(readFileSync(join(target, "main.mjs"))) !== expected.sha256
      )
        throw new Error(`Executor release collision: ${version}`);
      continue;
    }
    const stage = mkdtempSync(join(catalog, ".deploy-"));
    try {
      cpSync(source, stage, { recursive: true });
      renameSync(stage, target);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  }
}

function keepWebAssets(destination) {
  if (!previous) return;
  const assets = join(releaseRoot(previous), "dist/client/assets");
  const target = join(destination, "dist/client/assets");
  for (const name of readdirSync(assets)) {
    const path = join(target, name);
    if (!existsSync(path)) copyFileSync(join(assets, name), path);
    else if (sha(readFileSync(path)) !== sha(readFileSync(join(assets, name))))
      throw new Error(`Web asset name collision: ${name}`);
  }
}

async function main() {
  if (values.full && values.checks)
    throw new Error("Choose --full or --checks.");
  if (values.plan) {
    const workspace = workspaceFiles();
    const files = sources(undefined, workspace);
    const excluded = workspace.filter(
      (path) =>
        !isSource(path) &&
        !/^(docs\/|README\.md$|LICENSE$|\.gitignore$)/.test(path),
    );
    const old = previous?.files ?? {};
    const changes = [...new Set([...Object.keys(files), ...Object.keys(old)])]
      .sort()
      .filter((path) => files[path] !== old[path])
      .map((path) => ({
        path,
        change: !files[path] ? "removed" : !old[path] ? "added" : "modified",
      }));
    console.log(
      JSON.stringify(
        {
          target: target(false),
          executorImage: values.skipExecutorImageBuild
            ? "use existing image"
            : "build during full deployment",
          previous: previous?.id ?? null,
          changes,
          excluded,
        },
        null,
        2,
      ),
    );
    return;
  }
  if (!values.full && !values.checks)
    throw new Error("Choose --full or --checks.");
  if (values.checks) {
    const stage = mkdtempSync("/tmp/pico-build-");
    try {
      build(stage);
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
    return;
  }

  mkdirSync(state, { recursive: true, mode: 0o700 });
  const lock = join(state, "lock");
  mkdirSync(lock, { mode: 0o700 });
  try {
    // Reload after locking or reject a deployment that planned against stale state.
    if (
      (existsSync(baseline) ? readJson(baseline).id : undefined) !==
      previous?.id
    )
      throw new Error("Deployment state changed. Rerun the command.");
    const next = target();
    const status = service();
    const oldPid = status.pid ? verifyOwner(previous, status) : undefined;
    if (!oldPid && status.LoadState !== "not-found")
      throw new Error(`Existing ${unit} is not a verified running deployment.`);
    const oldToken = environmentToken(oldPid);
    const token = tokenFor(next, oldToken);
    preflight(next, oldPid);
    if (next.noToken)
      console.warn(
        "Pico authentication disabled. Anyone who can reach this listener can control Pico.",
      );
    const dataDirectory = resolve(
      root,
      process.env.PICO_DATA_DIRECTORY ??
        previous?.dataDirectory ??
        "data/runtime",
    );
    if (previous && previous.dataDirectory !== dataDirectory)
      throw new Error(
        "The data directory differs from this installation's deployment record.",
      );
    const config = { ...previous?.config };
    for (const key of [
      "PICO_PODMAN_ROOT",
      "PICO_PLUGIN_ASSETS",
    ])
      if (process.env[key] !== undefined) config[key] = process.env[key];
    const releaseId = randomUUID();
    const podmanRoot =
      config.PICO_PODMAN_ROOT ??
      join(relative(root, dataDirectory) || ".", "podman");
    config.PICO_PODMAN_ROOT = podmanRoot;
    const executorImage = values.skipExecutorImageBuild
      ? (process.env.PICO_EXECUTOR_IMAGE ?? config.PICO_EXECUTOR_IMAGE)
      : (process.env.PICO_EXECUTOR_IMAGE ??
        `pico-executor:deploy-${releaseId}`);
    if (!executorImage)
      throw new Error(
        "Set PICO_EXECUTOR_IMAGE when using --skip-executor-image-build.",
      );
    config.PICO_EXECUTOR_IMAGE = executorImage;
    const release = {
      ...next,
      config,
      dataDirectory,
      id: releaseId,
      executorImageMode: values.skipExecutorImageBuild ? "external" : "built",
    };
    const releases = join(state, "releases");
    mkdirSync(releases, { recursive: true, mode: 0o700 });
    const stage = mkdtempSync(join(releases, ".build-"));
    try {
      release.files = build(stage);
      keepWebAssets(stage);
      publishExecutorCatalog(stage);
      if (values.skipExecutorImageBuild)
        verifyExecutorImageExists(executorImage, podmanRoot);
      else buildExecutorImage(stage, executorImage, podmanRoot);
      renameSync(stage, releaseRoot(release));
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
    preflight(next, oldPid);
    if (oldPid) await stopForDeployment(previous, oldPid);
    try {
      mkdirSync(join(state, "control", release.id), {
        recursive: true,
        mode: 0o700,
      });
      start(release, token);
      const result = await verify(release, token);
      const pending = join(state, `current-${release.id}.json`);
      writeFileSync(pending, JSON.stringify(release, null, 2) + "\n", {
        mode: 0o600,
      });
      renameSync(pending, baseline);
      console.log(
        JSON.stringify({
          ...result,
          unit,
          release: release.id,
          authRequired: Boolean(token),
        }),
      );
    } catch (error) {
      const failed = service();
      if (failed.pid) {
        verifyOwner(release, failed);
        command("systemctl", ["--user", "stop", unit]);
      }
      if (oldPid) {
        start(previous, oldToken);
        await verify(previous, oldToken);
        console.error("Restored and verified previous release.");
      }
      throw error;
    }
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

async function stopForDeployment(release, expectedPid) {
  if (verifyOwner(release) !== expectedPid)
    throw new Error("Runtime changed during the build.");
  const directory = join(state, "control", release.id);
  const request = join(directory, "drain");
  const ready = join(directory, "ready");
  const statusPath = join(directory, "status.json");
  const nonce = randomUUID();
  const temporary = join(directory, `request-${nonce}`);
  let stableIngressOnly = 0;
  writeFileSync(
    temporary,
    JSON.stringify({ nonce, expiresAt: Date.now() + 90_000 }),
    { mode: 0o600 },
  );
  renameSync(temporary, request);
  try {
    for (let attempt = 0; attempt < 120; attempt++) {
      if (existsSync(ready) && readFileSync(ready, "utf8") === nonce) {
        if (verifyOwner(release) !== expectedPid)
          throw new Error("Runtime changed while draining.");
        command("systemctl", ["--user", "stop", unit]);
        return;
      }
      let status;
      try {
        status = existsSync(statusPath) ? readJson(statusPath) : undefined;
      } catch {
        status = undefined;
      }
      const onlyIngressBlockers =
        status?.nonce === nonce &&
        status.requests === 0 &&
        status.presence === 0 &&
        Array.isArray(status.blockers) &&
        status.blockers.length > 0 &&
        status.blockers.every(
          (blocker) =>
            typeof blocker === "string" && blocker.endsWith("_ingress_enabled"),
        );
      // Compatibility for older Runtimes that left draining disabled while an
      // ingress blocker was present. Wait for all runtime/maintenance blockers
      // to clear and remain clear before stopping the old process.
      stableIngressOnly = onlyIngressBlockers ? stableIngressOnly + 1 : 0;
      if (stableIngressOnly >= 3) {
        if (verifyOwner(release) !== expectedPid)
          throw new Error("Runtime changed while draining.");
        command("systemctl", ["--user", "stop", unit]);
        return;
      }
      await sleep(500);
    }
    let status;
    try {
      status = existsSync(statusPath) ? readJson(statusPath) : undefined;
    } catch {
      status = undefined;
    }
    const details =
      status?.nonce === nonce
        ? ` In-flight HTTP: ${status.requests}, presence: ${status.presence}. ${status.blockers.join(", ")}`
        : "";
    throw new Error(`Runtime did not confirm that it had drained.${details}`);
  } finally {
    rmSync(request, { force: true });
  }
}

try {
  await main();
} catch (error) {
  console.error(`Pico deploy: ${error.message}`);
  process.exitCode = 1;
}
