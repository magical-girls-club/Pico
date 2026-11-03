import type {
  CommandContext,
  JsonObject,
  Revision,
} from "../contracts/common.js";
import type {
  PluginHttpRequest,
  PluginRuntime,
  PluginServices,
} from "./contracts.js";
import { commandIntentDigest } from "../codec/intent.js";
import { DomainError, asContractError } from "../codec/errors.js";

const pluginId = "pico.usage",
  owner = { moduleId: pluginId, entityType: "plugin", entityId: pluginId };
export interface UsageRate {
  id?: string;
  providerId: string;
  modelId: string;
  currency: string;
  inputPerMillion: number;
  outputPerMillion: number;
  cachedInputPerMillion?: number;
  cacheWritePerMillion?: number;
  updatedAt: string;
  revision: Revision;
}
type InvocationUsage = {
  invocationId: string;
  owner: { moduleId: string; entityType: string; entityId: string };
  selection: { instanceId: string; modelId: string };
  purpose: string;
  primary: boolean;
  usage: Record<string, number | undefined>;
  createdAt: string;
};
const validRate = (v: unknown): Omit<UsageRate, "updatedAt" | "revision"> => {
  if (!v || typeof v !== "object" || Array.isArray(v))
    throw new DomainError(
      "validation",
      "usage.rate_invalid",
      "Rate must be an object.",
    );
  const x = v as Record<string, unknown>,
    providerId = x.providerId ?? x.provider,
    modelId = x.modelId ?? x.model;
  if (
    typeof providerId !== "string" ||
    !providerId ||
    typeof modelId !== "string" ||
    !modelId ||
    typeof x.currency !== "string" ||
    !/^[A-Z]{3}$/.test(x.currency)
  )
    throw new DomainError(
      "validation",
      "usage.rate_invalid",
      "Provider, model, and three-letter currency are required.",
    );
  for (const k of [
    "inputPerMillion",
    "outputPerMillion",
    "cachedInputPerMillion",
    "cacheWritePerMillion",
  ])
    if (
      x[k] !== undefined &&
      (typeof x[k] !== "number" ||
        !Number.isFinite(x[k]) ||
        (x[k] as number) < 0)
    )
      throw new DomainError(
        "validation",
        "usage.rate_invalid",
        `Rate ${k} must be nonnegative.`,
      );
  if (
    typeof x.inputPerMillion !== "number" ||
    typeof x.outputPerMillion !== "number"
  )
    throw new DomainError(
      "validation",
      "usage.rate_invalid",
      "Input and output rates are required.",
    );
  return {
    ...(typeof x.id === "string" ? { id: x.id } : {}),
    providerId,
    modelId,
    currency: x.currency,
    inputPerMillion: x.inputPerMillion,
    outputPerMillion: x.outputPerMillion,
    ...(typeof x.cachedInputPerMillion === "number"
      ? { cachedInputPerMillion: x.cachedInputPerMillion }
      : {}),
    ...(typeof x.cacheWritePerMillion === "number"
      ? { cacheWritePerMillion: x.cacheWritePerMillion }
      : {}),
  };
};
const next = (r: Revision) => (BigInt(r) + 1n).toString() as Revision;

