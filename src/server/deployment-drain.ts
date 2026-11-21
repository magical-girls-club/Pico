import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { RequestHandler } from "express";

interface ApplicationDrain {
  begin(): void;
  cancel(): void;
  status(): { ready: boolean; blockers: string[] };
}

/** The deployer and Runtime share an owner-only directory for this release. */
export function deploymentDrain(
  directory: string,
  application: ApplicationDrain,
) {
  const requestPath = join(directory, "drain");
  const readyPath = join(directory, "ready");
  const statusPath = join(directory, "status.json");
  let nonce: string | undefined;
  let requests = 0;
  let presence = 0;
  let lastStatus: string | undefined;

  const middleware: RequestHandler = (_req, res, next) => {
    if (nonce) {
      res.status(503).set("Retry-After", "5").json({
        code: "runtime.draining",
        error: "Pico is preparing to restart.",
      });
      return;
    }
    requests++;
    const done = () => {
      res.off("close", done);
      res.off("finish", done);
      requests--;
    };
    res.once("close", done);
    res.once("finish", done);
    next();
  };

  function check() {
    let request: { nonce?: string; expiresAt?: number } | undefined;
    try {
      request = JSON.parse(readFileSync(requestPath, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return;
    }
    const desired =
      typeof request?.nonce === "string" &&
      typeof request.expiresAt === "number" &&
      request.expiresAt > Date.now()
        ? request.nonce
        : undefined;

    if (!desired && nonce) application.cancel();
    if (desired && !nonce) application.begin();
    nonce = desired;
    if (!nonce) {
      if (lastStatus !== undefined) {
        rmSync(readyPath, { force: true });
        rmSync(statusPath, { force: true });
        lastStatus = undefined;
      }
      return;
    }
    const status = application.status();
    const ready = status.ready && requests === 0 && presence === 0;
    const next = JSON.stringify({
      nonce,
      ready,
      requests,
      presence,
      blockers: status.blockers,
    });
    if (next !== lastStatus) {
      if (ready) writeFileSync(readyPath, nonce, { mode: 0o600 });
      else rmSync(readyPath, { force: true });
      writeFileSync(statusPath, next, { mode: 0o600 });
      lastStatus = next;
    }
  }

  const timer = setInterval(() => {
    try {
      check();
    } catch {
      /* Without an acknowledgement the deployer times out. */
    }
  }, 200);
  timer.unref();

  return {
    middleware,
    active: () => nonce !== undefined,
    async trackPresence(action: () => Promise<void>) {
      presence++;
      try {
        await action();
      } finally {
        presence--;
      }
    },
    close: () => clearInterval(timer),
  };
}
