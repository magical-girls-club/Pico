import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { platform } from "node:os";

export interface ProcessIdentityProof {
  pid: number;
  bootId: string;
  startToken: string;
  processGroupId: number;
  state: string;
}

function commandText(command: string, args: string[]) {
  return execFileSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}
/** Captures enough OS evidence to avoid signalling a process after PID reuse or a host reboot. */
export async function processIdentityProof(
  pid: number,
): Promise<ProcessIdentityProof> {
  if (!Number.isSafeInteger(pid) || pid < 1)
    throw new Error("executor.process_pid_invalid");
  if (platform() === "linux") {
    const [bootId, stat] = await Promise.all([
      readFile("/proc/sys/kernel/random/boot_id", "utf8"),
      readFile(`/proc/${pid}/stat`, "utf8"),
    ]);
    const closing = stat.lastIndexOf(")");
    if (closing < 0) throw new Error("executor.process_identity_unavailable");
    const fields = stat
      .slice(closing + 2)
      .trim()
      .split(/\s+/);
    const state = fields[0],
      processGroupId = Number(fields[2]),
      startToken = fields[19];
    if (!Number.isSafeInteger(processGroupId) || !startToken || !state)
      throw new Error("executor.process_identity_unavailable");
    return { pid, bootId: bootId.trim(), startToken, processGroupId, state };
  }
  if (platform() === "darwin") {
    const bootId = commandText("sysctl", ["-n", "kern.boottime"]),
      startToken = commandText("ps", ["-p", String(pid), "-o", "lstart="]),
      processGroupId = Number(
        commandText("ps", ["-p", String(pid), "-o", "pgid="]),
      );
    if (!startToken || !Number.isSafeInteger(processGroupId))
      throw new Error("executor.process_identity_unavailable");
    return { pid, bootId, startToken, processGroupId, state: "running" };
  }
  if (platform() === "win32") {
    const bootId = commandText("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToFileTime()",
    ]);
    const startToken = commandText("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`,
    ]);
    if (!startToken) throw new Error("executor.process_identity_unavailable");
    return { pid, bootId, startToken, processGroupId: pid, state: "running" };
  }
  throw new Error("executor.process_identity_unsupported");
}

async function groupExists(pgid: number) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}
export async function terminateVerifiedProcess(
  proof: ProcessIdentityProof,
  waitMs = 5000,
): Promise<"terminated" | "already_gone" | "identity_changed"> {
  let current: ProcessIdentityProof;
  try {
    current = await processIdentityProof(proof.pid);
  } catch {
    return "already_gone";
  }
  if (
    current.bootId !== proof.bootId ||
    current.startToken !== proof.startToken ||
    current.processGroupId !== proof.processGroupId
  )
    return "identity_changed";
  if (platform() === "win32") {
    try {
      commandText("taskkill.exe", ["/PID", String(proof.pid), "/T", "/F"]);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH")
        return "already_gone";
      throw error;
    }
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      try {
        await processIdentityProof(proof.pid);
      } catch {
        return "terminated";
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("executor.process_tree_did_not_exit");
  }
  try {
    process.kill(-proof.processGroupId, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH")
      return "already_gone";
    throw error;
  }
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (!(await groupExists(proof.processGroupId))) return "terminated";
    await new Promise((r) => setTimeout(r, 50));
  }
  try {
    process.kill(-proof.processGroupId, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return "terminated";
    throw error;
  }
  const hardDeadline = Date.now() + 2000;
  while (Date.now() < hardDeadline) {
    if (!(await groupExists(proof.processGroupId))) return "terminated";
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("executor.process_tree_did_not_exit");
}

export function processBootIdSync() {
  if (platform() === "linux")
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  if (platform() === "darwin")
    return commandText("sysctl", ["-n", "kern.boottime"]);
  if (platform() === "win32")
    return commandText("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "(Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToFileTime()",
    ]);
  throw new Error("executor.process_identity_unsupported");
}
