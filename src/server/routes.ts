import { randomUUID } from "node:crypto";
import type { Express, Request, Response } from "express";
import type { CommandReply, JsonObject } from "../contracts/common.js";
import type { ModelSelection } from "../contracts/model.js";
import type { ApplicationApi } from "./contracts.js";
import {
  executionDTO,
  initialSnapshotDTO,
  modelInputAttemptsDTO,
  projectDTO,
  snapshotDTO,
  threadDTO,
} from "./compat.js";

const object = (value: unknown): Record<string, any> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {};
const body = (req: Request) => object(req.body);
const statusFor = (category: string) =>
  (
    ({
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
    }) as Record<string, number>
  )[category] ?? 500;
function sendReply<T>(
  res: Response,
  reply: CommandReply<T>,
  map: (value: T) => unknown = (x) => x,
): void {
  if (reply.kind === "rejected") {
    res
      .status(statusFor(reply.error.category))
      .json({ error: reply.error.message, code: reply.error.code });
    return;
  }
  if (reply.kind === "accepted") {
    res.status(202).json({ accepted: true });
    return;
  }
  res.json(map(reply.value));
}
const context = (api: ApplicationApi, req: Request, operationId?: string) =>
  api.commandContext(
    req,
    operationId ?? req.get("X-Operation-ID") ?? randomUUID(),
  );
const op = (req: Request) => req.get("X-Operation-ID") ?? randomUUID();
function threadProjection(api: ApplicationApi, id: string) {
  const result = api.runtime.get(id);
  if (result.kind !== "found") return undefined;
  const metadata = api.state.threadMetadata.get(id);
  const binding = metadata && api.state.bindings.get(metadata.bindingRef);
  return metadata && binding
    ? threadDTO(result.value, metadata, binding)
    : undefined;
}
function listThreads(
  api: ApplicationApi,
  projectId?: string,
  archived?: boolean,
) {
  return api.runtime
    .list(archived === undefined ? {} : { archived })
    .flatMap((t) => {
      const meta = api.state.threadMetadata.get(t.threadId);
      if (!meta || meta.hiddenAt) return [];
      if (projectId !== undefined && meta.projectId !== projectId) return [];
      const binding = api.state.bindings.get(meta.bindingRef);
      return binding ? [threadDTO(t, meta, binding)] : [];
    });
}
function setting<T>(api: ApplicationApi, key: string, fallback: T): T {
  return api.state.get<T>(key) ?? fallback;
}
function requireThread(api: ApplicationApi, req: Request, res: Response) {
  const value = threadProjection(api, String(req.params.id ?? ""));
  if (!value) {
    res.status(404).json({ error: "Thread not found." });
    return undefined;
  }
  return value;
}

