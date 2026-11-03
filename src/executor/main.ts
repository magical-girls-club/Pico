import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  renameSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ExecutorAgent } from "./agent.js";
import { builtInTools } from "./tools.js";
import { CommandAgentUpdateAdapter } from "./update.js";
import { NodeProcessRunner } from "../environment/lifecycle.js";

const AGENT_VERSION = process.env.PICO_AGENT_VERSION ?? "0.3.0-rewrite";
const flags = Object.fromEntries(
  process.argv
    .slice(2)
    .filter((arg) => arg.startsWith("--"))
    .map((arg) => {
      const i = arg.indexOf("=");
      return i > 0
        ? [arg.slice(2, i), arg.slice(i + 1)]
        : [arg.slice(2), "true"];
    }),
);
if ("version" in flags) {
  await new Promise<void>((resolveWrite) =>
    process.stdout.write(`${AGENT_VERSION}\n`, () => resolveWrite()),
  );
  process.exit(0);
}
const value = (name: string, envName: string, fallback: string) =>
  flags[name] ?? process.env[envName] ?? fallback;
const dataDirectory = resolve(
  process.env.PICO_DATA_DIRECTORY ?? "data/runtime",
);
const agentDataDirectory = join(dataDirectory, "executors", "default");
const ledgerPath = resolve(
  value(
    "ledger",
    "PICO_EXECUTOR_LEDGER",
    join(agentDataDirectory, "executor.sqlite"),
  ),
);
const workspaceRoot = resolve(
  value("workspace-root", "PICO_WORKSPACE_ROOT", process.cwd()),
);
const host = value("host", "PICO_EXECUTOR_HOST", "127.0.0.1");
const port = Number(value("port", "PICO_EXECUTOR_PORT", "8787"));
const logPath = resolve(
  value("log", "PICO_EXECUTOR_LOG", join(agentDataDirectory, "executor.log")),
);
const filesystemMode =
  value("filesystem-mode", "PICO_FILESYSTEM_MODE", "host") === "scoped"
    ? "scoped"
    : "host";
const installationId = value(
  "installation-id",
  "PICO_EXECUTOR_INSTALLATION_ID",
  "",
);
if (!Number.isSafeInteger(port) || port < 0 || port > 65_535)
  throw new Error("executor.invalid_port");
mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
try {
  if (statSync(logPath).size > 2 * 1024 * 1024)
    renameSync(logPath, join(dirname(logPath), "executor.log.1"));
} catch {
  /* log is new */
}
try {
  chmodSync(dirname(logPath), 0o700);
} catch {
  /* platform may not support POSIX modes */
}
function log(text: string) {
  let size = 0;
  try {
    size = statSync(logPath).size;
  } catch {
    /* new log */
  }
  if (size + Buffer.byteLength(text) > 2 * 1024 * 1024) {
    try {
      renameSync(logPath, join(dirname(logPath), "executor.log.1"));
    } catch {
      /* rotate best effort */
    }
  }
  appendFileSync(logPath, text, { mode: 0o600 });
  try {
    chmodSync(logPath, 0o600);
  } catch {
    /* platform may not support POSIX modes */
  }
}
for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream);
  (stream as any).write = (...args: any[]) => {
    const chunk = args[0];
    log(
      typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"),
    );
    return (write as any)(...args);
  };
}
function command(name: string) {
  try {
    const parsed = JSON.parse(process.env[name] ?? "[]");
    return Array.isArray(parsed) &&
      parsed.every((item) => typeof item === "string" && item.length > 0)
      ? (parsed as string[])
      : [];
  } catch {
    return [];
  }
}
const updateCommand = command("PICO_EXECUTOR_UPDATE_COMMAND"),
  versionCommand = command("PICO_EXECUTOR_VERSION_COMMAND"),
  restartCommand = command("PICO_EXECUTOR_RESTART_COMMAND");
const updateAdapter =
  updateCommand.length && versionCommand.length
    ? new CommandAgentUpdateAdapter(
        new NodeProcessRunner(1_048_576, 30_000),
        updateCommand,
        versionCommand,
        restartCommand,
      )
    : undefined;
const token = process.env.PICO_EXECUTOR_TOKEN;
const agent = new ExecutorAgent(
  {
    ledgerPath,
    workspaceRoot,
    filesystemMode,
    host,
    port,
    agentVersion: AGENT_VERSION,
    ...(installationId ? { installationId } : {}),
    ...(token ? { token } : {}),
    onShutdown: () => process.exit(0),
  },
  builtInTools(),
  updateAdapter,
);
const address = await agent.listen(host, port);
process.stdout.write(
  `Executor Agent listening on ${address?.host}:${address?.port}\n`,
);
process.on("uncaughtException", (error) => {
  log(
    `${new Date().toISOString()} uncaughtException ${error.stack ?? error.message}\n`,
  );
  void agent.close().finally(() => process.exit(1));
});
process.on("unhandledRejection", (reason) => {
  log(
    `${new Date().toISOString()} unhandledRejection ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}\n`,
  );
});
for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.on(signal, () => {
    process.stdout.write(`Received ${signal}\n`);
    void agent.close().finally(() => process.exit(0));
  });
