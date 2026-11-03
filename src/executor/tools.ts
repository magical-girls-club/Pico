import {
  readdir,
  realpath,
  lstat,
  readFile,
  stat,
  writeFile,
  mkdir,
  unlink,
  open,
} from "node:fs/promises";
import {
  resolve,
  relative,
  isAbsolute,
  join,
  dirname,
  basename,
} from "node:path";
import { spawn } from "node:child_process";
import { Worker } from "node:worker_threads";
import type { JsonObject } from "../contracts/common.js";
import type { ToolOutcome } from "../contracts/tool.js";
import type { ToolContext, ToolDefinition } from "./contracts.js";

function argString(a: JsonObject, k: string, required = true): string {
  const v = a[k];
  if (typeof v !== "string" || (required && !v))
    throw new Error(`executor.invalid_${k}`);
  return v;
}
async function readBounded(path: string, max: number) {
  const h = await open(path, "r");
  try {
    const buffer = Buffer.alloc(max + 1),
      { bytesRead } = await h.read(buffer, 0, max + 1, 0);
    if (bytesRead > max) throw new Error("executor.file_too_large");
    return buffer.subarray(0, bytesRead);
  } finally {
    await h.close();
  }
}
async function safePath(ctx: ToolContext, input: string, scoped = true) {
  if (input.includes("\0")) throw new Error("executor.invalid_path");
  const root = await realpath(ctx.workspace.location.rootPath);
  const candidate = resolve(ctx.cwd, input);
  const within = (base: string, target: string) => {
    const rel = relative(base, target);
    return (
      !isAbsolute(rel) &&
      rel !== ".." &&
      !rel.startsWith(process.platform === "win32" ? "..\\" : "../")
    );
  };
  if (scoped && !within(root, candidate))
    throw new Error("executor.path_escape");
  // Resolve the nearest existing ancestor, including when several new directories will be created.
  // Checking only the immediate parent lets a symlink above a missing parent escape the workspace.
  let ancestor = candidate;
  const missing: string[] = [];
  for (;;) {
    try {
      const target = resolve(await realpath(ancestor), ...missing);
      if (scoped && !within(root, target))
        throw new Error("executor.symlink_escape");
      return target;
    } catch (error) {
      if (!(
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "ENOENT"
      ))
        throw error;
      // A dangling symlink is an existing unsafe path, not a new directory.
      const entry = await lstat(ancestor).catch(() => undefined);
      if (entry?.isSymbolicLink()) throw new Error("executor.symlink_escape");
      const parent = dirname(ancestor);
      if (parent === ancestor) throw error;
      missing.unshift(basename(ancestor));
      ancestor = parent;
    }
  }
}
async function applyUnifiedPatch(
  ctx: ToolContext,
  text: string,
  changed: string[],
): Promise<void> {
  const lines = text.split(/\r?\n/);
  let i = 0;
  while (i < lines.length) {
    if (!lines[i]!.startsWith("--- ")) {
      i++;
      continue;
    }
    const oldName = lines[i++]!.slice(4).split("\t")[0]!,
      plus = lines[i++];
    if (!plus?.startsWith("+++ "))
      throw new Error("executor.patch_header_invalid");
    const newName = plus.slice(4).split("\t")[0]!,
      raw = newName === "/dev/null" ? oldName : newName,
      relativeName = raw.replace(/^[ab]\//, "");
    const path = await safePath(
      ctx,
      relativeName,
      ctx.workspace.filesystemMode === "scoped",
    );
    if (oldName === "/dev/null") {
      const added: string[] = [];
      while (i < lines.length && !lines[i]!.startsWith("--- ")) {
        const line = lines[i++]!;
        if (line.startsWith("@@")) continue;
        if (line === "\\ No newline at end of file") continue;
        if (!line.startsWith("+"))
          throw new Error("executor.patch_hunk_invalid");
        added.push(line.slice(1));
      }
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, added.join("\n") + "\n", { flag: "wx" });
      changed.push(path);
      continue;
    }
    if (newName === "/dev/null") {
      await unlink(path);
      while (i < lines.length && !lines[i]!.startsWith("--- ")) i++;
      changed.push(path);
      continue;
    }
    const source = (await readFile(path, "utf8")).split("\n");
    if (source.at(-1) === "") source.pop();
    let cursor = 0,
      out: string[] = [];
    while (i < lines.length && !lines[i]!.startsWith("--- ")) {
      const header = lines[i++]!.match(
        /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/,
      );
      if (!header) continue;
      const start = Math.max(0, Number(header[1]) - 1);
      if (start < cursor || start > source.length)
        throw new Error(`executor.patch_context_mismatch:${path}`);
      out.push(...source.slice(cursor, start));
      cursor = start;
      while (
        i < lines.length &&
        !lines[i]!.startsWith("@@ ") &&
        !lines[i]!.startsWith("--- ")
      ) {
        const line = lines[i++]!;
        if (line === "" && i === lines.length) break;
        if (line === "\\ No newline at end of file") continue;
        const prefix = line[0],
          content = line.slice(1);
        if (prefix === " ") {
          if (source[cursor] !== content)
            throw new Error(`executor.patch_context_mismatch:${path}`);
          out.push(content);
          cursor++;
        } else if (prefix === "-") {
          if (source[cursor] !== content)
            throw new Error(`executor.patch_context_mismatch:${path}`);
          cursor++;
        } else if (prefix === "+") out.push(content);
        else throw new Error("executor.patch_hunk_invalid");
      }
    }
    out.push(...source.slice(cursor));
    await writeFile(path, out.join("\n") + "\n");
    changed.push(path);
  }
}
function isolatedSearch(
  pattern: string,
  root: string,
  signal: AbortSignal,
): Promise<{ matches: string; truncated: boolean }> {
  const code = `const {parentPort,workerData}=require('node:worker_threads');const fs=require('node:fs/promises');const path=require('node:path');(async()=>{let re;try{re=new RegExp(workerData.pattern,'g')}catch{throw new Error('executor.invalid_regex')}const matches=[];let truncated=false;const start=Date.now(),skip=new Set(['.git','node_modules','dist','target','.next','.pico']);async function walk(dir,depth){if(depth>18||Date.now()-start>120000||matches.length>=200){truncated=true;return}let es;try{es=await fs.readdir(dir,{withFileTypes:true})}catch{return}for(const e of es){if(skip.has(e.name))continue;const f=path.join(dir,e.name);if(e.isDirectory())await walk(f,depth+1);else if(e.isFile()){try{if((await fs.stat(f)).size>1000000)continue;const handle=await fs.open(f,'r');let raw;try{const buffer=Buffer.alloc(1000001),read=await handle.read(buffer,0,1000001,0);if(read.bytesRead>1000000)continue;raw=new TextDecoder('utf-8').decode(buffer.subarray(0,read.bytesRead))}finally{await handle.close()}const rows=raw.split(/\\r?\\n/);for(let n=0;n<rows.length;n++){const row=rows[n];re.lastIndex=0;if(re.test(row)){matches.push(f+':'+(n+1)+':'+row.slice(0,2000));if(matches.length>=200)break}}}catch{}}if(matches.length>=200||Date.now()-start>120000){truncated=true;break}}}await walk(workerData.root,0);const text=matches.join('\\n');parentPort.postMessage({matches:text.slice(0,30000),truncated:truncated||text.length>30000})})().catch(e=>parentPort.postMessage({error:e.message}))`;
  return new Promise((resolve, reject) => {
    const worker = new Worker(code, {
      eval: true,
      workerData: { pattern, root },
    });
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new Error("executor.search_deadline"));
    }, 120000);
    const abort = () => {
      clearTimeout(timer);
      void worker.terminate();
      reject(new Error("executor.cancelled"));
    };
    signal.addEventListener("abort", abort, { once: true });
    worker.once("message", (value) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      void worker.terminate();
      if (value.error) reject(new Error(value.error));
      else resolve(value);
    });
    worker.once("error", (e) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      reject(e);
    });
  });
}
const success = (value: unknown): ToolOutcome => ({
  status: "completed",
  result: { value: value as any },
  effectCertainty: "observed",
});
export function builtInTools(): ToolDefinition[] {
  return [
    {
      name: "read_file",
      description: "Read bounded UTF-8 text",
      schemaId: "read_file.v1",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string", minLength: 1 } },
        required: ["path"],
        additionalProperties: false,
      },
      run: async (c, a) => {
        const p = await safePath(
          c,
          argString(a, "path"),
          c.workspace.filesystemMode === "scoped",
        );
        const f = await lstat(p);
        if (!f.isFile() || f.size > 240004)
          throw new Error("executor.file_too_large_or_not_file");
        const b = await readBounded(p, 240004);
        if (b.includes(0)) throw new Error("executor.binary_file");
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(b);
        } catch {
          throw new Error("executor.invalid_utf8");
        }
        return success({
          path: p,
          text: text.slice(0, 60000),
          truncated: text.length > 60000,
        });
      },
    },
    {
      name: "read_image",
      description: "Read PNG, JPEG, or WebP up to 4 MiB",
      schemaId: "read_image.v1",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string", minLength: 1 } },
        required: ["path"],
        additionalProperties: false,
      },
      run: async (c, a) => {
        const p = await safePath(
            c,
            argString(a, "path"),
            c.workspace.filesystemMode === "scoped",
          ),
          s = await stat(p);
        if (s.size > 4 * 1024 * 1024)
          throw new Error("executor.image_too_large");
        const b = await readBounded(p, 4 * 1024 * 1024);
        const mime =
          b[0] === 0x89 && b.toString("ascii", 1, 4) === "PNG"
            ? "image/png"
            : b[0] === 0xff && b[1] === 0xd8
              ? "image/jpeg"
              : b.toString("ascii", 0, 4) === "RIFF" &&
                  b.toString("ascii", 8, 12) === "WEBP"
                ? "image/webp"
                : "";
        if (!mime) throw new Error("executor.invalid_image");
        const name = basename(p);
        return success({
          kind: "pico.multimodal-tool-result",
          version: 1,
          text: `Image: ${name}`,
          images: [
            { type: "image", mimeType: mime, name, data: b.toString("base64") },
          ],
        });
      },
    },
    {
      name: "search_files",
      description: "Search workspace files with a bounded regular expression",
      schemaId: "search_files.v1",
      inputSchema: {
        type: "object",
        properties: {
          pattern: { type: "string", minLength: 1 },
          path: { type: "string" },
        },
        required: ["pattern"],
        additionalProperties: false,
      },
      run: async (c, a) => {
        const pattern = argString(a, "pattern"),
          input = typeof a.path === "string" ? a.path : ".",
          root = await safePath(
            c,
            input,
            c.workspace.filesystemMode === "scoped",
          ),
          result = await isolatedSearch(pattern, root, c.signal);
        return success(result);
      },
    },
    {
      name: "apply_patch",
      description: "Apply a strict unified patch",
      schemaId: "apply_patch.v1",
      inputSchema: {
        type: "object",
        properties: { patch: { type: "string", minLength: 1 } },
        required: ["patch"],
        additionalProperties: false,
      },
      run: async (c, a) => {
        const patch = argString(a, "patch"),
          changed: string[] = [];
        try {
          if (patch.startsWith("--- ")) {
            await applyUnifiedPatch(c, patch, changed);
            return success({ changedPaths: changed });
          }
          const lines = patch.split(/\r?\n/);
          let i = 0;
          while (i < lines.length) {
            const header = lines[i]!.match(
              /^\*\*\*( Add| Delete| Update) File: (.+)$/,
            );
            if (!header) {
              i++;
              continue;
            }
            const kind = header[1]!,
              path = await safePath(
                c,
                header[2]!,
                c.workspace.filesystemMode === "scoped",
              );
            i++;
            if (kind === "Add") {
              const out: string[] = [];
              while (i < lines.length && lines[i]!.startsWith("+"))
                out.push(lines[i++]!.slice(1));
              await mkdir(dirname(path), { recursive: true });
              await writeFile(path, out.join("\n") + "\n", { flag: "wx" });
              changed.push(path);
              continue;
            }
            if (kind === "Delete") {
              await unlink(path);
              changed.push(path);
              continue;
            }
            let content = await readFile(path, "utf8");
            while (i < lines.length && !lines[i]!.startsWith("*** ")) {
              if (lines[i]!.startsWith("@@")) {
                i++;
                continue;
              }
              const hunk: string[] = [];
              while (
                i < lines.length &&
                !lines[i]!.startsWith("@@") &&
                !lines[i]!.startsWith("*** ")
              )
                hunk.push(lines[i++]!);
              const old = hunk
                .filter((x) => x.startsWith(" ") || x.startsWith("-"))
                .map((x) => x.slice(1))
                .join("\n");
              const neu = hunk
                .filter((x) => x.startsWith(" ") || x.startsWith("+"))
                .map((x) => x.slice(1))
                .join("\n");
              if (!content.includes(old))
                throw new Error(`executor.patch_context_mismatch:${path}`);
              content = content.replace(old, neu);
            }
            await writeFile(path, content);
            changed.push(path);
          }
          return success({ changedPaths: changed });
        } catch (error) {
          return {
            status: "failed",
            error: {
              category: "validation",
              code: "executor.patch_failed",
              message: error instanceof Error ? error.message : "Patch failed",
            },
            effectCertainty: changed.length ? "partial" : "none",
            ...(changed.length
              ? { partialResult: { value: { changedPaths: changed } } }
              : {}),
          };
        }
      },
    },
    {
      name: "shell",
      description: "Run a bounded shell command",
      schemaId: "shell.v1",
      inputSchema: {
        type: "object",
        properties: {
          command: { type: "string", minLength: 1 },
          timeout_ms: { type: "integer", minimum: 1000, maximum: 600000 },
        },
        required: ["command"],
        additionalProperties: false,
      },
      run: (context, args) =>
        new Promise<ToolOutcome>((done) => {
          const command = argString(args, "command");
          const timeoutMs =
            args.timeout_ms === undefined ? 120000 : Number(args.timeout_ms);
          if (
            !Number.isInteger(timeoutMs) ||
            timeoutMs < 1000 ||
            timeoutMs > 600000
          ) {
            done({
              status: "failed",
              error: {
                category: "validation",
                code: "executor.invalid_timeout",
                message: "timeout_ms must be 1000..600000",
              },
              effectCertainty: "none",
            });
            return;
          }

          const unix = process.platform !== "win32";
          const shellScript =
            'IFS= read -r pico_gate || exit 125; [ "$pico_gate" = go ] || exit 125; exec /bin/sh -c "$1"';
          const windowsScript =
            '$gate = [Console]::In.ReadLine(); if ($gate -cne "go") { exit 125 }; cmd.exe /d /s /c $env:PICO_EXECUTOR_COMMAND';
          const child = spawn(
            unix ? "/bin/sh" : "powershell.exe",
            unix
              ? ["-c", shellScript, "pico-executor", command]
              : [
                  "-NoLogo",
                  "-NoProfile",
                  "-NonInteractive",
                  "-Command",
                  windowsScript,
                  command,
                ],
            {
              cwd: context.cwd,
              detached: unix,
              stdio: ["pipe", "pipe", "pipe"],
              windowsHide: true,
              env: { ...process.env, PICO_EXECUTOR_COMMAND: command },
            },
          );
          let stdout = "";
          let stderr = "";
          let settled = false;
          let commandReleased = false;
          let timedOut = false;
          let registrationError: unknown;
          let registration: Promise<void> = Promise.resolve();
          let runTimer: ReturnType<typeof setTimeout> | undefined;
          let killTimer: ReturnType<typeof setTimeout> | undefined;
          const cap = (previous: string, chunk: string) =>
            `${previous}${chunk}`.slice(-40000);
          const kill = (signal: NodeJS.Signals) => {
            try {
              if (unix && child.pid) process.kill(-child.pid, signal);
              else child.kill(signal);
            } catch {
              /* The child may have exited before the signal was delivered. */
            }
          };
          const abort = () => {
            kill("SIGTERM");
            if (!killTimer) {
              killTimer = setTimeout(() => kill("SIGKILL"), 1000);
              killTimer.unref();
            }
          };
          const clearTimers = () => {
            if (runTimer) clearTimeout(runTimer);
            if (killTimer) clearTimeout(killTimer);
          };

          child.stdout.on("data", (chunk) => {
            stdout = cap(stdout, chunk.toString());
            context.emit("stdout", chunk);
          });
          child.stderr.on("data", (chunk) => {
            stderr = cap(stderr, chunk.toString());
            context.emit("stderr", chunk);
          });
          context.signal.addEventListener("abort", abort, { once: true });
          if (context.signal.aborted) abort();

          child.once("spawn", () => {
            if (!child.pid) {
              registrationError = new Error("executor.process_pid_unavailable");
              child.stdin.end();
              return;
            }
            if (context.signal.aborted) {
              abort();
              child.stdin.end();
              return;
            }
            registration = context
              .registerProcess(child.pid)
              .then(() => {
                if (context.signal.aborted) {
                  abort();
                  child.stdin.end();
                  return;
                }
                commandReleased = true;
                child.stdin.end("go\n");
                runTimer = setTimeout(() => {
                  timedOut = true;
                  abort();
                }, timeoutMs);
              })
              .catch((error) => {
                registrationError = error;
                kill("SIGKILL");
                child.stdin.end();
              });
          });
          child.once("close", (code, signal) => {
            if (settled) return;
            settled = true;
            if (context.signal.aborted || timedOut) kill("SIGKILL");
            clearTimers();
            context.signal.removeEventListener("abort", abort);
            void (async () => {
              await registration.catch(() => {});
              if (registrationError) {
                done({
                  status: "failed",
                  error: {
                    category: "unavailable",
                    code: "executor.process_identity_unavailable",
                    message:
                      "Could not durably register the shell process before execution",
                  },
                  effectCertainty: "none",
                });
                return;
              }
              if (context.signal.aborted || timedOut) {
                done({
                  status: "interrupted",
                  reason: timedOut
                    ? "run_deadline"
                    : String(context.signal.reason ?? "cancelled"),
                  effectCertainty: commandReleased ? "partial" : "none",
                  ...(commandReleased
                    ? {
                        partialResult: {
                          value: { stdout, stderr, exitCode: code },
                        },
                      }
                    : {}),
                });
                return;
              }
              done({
                status: "completed",
                result: { value: { stdout, stderr, exitCode: code, signal } },
                effectCertainty: "observed",
              });
            })();
          });
          child.once("error", (error) => {
            if (settled) return;
            settled = true;
            clearTimers();
            context.signal.removeEventListener("abort", abort);
            done({
              status: "failed",
              error: {
                category: "unavailable",
                code: "executor.shell_spawn",
                message: error.message,
              },
              effectCertainty: "none",
            });
          });
        }),
    },
  ];
}
