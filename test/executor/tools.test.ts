import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { builtInTools } from "../../src/executor/tools.js";
const dirs: string[] = [];
afterEach(async () =>
  Promise.all(
    dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  ),
);
async function context(root: string) {
  const cwd = join(root, "workspace");
  await mkdir(cwd);
  return {
    executionId: "e",
    workspace: {
      authority: { executorInstallationId: "x", recoveryEpoch: "y" },
      workspaceId: "w",
      configurationRevision: "1",
      location: { pathFlavor: "posix" as const, rootPath: cwd },
      filesystemMode: "scoped" as const,
      relativeWorkingDirectory: ".",
    },
    cwd,
    signal: new AbortController().signal,
    emit: () => {},
    registerProcess: async () => {},
  };
}
it("applies standard unified hunks with strict context and reads bounded files", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-tools-"));
  dirs.push(root);
  const c = await context(root);
  await writeFile(join(c.cwd, "note.txt"), "alpha\nbeta\n");
  const patch =
    "--- a/note.txt\n+++ b/note.txt\n@@ -1,2 +1,2 @@\n alpha\n-beta\n+gamma\n";
  const result = await builtInTools()
    .find((t) => t.name === "apply_patch")!
    .run(c, { patch });
  expect(result.status).toBe("completed");
  expect(await readFile(join(c.cwd, "note.txt"), "utf8")).toBe(
    "alpha\ngamma\n",
  );
  const read = await builtInTools()
    .find((t) => t.name === "read_file")!
    .run(c, { path: "note.txt" });
  expect(read.status).toBe("completed");
});
it("rejects symlinks escaping a scoped workspace", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-tools-"));
  dirs.push(root);
  const c = await context(root);
  const outside = join(root, "outside.txt");
  await writeFile(outside, "secret");
  await symlink(outside, join(c.cwd, "escape.txt"));
  await expect(
    builtInTools()
      .find((t) => t.name === "read_file")!
      .run(c, { path: "escape.txt" }),
  ).rejects.toThrow("executor.symlink_escape");
});
it("isolates regular expression file search from the Agent event loop", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-tools-"));
  dirs.push(root);
  const c = await context(root);
  await writeFile(join(c.cwd, "find.txt"), "needle here\n");
  const outcome = await builtInTools()
    .find((t) => t.name === "search_files")!
    .run(c, { pattern: "needle" });
  expect(outcome.status).toBe("completed");
});
it("returns read_image as the top-level multimodal tool envelope", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-tools-"));
  dirs.push(root);
  const c = await context(root);
  await writeFile(
    join(c.cwd, "sample.png"),
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]),
  );
  const outcome = await builtInTools()
    .find((t) => t.name === "read_image")!
    .run(c, { path: "sample.png" });
  expect(outcome.status).toBe("completed");
  if (outcome.status === "completed") {
    const result = outcome.result.value as any;
    expect(result.kind).toBe("pico.multimodal-tool-result");
    expect(result.version).toBe(1);
    expect(result.images[0]).toMatchObject({
      type: "image",
      mimeType: "image/png",
      name: "sample.png",
    });
    expect(Buffer.from(result.images[0].data, "base64")).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]),
    );
  }
});

it("rejects patch creation through a symlink above missing parent directories", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-tools-"));
  dirs.push(root);
  const c = await context(root);
  const outside = join(root, "outside");
  await mkdir(outside);
  await symlink(outside, join(c.cwd, "linked"));
  const result = await builtInTools()
    .find((t) => t.name === "apply_patch")!
    .run(c, {
      patch: "*** Add File: linked/new/deep/file.txt\n+must stay inside\n",
    });
  expect(result).toMatchObject({ status: "failed", effectCertainty: "none" });
  await expect(readFile(join(outside, "new/deep/file.txt"))).rejects.toThrow();
});

const shellTool = builtInTools().find((tool) => tool.name === "shell")!;

it("opens the shell gate only after process identity registration", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-shell-gate-"));
  dirs.push(root);
  const c = await context(root);
  let registered = false;
  const command = `printf ran > '${join(c.cwd, "ran.txt")}'`;
  const resultPromise = shellTool.run(
    {
      ...c,
      registerProcess: async () => {
        await new Promise((resolve) => setTimeout(resolve, 80));
        registered = true;
      },
    },
    { command },
  );

  await new Promise((resolve) => setTimeout(resolve, 30));
  await expect(readFile(join(c.cwd, "ran.txt"), "utf8")).rejects.toMatchObject({
    code: "ENOENT",
  });
  const outcome = await resultPromise;
  expect(registered).toBe(true);
  expect(outcome.status).toBe("completed");
  expect(await readFile(join(c.cwd, "ran.txt"), "utf8")).toBe("ran");
});

it("never opens a pending shell gate after cancellation during registration", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-shell-gate-cancel-"));
  dirs.push(root);
  const c = await context(root);
  const controller = new AbortController();
  let releaseRegistration!: () => void;
  const registrationGate = new Promise<void>((resolve) => {
    releaseRegistration = resolve;
  });
  let registrationStarted!: () => void;
  const registrationPending = new Promise<void>((resolve) => {
    registrationStarted = resolve;
  });
  const marker = join(c.cwd, "must-not-run.txt");
  const resultPromise = shellTool.run(
    {
      ...c,
      signal: controller.signal,
      registerProcess: () => {
        registrationStarted();
        return registrationGate;
      },
    },
    { command: `printf bad > '${marker}'` },
  );

  await registrationPending;
  controller.abort("test_cancel");
  releaseRegistration();
  const outcome = await resultPromise;
  expect(outcome).toMatchObject({
    status: "interrupted",
    effectCertainty: "none",
  });
  await expect(readFile(marker, "utf8")).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it("starts repeated gated shell commands without a lost resume race", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-shell-fast-start-"));
  dirs.push(root);
  const c = await context(root);
  for (let index = 0; index < 24; index++) {
    let registered = false;
    const outcome = await shellTool.run(
      {
        ...c,
        registerProcess: async () => {
          await new Promise((resolve) => setTimeout(resolve, index % 3));
          registered = true;
        },
      },
      { command: "printf fast-start-ok" },
    );
    expect(registered).toBe(true);
    expect(outcome).toMatchObject({
      status: "completed",
      result: { value: { stdout: "fast-start-ok" } },
    });
  }
});

it("force kills a TERM-trapping process group before reporting interruption", async () => {
  const root = await mkdtemp(join(tmpdir(), "pico-shell-term-trap-"));
  dirs.push(root);
  const base = await context(root);
  const controller = new AbortController();
  let started!: () => void;
  const commandStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const beganAt = Date.now();
  const resultPromise = shellTool.run(
    {
      ...base,
      signal: controller.signal,
      emit: (_channel, bytes) => {
        if (bytes.toString().includes("ready")) started();
      },
    },
    {
      command:
        "trap 'echo trapped; while :; do sleep 1; done' TERM; echo ready; while :; do sleep 1; done",
    },
  );

  await commandStarted;
  controller.abort("test_cancel");
  const outcome = await resultPromise;
  expect(outcome.status).toBe("interrupted");
  expect(Date.now() - beganAt).toBeGreaterThanOrEqual(800);
  expect(Date.now() - beganAt).toBeLessThan(3000);
});
