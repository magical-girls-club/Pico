import {
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
  closeSync,
} from "node:fs";
import { DomainError } from "../codec/errors.js";

function startIdentity(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}
export function acquireFileOwnerLock(path: string): () => void {
  const identity = {
    pid: process.pid,
    start: startIdentity(process.pid),
    token: crypto.randomUUID(),
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      writeFileSync(fd, JSON.stringify(identity));
      closeSync(fd);
      return () => {
        try {
          const current = JSON.parse(
            readFileSync(path, "utf8"),
          ) as typeof identity;
          if (current.token === identity.token) unlinkSync(path);
        } catch {
          /* Another owner or already released. */
        }
      };
    } catch (error) {
      if (!(
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "EEXIST"
      ))
        throw error;
      if (
        !existsSync(path) ||
        !lstatSync(path).isFile() ||
        lstatSync(path).isSymbolicLink()
      )
        throw new DomainError(
          "busy",
          "store.owner",
          "State ownership could not be verified.",
        );
      let previous: { pid?: number; start?: string };
      try {
        previous = JSON.parse(readFileSync(path, "utf8")) as typeof previous;
      } catch {
        throw new DomainError(
          "busy",
          "store.owner",
          "State ownership could not be verified.",
        );
      }
      if (!Number.isSafeInteger(previous.pid) || previous.pid! < 1)
        throw new DomainError(
          "busy",
          "store.owner",
          "State ownership could not be verified.",
        );
      let live = true;
      try {
        process.kill(previous.pid!, 0);
      } catch (e) {
        live = !(
          e &&
          typeof e === "object" &&
          "code" in e &&
          e.code === "ESRCH"
        );
      }
      if (
        live &&
        (!previous.start || previous.start === startIdentity(previous.pid!))
      )
        throw new DomainError(
          "busy",
          "store.owner",
          "Another process owns this state directory.",
        );
      unlinkSync(path);
    }
  }
  throw new DomainError(
    "busy",
    "store.owner",
    "State ownership could not be acquired.",
  );
}