export class UsagePlugin {
  readonly runtime: PluginRuntime;
  private readonly repo;
  constructor(private readonly services: PluginServices) {
    this.repo = services.repository(pluginId);
    this.runtime = {
      manifest: {
        pluginId,
        pluginVersion: "1.0.0",
        hostApi: { name: "pico.plugin-host", major: 1 },
        entrypoints: { runtime: "builtin:usage", ui: "index.html" },
        uiAssetsRoot: "ui/pico.usage",
        capabilities: ["model.usage.read", "model.usage.rates"],
        stateSchemas: [],
        contributions: [{ kind: "panel", id: "usage" }],
      },
      contributions: {
        panels: [
          {
            id: "usage",
            label: "Usage",
            placement: "settings",
            schema: { type: "object", additionalProperties: false },
          },
        ],
        ui: [
          {
            entryId: "webui",
            entry: "webui",
            entrypoint: "index.html",
            id: "usage-page",
            label: "Usage",
            description: "Review model usage and cost estimates.",
            placement: "settings",
            page: { id: "usage", group: "Models" },
          },
          {
            entryId: "webui",
            entry: "webui",
            entrypoint: "index.html",
            id: "usage-summary",
            slot: "composer.status",
            label: "Thread usage",
            component: "ComposerUsage",
            placement: "composer",
            supportsPopover: true,
          },
        ],
      },
      routes: [
        {
          method: "GET",
          path: "/catalog",
          capability: "model.usage.read",
          handle: () => this.catalog(),
        },
        {
          method: "GET",
          path: "/options",
          capability: "model.usage.read",
          handle: () => this.options(),
        },
        {
          method: "GET",
          path: "/report",
          capability: "model.usage.read",
          handle: (r) => this.report(r),
        },
        {
          method: "PUT",
          path: "/rates",
          capability: "model.usage.rates",
          handle: (r) => this.putRate(r),
        },
        {
          method: "DELETE",
          path: "/rates",
          capability: "model.usage.rates",
          handle: (r) => this.deleteRate(r),
        },
      ],
    };
  }
  private providers() {
    return this.services.modelCatalog?.listProviders() ?? [];
  }
  private catalog() {
    const threads = this.services
      .threads()
      .list({ limit: 1000, archived: true })
      .map((t) => ({
        id: t.threadId,
        title: t.title,
        projectId:
          this.services.relationships?.get(t.threadId)?.projectId ?? null,
      }));
    const projects = [
      ...new Map(
        threads.flatMap((t) =>
          t.projectId
            ? [this.services.projects.get(t.projectId)]
                .filter((x): x is NonNullable<typeof x> => !!x)
                .map((p) => [p.id, { id: p.id, name: p.name }] as const)
            : [],
        ),
      ).values(),
    ];
    return {
      providers: this.providers().map((p) => ({
        id: p.id,
        typeId: p.typeId,
        label: p.label,
        protocol: p.protocol,
        models: p.models,
      })),
      projects,
      threads,
      providerModels: this.providers().flatMap((p) =>
        p.models.map((model) => ({ provider: p.id, model })),
      ),
      rates: this.rateViews(),
    };
  }
  private options() {
    const entries = this.entries();
    const values = (f: (x: InvocationUsage) => string | undefined) =>
      [...new Set(entries.map(f).filter((x): x is string => !!x))].sort();
    return {
      providers: values((x) => x.selection.instanceId),
      models: values((x) => x.selection.modelId),
      purposes: values((x) => x.purpose),
      providerModels: this.providers().flatMap((p) =>
        p.models.map((model) => ({ provider: p.id, model })),
      ),
      projects: this.catalog().projects,
      threads: this.catalog().threads,
    };
  }
  private report(r: PluginHttpRequest) {
    const from = this.date(r.query.from),
      to = this.date(r.query.to),
      providerId = r.query.provider ?? r.query.providerId,
      modelId = r.query.model ?? r.query.modelId,
      purpose = r.query.purpose,
      threadId = r.query.threadId,
      projectId = r.query.projectId;
    const entries = this.entries().filter(
      (x) =>
        (!from || x.createdAt >= from) &&
        (!to || x.createdAt <= to) &&
        (!providerId || x.selection.instanceId === providerId) &&
        (!modelId || x.selection.modelId === modelId) &&
        (!purpose || x.purpose === purpose) &&
        (!threadId ||
          (x.owner.moduleId === "runtime" &&
            x.owner.entityType === "thread" &&
            x.owner.entityId === threadId)) &&
        (!projectId ||
          this.services.relationships?.get(x.owner.entityId as never)
            ?.projectId === projectId),
    );
    const rates = new Map(
      this.repo
        .list<UsageRate>("rate/")
        .map((x) => [`${x.value.providerId}\0${x.value.modelId}`, x.value]),
    );
    const rows = entries.map((x) => {
      const rate = rates.get(
          `${x.selection.instanceId}\0${x.selection.modelId}`,
        ),
        usage = x.usage,
        input = usage.inputTokens,
        output = usage.outputTokens,
        cached = usage.cachedInputTokens ?? 0,
        cacheWrite = usage.cacheWriteTokens ?? 0,
        threadId =
          x.owner.moduleId === "runtime" && x.owner.entityType === "thread"
            ? x.owner.entityId
            : null;
      const projectId = threadId
        ? (this.services.relationships?.get(threadId as never)?.projectId ??
          null)
        : null;
      const cost =
        rate && input !== undefined && output !== undefined && cached <= input
          ? (Math.max(0, input - cached) * rate.inputPerMillion) / 1_000_000 +
            (cached * (rate.cachedInputPerMillion ?? rate.inputPerMillion)) /
              1_000_000 +
            (output * rate.outputPerMillion) / 1_000_000 +
            (cacheWrite * (rate.cacheWritePerMillion ?? rate.inputPerMillion)) /
              1_000_000
          : null;
      return {
        invocationId: x.invocationId,
        owner: x.owner,
        providerId: x.selection.instanceId,
        provider: x.selection.instanceId,
        modelId: x.selection.modelId,
        model: x.selection.modelId,
        purpose: x.purpose,
        primary: x.primary,
        kind: x.primary ? "main" : "auxiliary",
        threadId,
        projectId,
        createdAt: x.createdAt,
        status: "completed",
        usage,
        attempts: [],
        cost,
        estimatedCost: cost,
        currency: rate?.currency ?? null,
        rateKnown: cost !== null,
        coverage: Object.fromEntries(
          [
            "inputTokens",
            "outputTokens",
            "cachedInputTokens",
            "cacheWriteTokens",
            "reasoningTokens",
          ].map((k) => [
            k,
            { reported: typeof usage[k] === "number" ? 1 : 0, total: 1 },
          ]),
        ),
      };
    });
    const totals = rows.reduce(
      (o, x) => {
        o.calls++;
        for (const key of [
          "inputTokens",
          "outputTokens",
          "totalTokens",
          "cachedInputTokens",
          "cacheWriteTokens",
          "reasoningTokens",
        ] as const)
          o[key] += x.usage[key] ?? 0;
        if (x.cost !== null) {
          o.estimatedCost += x.cost;
          o.costKnown++;
        }
        return o;
      },
      {
        calls: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        cachedInputTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        estimatedCost: 0,
        costKnown: 0,
      },
    );
    const coverage = Object.fromEntries(
      [
        "inputTokens",
        "outputTokens",
        "cachedInputTokens",
        "reasoningTokens",
      ].map((k) => [
        k,
        {
          reported: rows.filter((x) => typeof x.usage[k] === "number").length,
          total: rows.length,
        },
      ]),
    );
    const groups = {
      thread: this.group(rows, (x) => x.threadId),
      project: this.group(rows, (x) => x.projectId),
      provider: this.group(rows, (x) => x.provider),
      model: this.group(rows, (x) => x.model),
      purpose: this.group(rows, (x) => x.purpose),
      day: this.group(rows, (x) => x.createdAt.slice(0, 10)),
    };
    const counts = {
      completedMainCalls: rows.filter((x) => x.primary).length,
      auxiliaryCalls: rows.filter((x) => !x.primary).length,
    };
    return {
      filters: {
        from: from ?? null,
        to: to ?? null,
        providerId: providerId ?? null,
        modelId: modelId ?? null,
        purpose: purpose ?? null,
        threadId: threadId ?? null,
        projectId: projectId ?? null,
      },
      rows,
      totals,
      coverage,
      counts,
      groups,
      rates: this.rateViews(),
    };
  }
  private group<
    T extends {
      usage: Record<string, number | undefined>;
      coverage?: Record<string, { reported: number; total: number }>;
    },
  >(rows: T[], keyOf: (row: T) => string | null | undefined) {
    const groups = new Map<string, T[]>();
    for (const row of rows) {
      const key = keyOf(row);
      if (!key) continue;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    return [...groups].map(([key, items]) => ({
      key,
      totals: {
        inputTokens: items.reduce((n, x) => n + (x.usage.inputTokens ?? 0), 0),
        outputTokens: items.reduce(
          (n, x) => n + (x.usage.outputTokens ?? 0),
          0,
        ),
      },
      coverage: {
        inputTokens: {
          reported: items.filter((x) => typeof x.usage.inputTokens === "number")
            .length,
          total: items.length,
        },
        outputTokens: {
          reported: items.filter(
            (x) => typeof x.usage.outputTokens === "number",
          ).length,
          total: items.length,
        },
      },
    }));
  }
  private rateViews() {
    return this.repo.list<UsageRate>("rate/").map((x) => ({
      id: x.value.id ?? `${x.value.providerId}/${x.value.modelId}`,
      provider: x.value.providerId,
      model: x.value.modelId,
      currency: x.value.currency,
      inputPerMillion: x.value.inputPerMillion,
      outputPerMillion: x.value.outputPerMillion,
      cachedInputPerMillion: x.value.cachedInputPerMillion ?? null,
      cacheWritePerMillion: x.value.cacheWritePerMillion ?? null,
      revision: x.value.revision,
    }));
  }
  private entries(): InvocationUsage[] {
    return (this.services.modelsUsage?.() ?? []).filter(
      (x): x is InvocationUsage =>
        !!x &&
        typeof x === "object" &&
        typeof (x as InvocationUsage).invocationId === "string" &&
        !!(x as InvocationUsage).selection &&
        !!(x as InvocationUsage).owner &&
        !!(x as InvocationUsage).usage,
    );
  }
  private putRate(r: PluginHttpRequest) {
    this.user(r);
    const payload = r.body.rate ?? r.body,
      input = validRate(payload),
      key = `rate/${encodeURIComponent(input.providerId)}/${encodeURIComponent(input.modelId)}`;
    return this.command(r.context, { kind: "put_rate", input }, () => {
      const old = this.repo.get<UsageRate>(key),
        expected = r.body.expectedRevision;
      if (old && expected !== old.value.revision)
        throw new DomainError(
          "conflict",
          "usage.rate_revision",
          "Rate changed; reload it before updating.",
        );
      const rate: UsageRate = {
        ...input,
        updatedAt: new Date().toISOString(),
        revision: old ? next(old.value.revision) : ("1" as Revision),
      };
      this.repo.put(key, rate, old?.revision ?? null);
      this.services.persistence.audit.record({
        owner: {
          moduleId: pluginId,
          entityType: "rate",
          entityId: `${input.providerId}/${input.modelId}`,
        },
        eventType: "usage.rate.updated",
        operationId: r.context.operationId,
        actor: r.actor,
        summary: { currency: rate.currency, revision: rate.revision },
        notification: { type: "plugin.updated", pluginId },
        usageClass: "control",
      });
      return rate;
    });
  }
  private deleteRate(r: PluginHttpRequest) {
    this.user(r);
    const wanted = String(r.body.id ?? r.query.id ?? ""),
      stored = this.repo
        .list<UsageRate>("rate/")
        .find(
          (x) =>
            x.value.id === wanted ||
            `${x.value.providerId}/${x.value.modelId}` === wanted,
        ),
      providerId = String(r.query.providerId ?? stored?.value.providerId ?? ""),
      modelId = String(r.query.modelId ?? stored?.value.modelId ?? ""),
      key = `rate/${encodeURIComponent(providerId)}/${encodeURIComponent(modelId)}`;
    return this.command(
      r.context,
      { kind: "delete_rate", id: wanted, providerId, modelId },
      () => {
        const old = this.repo.get<UsageRate>(key);
        if (!old) return { deleted: false };
        if (
          r.query.expectedRevision &&
          r.query.expectedRevision !== old.value.revision
        )
          throw new DomainError(
            "conflict",
            "usage.rate_revision",
            "Rate changed; reload it before deleting.",
          );
        this.repo.delete(key, old.revision);
        this.services.persistence.audit.record({
          owner: {
            moduleId: pluginId,
            entityType: "rate",
            entityId: `${providerId}/${modelId}`,
          },
          eventType: "usage.rate.deleted",
          operationId: r.context.operationId,
          actor: r.actor,
          notification: { type: "plugin.updated", pluginId },
          usageClass: "control",
        });
        return { deleted: true };
      },
    );
  }
  private date(v: string | undefined) {
    if (!v) return undefined;
    const t = Date.parse(v);
    if (!Number.isFinite(t))
      throw new DomainError(
        "validation",
        "usage.date_invalid",
        "Date filter must be an ISO date or timestamp.",
      );
    return new Date(t).toISOString();
  }
  private user(r: PluginHttpRequest) {
    if (r.actor.kind !== "user")
      throw new DomainError(
        "forbidden",
        "usage.user_only",
        "Only a user can change usage rates.",
      );
  }
  private command<T>(ctx: CommandContext, intent: unknown, run: () => T) {
    const key = `receipt/${ctx.operationId}`;
    try {
      const digest = commandIntentDigest(
        ctx,
        intent,
        this.services.persistence.authority,
      ).value;
      return this.services.persistence.transaction(() => {
        const old = this.repo.get<{
          digest: string;
          reply: import("../contracts/common.js").CommandReply<T>;
        }>(key)?.value;
        if (old) {
          if (old.digest !== digest)
            throw new DomainError(
              "conflict",
              "operation.intent_conflict",
              "Operation ID used for another rate update.",
            );
          return {
            ...old.reply,
            duplicate: true,
          } as import("../contracts/common.js").CommandReply<T>;
        }
        try {
          const value = this.services.persistence.transaction(run),
            reply: import("../contracts/common.js").CommandReply<T> = {
              kind: "committed",
              operation: {
                owner: {
                  moduleId: pluginId,
                  entityType: "operation",
                  entityId: ctx.operationId,
                },
                operationId: ctx.operationId,
              },
              value,
              duplicate: false,
            };
          this.repo.put(key, { digest, reply }, null);
          return reply;
        } catch (e) {
          const reply: import("../contracts/common.js").CommandReply<T> = {
            kind: "rejected",
            error: asContractError(e),
          };
          this.repo.put(key, { digest, reply }, null);
          return reply;
        }
      });
    } catch (e) {
      return { kind: "rejected" as const, error: asContractError(e) };
    }
  }
}
