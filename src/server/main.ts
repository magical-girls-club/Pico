import express, {
  type Request,
  type Response,
  type NextFunction,
} from "express";
import { createServer } from "node:http";
import { isIP } from "node:net";
import { dirname, relative, resolve, isAbsolute, join, extname } from "node:path";
import { existsSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import {
  createApplication,
  type ApplicationOptions,
} from "../application/index.js";
import { registerBusinessRoutes } from "./routes.js";
import { EventGateway } from "./events.js";
import { parseJson } from "../codec/json.js";
import { DomainError, asContractError } from "../codec/errors.js";
import { AdmissionBudget, ByteAdmissionBudget } from "../application/budget.js";
import { deploymentDrain } from "./deployment-drain.js";
export interface ServerOptions extends ApplicationOptions {
  host?: string;
  port?: number;
  webDirectory?: string;
  pluginDirectory?: string;
  confirmUnauthenticatedNonLoopback?: boolean;
  deploymentControlDirectory?: string;
}
const pluginUiScriptExtensions = new Set([".js", ".mjs"]);
export async function startServer(options: ServerOptions = {}) {
  const host = options.host ?? "127.0.0.1";
  const loopback =
    host === "localhost" || host === "::1" ||
    (isIP(host) === 4 && host.startsWith("127."));
  if (options.confirmUnauthenticatedNonLoopback && options.accessToken)
    throw new DomainError(
      "validation",
      "auth.confirm_token_conflict",
      "The unauthenticated non-loopback confirmation cannot be used with an access token.",
    );
  if (
    !loopback &&
    !options.accessToken &&
    !options.confirmUnauthenticatedNonLoopback
  )
    throw new DomainError(
      "validation",
      "auth.required",
      "An access token is required for non-loopback access unless unauthenticated non-loopback access is explicitly confirmed.",
    );
  const application = await createApplication(options),
    app = express();
  const drain = options.deploymentControlDirectory
    ? deploymentDrain(options.deploymentControlDirectory, application.deploymentDrain)
    : undefined;
  app.disable("x-powered-by");
  if (drain) app.use("/api", drain.middleware);
  const budget = new AdmissionBudget(128, 16);
  const bytes = new ByteAdmissionBudget(64 * 1024 * 1024, 4 * 1024 * 1024);
  app.use("/api", (req, res, next) => {
    const releases: Array<() => void> = [];
    const release = () => {
      for (const free of releases) free();
    };
    try {
      const kind = /\/(pause|interrupt|auth|approvals)(\/|$)/.test(req.path)
        ? "control"
        : "new_work";
      releases.push(budget.acquire(kind));
      if (req.is("application/json") && !["GET", "HEAD"].includes(req.method)) {
        const maximum = kind === "control" ? 64 * 1024 : 32 * 1024 * 1024;
        const length = req.headers["content-length"];
        const charge = length === undefined ? maximum : Number(length);
        if (!Number.isSafeInteger(charge) || charge < 0 || charge > maximum)
          throw new DomainError(
            "quota",
            "request.body_limit",
            "Request body is too large.",
          );
        releases.push(bytes.acquire(charge, kind));
      }
    } catch (e) {
      release();
      return next(e);
    }
    res.once("close", release);
    res.once("finish", release);
    next();
  });
  app.use(express.text({ type: "application/json", limit: 32 * 1024 * 1024 }));
  app.use((req: Request, _res: Response, next: NextFunction) => {
    try {
      if (typeof req.body === "string")
        req.body = parseJson(req.body, {
          maxBytes: 32 * 1024 * 1024,
          maxDepth: 64,
          maxNodes: 100_000,
        });
      next();
    } catch (error) {
      next(error);
    }
  });
  application.auth.install(app);
  app.get("/api/health", (_req, res) =>
    res.json({ ok: true, version: "0.3.0-rewrite" }),
  );
  app.get("/api/info", (_req, res) =>
    res.json({ defaultWorkspace: process.cwd(), version: "0.3.0-rewrite" }),
  );
  registerBusinessRoutes(app, application);
  app.post("/api/plugin-ui/diagnostics", (req, res) => {
    application.persistence.audit.record({
      owner: {
        moduleId: "web",
        entityType: "diagnostics",
        entityId: "plugin-ui",
      },
      eventType: "web.plugin_ui.diagnostic",
      summary: req.body,
      usageClass: "control",
    });
    res.json({ ok: true });
  });
  const pluginBase = resolve(
    options.pluginDirectory ??
      (existsSync("dist/plugins") ? "dist/plugins" : "src/plugins"),
  );
  app.get(
    "/_pico/plugin-ui/:pluginId/:entryId/{*asset}",
    async (req, res, next) => {
      try {
        const segment = req.params.asset;
        const requested = Array.isArray(segment)
          ? segment.join("/")
          : (segment ?? "index.html");
        const scriptRequested = pluginUiScriptExtensions.has(extname(requested));
        const authenticated = Boolean(application.auth.actor(req.headers.cookie));
        if (!scriptRequested && !authenticated)
          throw new DomainError("forbidden", "AUTH_REQUIRED", "Pico access token required.");
        const entry = application.plugins
          .uiCatalog()
          .entries.find(
            (item) =>
              item.pluginId === req.params.pluginId &&
              item.entryId === req.params.entryId,
          );
        if (!entry)
          throw new DomainError(
            "not_found",
            "plugin.ui_missing",
            "Plugin UI entry not found.",
          );
        const entryFile = resolve(pluginBase, entry.rootRelativePath),
          root = await realpath(dirname(entryFile)),
          base = await realpath(pluginBase),
          rootRelative = relative(base, root);
        if (
          isAbsolute(rootRelative) ||
          rootRelative === ".." ||
          rootRelative.startsWith("../")
        )
          throw new DomainError("forbidden", "plugin.ui_path", "Plugin UI root is outside its package directory.");
        if (requested.split(/[\\/]/).some((part) => part.startsWith(".")))
          throw new DomainError("forbidden", "plugin.ui_path", "Hidden plugin UI paths are not available.");
        const target = await realpath(
          resolve(root, requested === "index.html" ? entryFile : requested),
        );
        const rel = relative(root, target);
        if (
          isAbsolute(rel) ||
          rel === ".." ||
          rel.startsWith("../") ||
          rel.split(/[\\/]/).some((part) => part.startsWith(".")) ||
          !(await stat(target)).isFile()
        )
          throw new DomainError(
            "forbidden",
            "plugin.ui_path",
            "Plugin UI path is outside its asset root.",
          );
        // Opaque sandbox frames do not reliably send SameSite session cookies for
        // subresources (notably in Firefox). Packaged UI scripts are public code,
        // like the main client bundle; documents, other files and APIs stay gated.
        const publicScript = scriptRequested && pluginUiScriptExtensions.has(extname(target));
        if (!publicScript && !authenticated)
          throw new DomainError("forbidden", "AUTH_REQUIRED", "Pico access token required.");
        res.setHeader("cache-control", "no-cache");
        res.setHeader("x-content-type-options", "nosniff");
        if (publicScript) {
          res.type("text/javascript");
          res.setHeader("access-control-allow-origin", "*");
        }
        res.sendFile(target, { dotfiles: "deny" });
      } catch (error) {
        next(error);
      }
    },
  );
  const webDirectory = resolve(options.webDirectory ?? "dist/client");
  app.use(
    express.static(webDirectory, {
      index: false,
      setHeaders: (res) => res.setHeader("cache-control", "no-cache"),
    }),
  );
  app.get("/{*path}", (req, res, next) => {
    if (req.path.startsWith("/api/") || req.path.startsWith("/_pico/"))
      return next(
        new DomainError("not_found", "route.missing", "Route not found."),
      );
    res.sendFile(join(webDirectory, "index.html"), { dotfiles: "allow" });
  });
  app.use(
    (error: unknown, _req: Request, res: Response, _next: NextFunction) => {
      const failure = asContractError(error);
      const status = {
        validation: 400,
        forbidden: 403,
        conflict: 409,
        busy: 409,
        quota: 429,
        unavailable: 503,
        unsupported: 501,
        not_found: 404,
        expired: 410,
        internal: 500,
      }[failure.category];
      if (!res.headersSent)
        res.status(status).json({ error: failure.message, code: failure.code });
    },
  );
  const http = createServer(app);
  http.requestTimeout = 30_000;
  http.headersTimeout = 10_000;
  http.keepAliveTimeout = 5_000;
  const gateway = new EventGateway(http, {
    persistence: application.persistence,
    auth: application.auth,
    ...(drain ? { draining: drain.active } : {}),
    presence: (input) => drain
      ? drain.trackPresence(() => application.environmentBridge.presence(input))
      : application.environmentBridge.presence(input),
  });
  const stopDrafts = application.runtime.subscribeDrafts(
    (threadId, executionId, draft) =>
      gateway.draft(threadId, executionId, draft),
  );
  try {
    await new Promise<void>((yes, no) => {
      http.once("error", no);
      http.listen(options.port ?? 4173, host, () => {
        http.off("error", no);
        yes();
      });
    });
  } catch (error) {
    drain?.close();
    stopDrafts();
    gateway.close();
    await application.close();
    throw error;
  }
  let closing: Promise<void> | undefined;
  return {
    app,
    application,
    http,
    port: (http.address() as { port: number }).port,
    async close() {
      return (closing ??= (async () => {
        drain?.close();
        stopDrafts();
        gateway.close();
        http.closeIdleConnections();
        await new Promise<void>((yes, no) =>
          http.close((error) => (error ? no(error) : yes())),
        );
        await application.close();
      })());
    },
  };
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const confirmUnauthenticatedNonLoopback = process.argv
    .slice(2)
    .includes("--confirm-unauthenticated-non-loopback");
  const release = process.env.PICO_RELEASE_DIRECTORY;
  const server = await startServer({
    host: process.env.PICO_HOST ?? "127.0.0.1",
    port: Number(process.env.PICO_PORT ?? 4173),
    dataDirectory: process.env.PICO_DATA_DIRECTORY ?? "data/runtime",
    ...(process.env.PICO_DEPLOYMENT_CONTROL
      ? { deploymentControlDirectory: process.env.PICO_DEPLOYMENT_CONTROL }
      : {}),
    ...(release
      ? { webDirectory: join(release, "client"), agentPath: join(release, "executor", "main.mjs") }
      : {}),
    ...(process.env.PICO_ACCESS_TOKEN
      ? { accessToken: process.env.PICO_ACCESS_TOKEN }
      : {}),
    ...(confirmUnauthenticatedNonLoopback
      ? { confirmUnauthenticatedNonLoopback: true }
      : {}),
    ...(process.env.PICO_EXECUTOR_IMAGE
      ? { containerImage: process.env.PICO_EXECUTOR_IMAGE }
      : {}),
    ...(process.env.PICO_PLUGIN_ASSETS
      ? { pluginDirectory: process.env.PICO_PLUGIN_ASSETS }
      : release ? { pluginDirectory: join(release, "plugins") } : {}),
  });
  process.stdout.write(
    `Pico rewrite is ready at http://${process.env.PICO_HOST ?? "127.0.0.1"}:${server.port}\n`,
  );
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => {
      void server.close().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    });
}