/** Registers the authenticated business API. Auth/session and static files belong to the server shell. */
export function registerBusinessRoutes(
  app: Express,
  api: ApplicationApi,
): void {
  app.get("/api/projects", (_req, res) =>
    res.json(api.state.projects.list().map(projectDTO)),
  );
  app.post("/api/projects", (req, res) => {
    const b = body(req);
    sendReply(
      res,
      api.state.projects.create(context(api, req), {
        id: typeof b.id === "string" ? b.id : randomUUID(),
        name: String(b.name ?? ""),
        ...(typeof b.workspacePath === "string"
          ? { workspacePath: b.workspacePath }
          : {}),
      }),
      projectDTO,
    );
  });
  app.get("/api/projects/:id/threads", (req, res) =>
    res.json(listThreads(api, req.params.id)),
  );
  app.put("/api/projects/:id/workspace", (req, res) => {
    const b = body(req);
    sendReply(
      res,
      api.state.projects.setWorkspace(context(api, req), {
        projectId: req.params.id,
        workspacePath: String(b.workspacePath ?? ""),
        ...(b.expectedRevision
          ? { expectedRevision: String(b.expectedRevision) }
          : {}),
      }),
      projectDTO,
    );
  });
  app.post("/api/projects/:id/workspace", (req, res) => {
    const b = body(req);
    sendReply(
      res,
      api.state.projects.setWorkspace(context(api, req), {
        projectId: req.params.id,
        workspacePath: String(b.workspacePath ?? ""),
        ...(b.expectedRevision
          ? { expectedRevision: String(b.expectedRevision) }
          : {}),
      }),
      projectDTO,
    );
  });
  app.post("/api/projects/:id/threads", (req, res) =>
    createThread(api, req, res, String(req.params.id)),
  );
  app.get("/api/threads/archived", (_req, res) =>
    res.json({ threads: listThreads(api, undefined, true) }),
  );
  app.get("/api/threads", (req, res) =>
    res.json(
      listThreads(api, undefined, false).filter(
        (t) => req.query.unassigned !== "true" || !t.projectId,
      ),
    ),
  );
  app.post("/api/threads", (req, res) => createThread(api, req, res));
  app.get("/api/threads/:id/initial-snapshot", (req, res) => {
    const beforeSeq =
      typeof req.query.beforeSeq === "string" ? req.query.beforeSeq : undefined;
    const read = api.threadQueries.snapshot(req.params.id, {
      limit: 100,
      ...(beforeSeq ? { beforeSeq } : {}),
      initial: true,
    });
    res.json(initialSnapshotDTO(read, api));
  });
  app.get("/api/threads/:id", (req, res) => {
    if (req.query.view === "timeline") {
      const read = api.threadQueries.snapshot(req.params.id, { limit: 100 });
      res.json(snapshotDTO(read, api));
      return;
    }
    const thread = requireThread(api, req, res);
    if (thread) res.json(thread);
  });
  app.patch("/api/threads/:id", (req, res) => {
    const b = body(req);
    const title = String(b.title ?? "").trim();
    if (!title) {
      res.status(400).json({ error: "A title is required." });
      return;
    }
    sendReply(
      res,
      api.runtime.rename(context(api, req), {
        threadId: req.params.id,
        title,
        ...(b.expectedRevision
          ? { expectedRevision: String(b.expectedRevision) }
          : {}),
      }),
      () => threadProjection(api, req.params.id),
    );
  });
  app.delete("/api/threads/:id", (req, res) => {
    const current = requireThread(api, req, res);
    if (!current) return;
    void api.threadLifecycle
      .delete(context(api, req), {
        threadId: req.params.id,
        ...(typeof body(req).expectedRevision === "string"
          ? { expectedRevision: body(req).expectedRevision }
          : {}),
      })
      .then((reply) => sendReply(res, reply))
      .catch((error) => failure(res, error));
  });
  app.post("/api/threads/:id/archive", (req, res) =>
    sendReply(res, api.runtime.archive(context(api, req), req.params.id), () =>
      threadProjection(api, req.params.id),
    ),
  );
  app.post("/api/threads/:id/unarchive", (req, res) =>
    sendReply(res, api.runtime.restore(context(api, req), req.params.id), () =>
      threadProjection(api, req.params.id),
    ),
  );
  app.post(
    [
      "/api/threads/:id/pause",
      "/api/threads/:id/continue",
      "/api/threads/:id/interrupt",
    ],
    (req, res) => {
      const action = req.path.split("/").at(-1);
      const id = String(req.params.id);
      const ctx = context(api, req);
      const result =
        action === "pause"
          ? api.runtime.pause(ctx, id)
          : action === "continue"
            ? api.runtime.continue(ctx, id)
            : action === "interrupt"
              ? api.runtime.interrupt(ctx, id)
              : undefined;
      if (!result) {
        res.status(404).json({ error: "Unknown thread action." });
        return;
      }
      sendReply(res, result, () => threadProjection(api, id));
    },
  );
  app.post("/api/threads/:id/messages", (req, res) => {
    const b = body(req);
    const messageId =
      typeof b.id === "string"
        ? b.id
        : typeof b.messageId === "string"
          ? b.messageId
          : randomUUID();
    const ctx = context(api, req, messageId);
    const text = String(b.content ?? b.text ?? "");
    const reply = api.runtime.submit(ctx, {
      threadId: req.params.id,
      messageId,
      text,
      origin: (b.origin && typeof b.origin === "object"
        ? b.origin
        : { kind: "user", principalId: ctx.actor.principalId }) as JsonObject,
    });
    if (reply.kind === "committed") {
      const metadata = api.state.threadMetadata.get(req.params.id);
      if (metadata) {
        const record = api.runtime
          .history(req.params.id)
          .find((item) => item.recordId === messageId);
        api.state.threadMetadata.put(
          context(api, req, `message-metadata-${messageId}`),
          {
            ...metadata,
            lastUserMessageAt: record?.createdAt ?? new Date().toISOString(),
          },
          metadata.revision,
        );
      }
      res.json({ accepted: true, duplicate: reply.duplicate });
    } else sendReply(res, reply);
  });
  app.post("/api/threads/:id/executions/:executionId/retry", (req, res) => {
    const currentThread = requireThread(api, req, res);
    if (!currentThread) return;
    const source = api.runtime.executionById(
      req.params.id,
      req.params.executionId,
    );
    if (!source || source.kind !== "model") {
      res.status(404).json({ error: "Model execution not found." });
      return;
    }
    const before = new Set(
      api.runtime
        .executionViews(req.params.id)
        .map((execution) => execution.executionId),
    );
    sendReply(
      res,
      api.runtime.retry(context(api, req), {
        threadId: req.params.id,
        failedInvocationId: source.invocationId,
      }),
      () => {
        const retryExecution = api.runtime
          .executionViews(req.params.id)
          .find(
            (execution) =>
              execution.kind === "model" && !before.has(execution.executionId),
          );
        return {
          execution: executionDTO(retryExecution ?? source),
          thread: threadProjection(api, req.params.id) ?? currentThread,
        };
      },
    );
  });
  app.post("/api/threads/:id/context/rewind", (req, res) => {
    const b = body(req);
    const targetRecordId = String(b.targetRecordId ?? "");
    const throughUnitId = api.threadQueries.recordUnitId(
      req.params.id,
      targetRecordId,
    );
    if (!throughUnitId) {
      res.status(404).json({ error: "History item not found." });
      return;
    }
    if (
      typeof b.expectedRevision !== "string" ||
      typeof b.confirmedInboxWatermark !== "string"
    ) {
      res.status(400).json({
        error: "Reload this Thread before selecting a history boundary.",
        code: "rewind.preconditions_required",
      });
      return;
    }
    const reply = api.runtime.rewind(context(api, req), {
      threadId: req.params.id,
      throughUnitId,
      expectedRevision: b.expectedRevision,
      confirmedInboxWatermark: b.confirmedInboxWatermark,
    });
    if (reply.kind === "committed") {
      const record = api.runtime
        .history(req.params.id)
        .find((item) => item.recordId === targetRecordId);
      const snapshot = api.threadQueries.snapshot(req.params.id, { limit: 1 });
      res.json({
        thread: threadProjection(api, req.params.id),
        targetRecordId,
        targetSeq: Number(record?.seq ?? 0),
        projectionId: snapshot.branch.branchId,
      });
    } else sendReply(res, reply);
  });
  app.get("/api/threads/:id/model-selection", (req, res) => {
    const read = api.threadQueries.snapshot(req.params.id, { limit: 1 });
    res.json(api.modelCatalog.viewSelection(read.modelSelection));
  });
  app.put("/api/threads/:id/model-selection", (req, res) => {
    const b = body(req);
    const selection = api.modelCatalog.fromViewSelection(
      b.selection ?? b,
    ) as ModelSelection;
    sendReply(
      res,
      api.modelCatalog.setThreadSelection(context(api, req), {
        threadId: req.params.id,
        selection,
        ...(b.expectedRevision
          ? { expectedRevision: String(b.expectedRevision) }
          : {}),
      }),
      (value) => api.modelCatalog.viewSelection(value.selection),
    );
  });
  app.get("/api/threads/:id/executions/:executionId/model-input", (req, res) =>
    res.json(
      modelInputAttemptsDTO(
        api.threadQueries.modelInputs(req.params.id, req.params.executionId),
      ),
    ),
  );
  app.get(
    "/api/threads/:id/executions/:executionId/model-draft",
    (req, res) => {
      const from = typeof req.query.from === "string" ? req.query.from : "0";
      res.json(
        api.drafts.read(req.params.id, req.params.executionId, {
          from,
          maxUnits:
            typeof req.query.maxUnits === "string"
              ? Math.max(
                  1,
                  Math.min(65536, Number(req.query.maxUnits) || 65536),
                )
              : 65536,
          ...(typeof req.query.invocationId === "string"
            ? { invocationId: req.query.invocationId }
            : {}),
          ...(typeof req.query.attemptId === "string"
            ? { attemptId: req.query.attemptId }
            : {}),
          ...(typeof req.query.streamId === "string"
            ? { streamId: req.query.streamId }
            : {}),
        }),
      );
    },
  );
  app.post("/api/threads/:id/draft-handoff-state", (req, res) =>
    res.json({
      executions: api.drafts.handoffState(
        req.params.id,
        Array.isArray(body(req).executionIds)
          ? body(req).executionIds.map(String)
          : [],
      ),
    }),
  );
  app.get("/api/threads/:id/tools", (req, res) =>
    res.json({ tools: api.threadTools.list(req.params.id) }),
  );
  app.put("/api/threads/:id/tools", (req, res) =>
    res.json({
      tools: api.threadTools.setEnabled(context(api, req), req.params.id, {
        name: String(body(req).name ?? ""),
        enabled: Boolean(body(req).enabled),
      }),
    }),
  );
  app.get("/api/threads/:id/executor", (req, res) => {
    const thread = requireThread(api, req, res);
    if (!thread) return;
    if (thread.executorKind === "runtime") {
      res.json({ connected: false, inactive: true });
      return;
    }
    api.environments
      .probe(req.params.id)
      .then((observation) => {
        const targetVersion = api.state.get<string>("executor-target-version");
        const executorVersion = observation.agentVersion;
        const compatible = observation.protocolCompatible ?? false;
        const updateSupported = observation.updateSupported ?? false;
        const updateAvailable = Boolean(
          targetVersion && executorVersion && targetVersion !== executorVersion,
        );
        return res.json({
          connected: observation.availability === "available",
          ...(observation.availability === "stopped" ? { inactive: true } : {}),
          ...(observation.availability !== "available" &&
          observation.availability !== "stopped"
            ? {
                error:
                  observation.safeReason ?? "Executor status is unavailable.",
              }
            : {}),
          ...(executorVersion ? { executorVersion } : {}),
          ...(targetVersion ? { targetVersion } : {}),
          updateAvailable,
          updateSupported,
          compatible,
        });
      })
      .catch((error) =>
        res.json({
          connected: false,
          error:
            error instanceof Error
              ? error.message
              : "Executor status is unavailable.",
        }),
      );
  });
  app.post("/api/threads/:id/project", (req, res) => {
    const b = body(req);
    void api.threadLifecycle
      .assignProject(context(api, req), {
        threadId: req.params.id,
        name: String(b.name ?? ""),
        ...(typeof b.workspacePath === "string"
          ? { workspacePath: b.workspacePath }
          : {}),
      })
      .then((reply) =>
        sendReply(res, reply, (v) => ({
          project: projectDTO(v.project),
          threads: v.threads.flatMap((t) => {
            const m = api.state.threadMetadata.get(t.threadId),
              x = m && api.state.bindings.get(m.bindingRef);
            return m && x ? [threadDTO(t, m, x)] : [];
          }),
        })),
      )
      .catch((e) => failure(res, e));
  });
  app.post("/api/threads/:id/executor/update", (req, res) =>
    api.environments
      .update(req.params.id, context(api, req))
      .then((v) => res.json(v))
      .catch((e) => failure(res, e)),
  );
  app.post("/api/threads/:id/executor/restart", (req, res) =>
    api.environments
      .restart(req.params.id, context(api, req))
      .then((v) => res.json(v))
      .catch((e) => failure(res, e)),
  );
  app.get("/api/threads/:id/workspace-file", (req, res) => {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (req.aborted) abort();
    req.once("aborted", abort);
    res.once("close", () => {
      if (!res.writableEnded) abort();
    });
    return api.workspaces
      .readThreadFile(req.params.id, {
        path: String(req.query.path ?? ""),
        signal: controller.signal,
      })
      .then((file) => {
        if (controller.signal.aborted || res.destroyed) return;
        res
          .type(file.mediaType)
          .setHeader(
            "Content-Disposition",
            `inline; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
          )
          .send(Buffer.from(file.bytes));
      })
      .catch((e) => {
        if (!controller.signal.aborted && !res.destroyed) failure(res, e);
      });
  });
  app.get("/api/settings/model", (_req, res) =>
    res.json(setting(api, "model", {})),
  );
  app.get("/api/settings/context-management", (_req, res) =>
    res.json(
      setting(api, "context-management", {
        contextWindowTokens: 272000,
        compactionThresholdTokens: 256000,
        keepRecentTokens: 16000,
      }),
    ),
  );
  app.put("/api/settings/context-management", (req, res) =>
    saveSetting(api, req, res, "context-management"),
  );
  app.get("/api/settings/miscellaneous", (_req, res) =>
    res.json(
      setting(api, "miscellaneous", {
        toolCardsExpandedByDefault: false,
        convenientModelParameters: false,
      }),
    ),
  );
  app.put("/api/settings/miscellaneous", (req, res) =>
    saveSetting(api, req, res, "miscellaneous"),
  );
  app.get("/api/commands", (_req, res) => res.json(api.commands.list()));
  app.post("/api/commands/execute", (req, res) => {
    const b = body(req);
    const ctx = context(api, req, typeof b.id === "string" ? b.id : undefined);
    api.commands
      .execute({
        context: ctx,
        pluginId: String(b.pluginId ?? ""),
        threadId: typeof b.threadId === "string" ? b.threadId : null,
        id: String(b.id ?? ""),
        name: String(b.command ?? b.name ?? ""),
        arguments:
          typeof b.arguments === "string"
            ? b.arguments
            : JSON.stringify(b.arguments ?? {}),
      })
      .then((v) => res.json(v))
      .catch((e) => failure(res, e));
  });
  app.get("/api/plugins", (req, res) => res.json(pluginDTO(api)));
  const updatePlugin = (req: Request, res: Response) =>
    sendReply(
      res,
      api.pluginQueries.setEnabled(
        context(api, req),
        String(req.params.id),
        Boolean(body(req).enabled),
      ),
      () => pluginDTO(api).catalog,
    );
  app.put("/api/plugins/:id", updatePlugin);
  app.patch("/api/plugins/:id", updatePlugin);
  app.get("/api/plugins/model-selections", (_req, res) =>
    res.json(api.modelCatalog.pluginSelections()),
  );
  app.put("/api/plugins/:id/model-selection", (req, res) => {
    const b = body(req);
    const selection =
      b.mode === "fixed" && b.selection
        ? api.modelCatalog.fromViewSelection(b.selection)
        : null;
    sendReply(
      res,
      api.modelCatalog.setPluginSelection(
        context(api, req),
        req.params.id,
        selection,
      ),
      () =>
        api.modelCatalog.pluginSelections()[req.params.id] ?? {
          mode: "thread",
        },
    );
  });
  app.get("/api/model-catalog", (_req, res) =>
    res.json(api.modelCatalog.view()),
  );
  app.get("/api/model-catalog/adapters", (req, res) =>
    res.json({
      adapters: api.modelCatalog.listAdapters(String(req.query.modelId ?? "")),
    }),
  );
  app.post("/api/provider-instances", (req, res) => {
    const b = body(req);
    Promise.resolve(
      api.modelCatalog.addProvider(context(api, req), {
        typeId: String(b.typeId ?? ""),
        ...(typeof b.label === "string" ? { label: b.label } : {}),
        ...(b.config && typeof b.config === "object"
          ? { config: object(b.config) }
          : {}),
        ...(typeof b.credential === "string"
          ? { credential: b.credential }
          : {}),
      }),
    )
      .then((v) => res.json(v))
      .catch((e) => failure(res, e));
  });
  app.put("/api/provider-instances/:id", (req, res) =>
    Promise.resolve(
      api.modelCatalog.updateProvider(
        context(api, req),
        req.params.id,
        body(req),
      ),
    )
      .then((v) => res.json(v))
      .catch((e) => failure(res, e)),
  );
  app.patch("/api/provider-instances/:id", (req, res) =>
    Promise.resolve(
      api.modelCatalog.updateProvider(
        context(api, req),
        req.params.id,
        body(req),
      ),
    )
      .then((v) => res.json(v))
      .catch((e) => failure(res, e)),
  );
  app.delete("/api/provider-instances/:id", (req, res) =>
    Promise.resolve(
      api.modelCatalog.removeProvider(context(api, req), req.params.id),
    )
      .then((v) => res.json(v))
      .catch((e) => failure(res, e)),
  );
  app.post("/api/provider-instances/:id/refresh", (req, res) =>
    Promise.resolve(
      api.modelCatalog.refreshProvider(context(api, req), req.params.id),
    )
      .then((v) => res.json(v))
      .catch((e) => failure(res, e)),
  );
  app.get("/api/executor-connections", (_req, res) =>
    res.json(api.connections.list().map(connectionView)),
  );
  app.post("/api/executor-connections", (req, res) =>
    connectionWrite(api, req, res),
  );
  app.put("/api/executor-connections/:id", (req, res) =>
    connectionWrite(api, req, res, req.params.id),
  );
  app.get("/api/mcp/servers", (_req, res) =>
    res.json({ servers: api.mcp.list() }),
  );
  app.post("/api/mcp/servers", (req, res) =>
    Promise.resolve(api.mcp.create(context(api, req), body(req) as JsonObject))
      .then((value) => res.json(value))
      .catch((e) => failure(res, e)),
  );
  app.put("/api/mcp/servers/:id", (req, res) =>
    Promise.resolve(
      api.mcp.update(context(api, req), req.params.id, body(req) as JsonObject),
    )
      .then((value) => res.json(value))
      .catch((e) => failure(res, e)),
  );
  app.delete("/api/mcp/servers/:id", (req, res) =>
    Promise.resolve(api.mcp.remove(context(api, req), req.params.id))
      .then(() => res.json({ ok: true }))
      .catch((e) => failure(res, e)),
  );
  app.post("/api/mcp/servers/:id/start", (req, res) =>
    Promise.resolve(
      api.mcp.start(context(api, req), req.params.id, body(req) as JsonObject),
    )
      .then((value) => res.json(value))
      .catch((e) => failure(res, e)),
  );
  app.post("/api/mcp/servers/:id/stop", (req, res) =>
    Promise.resolve(api.mcp.stop(context(api, req), req.params.id))
      .then((value) => res.json(value))
      .catch((e) => failure(res, e)),
  );
  app.put("/api/mcp/servers/:id/visibility", (req, res) =>
    Promise.resolve(
      api.mcp.setVisibility(
        context(api, req),
        req.params.id,
        body(req) as JsonObject,
      ),
    )
      .then((value) => res.json(value))
      .catch((e) => failure(res, e)),
  );
  app.use("/api/plugins/:id", (req, res, next) => {
    if (!["GET", "POST", "PUT", "DELETE"].includes(req.method)) {
      next();
      return;
    }
    const pluginId = String(req.params.id ?? "");
    const suffix = req.path.replace(/^\//, "");
    const query: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.query))
      if (typeof value === "string") query[key] = value;
    const ctx = context(api, req);
    void api.pluginQueries
      .route(pluginId, {
        method: req.method,
        path: `/${suffix}`,
        actor: ctx.actor,
        params: {},
        query,
        body: body(req) as JsonObject,
        context: ctx,
      })
      .then((value) => res.json(value))
      .catch((error) => failure(res, error));
  });
}
function createThread(
  api: ApplicationApi,
  req: Request,
  res: Response,
  projectId?: string,
) {
  const b = body(req);
  if (projectId && !/^[A-Za-z0-9_-]{1,128}$/.test(projectId)) {
    res
      .status(400)
      .json({ error: "Invalid Project id.", code: "project.id_invalid" });
    return;
  }
  const requestedKind = String(b.executorKind ?? "host");
  if (!["runtime", "host", "container", "remote"].includes(requestedKind)) {
    res.status(400).json({ error: "Unsupported executor kind." });
    return;
  }
  if (typeof b.id === "string" && !/^[A-Za-z0-9_-]{1,128}$/.test(b.id)) {
    res
      .status(400)
      .json({ error: "Invalid Thread id.", code: "thread.id_invalid" });
    return;
  }
  if (
    b.title !== undefined &&
    (typeof b.title !== "string" || !b.title.trim() || b.title.length > 200)
  ) {
    res
      .status(400)
      .json({ error: "Invalid Thread title.", code: "thread.title_invalid" });
    return;
  }
  const kind =
    requestedKind === "host" && typeof b.remoteConnectionId === "string"
      ? "remote"
      : requestedKind;
  api.threadLifecycle
    .create(context(api, req), {
      threadId: typeof b.id === "string" ? b.id : randomUUID(),
      ...(projectId ? { projectId } : {}),
      title: String(b.title ?? "New thread"),
      executorKind: kind as "runtime" | "host" | "container" | "remote",
      ...(typeof b.remoteConnectionId === "string"
        ? { remoteConnectionId: b.remoteConnectionId }
        : {}),
      ...(typeof b.remoteWorkspacePath === "string"
        ? { remoteWorkspacePath: b.remoteWorkspacePath }
        : {}),
      ...(typeof b.workspacePath === "string"
        ? { remoteWorkspacePath: b.workspacePath }
        : {}),
    })
    .then((reply) =>
      sendReply(res, reply, (thread) => {
        const meta = api.state.threadMetadata.get(thread.threadId),
          binding = meta && api.state.bindings.get(meta.bindingRef);
        return meta && binding ? threadDTO(thread, meta, binding) : thread;
      }),
    )
    .catch((e) => failure(res, e));
}
function saveSetting(
  api: ApplicationApi,
  req: Request,
  res: Response,
  key: string,
) {
  const current = setting(api, key, {} as Record<string, unknown>);
  const value = { ...object(current), ...body(req) };
  const reply = api.state.set(context(api, req), key, value);
  sendReply(res, reply, () => value);
}
function connectionView(
  v: ReturnType<ApplicationApi["connections"]["list"]>[number],
) {
  return {
    id: v.id,
    name: v.name,
    endpointUrl: v.endpointUrl,
    workspaceRoot: v.workspaceRoot,
    createdAt: v.createdAt,
    hasAccessToken: v.credentialConfigured,
    revision: v.revision,
  };
}
function connectionWrite(
  api: ApplicationApi,
  req: Request,
  res: Response,
  id?: string,
) {
  const b = body(req);
  sendReply(
    res,
    api.connections.upsert(context(api, req), id, {
      ...(typeof b.name === "string" ? { name: b.name } : {}),
      ...(typeof b.endpointUrl === "string"
        ? { endpointUrl: b.endpointUrl }
        : {}),
      ...(typeof b.workspaceRoot === "string"
        ? { workspaceRoot: b.workspaceRoot }
        : {}),
      ...(typeof b.accessToken === "string"
        ? { accessToken: b.accessToken }
        : {}),
      ...(typeof b.expectedRevision === "string"
        ? { expectedRevision: b.expectedRevision }
        : {}),
    }),
    connectionView,
  );
}
function pluginDTO(api: ApplicationApi) {
  const value = api.pluginQueries.view();
  const manifests = api.plugins.manifestViews();
  const manifestById = new Map(
    manifests.map((manifest) => [manifest.pluginId, manifest]),
  );
  const catalog = value.catalog.map((plugin) => {
    const manifest = manifestById.get(plugin.pluginId);
    const extra = plugin as unknown as Record<string, unknown>;
    return {
      id: String(extra.id ?? plugin.pluginId),
      name: String(extra.name ?? plugin.pluginId),
      version: String(extra.version ?? plugin.pluginVersion),
      source: String(extra.source ?? "pico-builtin"),
      enabled:
        typeof extra.enabled === "boolean" ? extra.enabled : plugin.enabled,
      loaded: typeof extra.loaded === "boolean" ? extra.loaded : plugin.enabled,
      hotReloadable:
        typeof extra.hotReloadable === "boolean" ? extra.hotReloadable : true,
      required: typeof extra.required === "boolean" ? extra.required : false,
      modelCalls:
        typeof extra.modelCalls === "boolean"
          ? extra.modelCalls
          : Boolean(manifest?.modelCalls.length),
      ...(plugin.error ? { error: plugin.error } : {}),
    };
  });
  return {
    plugins:
      (value as typeof value & { plugins?: unknown[] }).plugins ??
      catalog.map(({ id, name, version, source }) => ({
        id,
        name,
        version,
        source,
      })),
    catalog,
    ui: (value as typeof value & { ui?: unknown[] }).ui ?? [],
    pages: value.pages,
    providers: value.providers,
    pipelines: value.pipelines,
    themes: value.themes ?? [],
    errors: value.errors,
  };
}
function failure(res: Response, error: unknown) {
  const code =
    typeof error === "object" && error && "code" in error
      ? String((error as any).code)
      : "internal.failure";
  const category =
    typeof error === "object" && error && "category" in error
      ? String((error as any).category)
      : "internal";
  res.status(statusFor(category)).json({
    error:
      error instanceof Error
        ? error.message
        : "The operation could not be completed.",
    code,
  });
}
