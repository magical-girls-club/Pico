import type { JsonObject } from "../contracts/common.js";
import type {
  PluginHttpRequest,
  PluginRuntime,
  PluginServices,
} from "./contracts.js";
import { DomainError } from "../codec/errors.js";

export class McpManagementPlugin {
  readonly runtime: PluginRuntime;
  constructor(private readonly services: PluginServices) {
    this.runtime = {
      manifest: {
        pluginId: "pico.mcp",
        pluginVersion: "1.0.0",
        hostApi: { name: "pico.plugin-host", major: 1 },
        entrypoints: { runtime: "builtin:mcp" },
        capabilities: ["integrations.mcp.manage", "integrations.mcp.read"],
        stateSchemas: [],
        contributions: [{ kind: "panel", id: "mcp-servers" }],
      },
      contributions: {
        panels: [
          {
            id: "mcp-servers",
            label: "MCP servers",
            placement: "settings",
            schema: { type: "object", additionalProperties: false },
          },
        ],
      },
      routes: [
        {
          method: "GET",
          path: "/servers",
          capability: "integrations.mcp.read",
          handle: () => this.list(),
        },
        {
          method: "POST",
          path: "/servers",
          capability: "integrations.mcp.manage",
          handle: (r) => this.create(r),
        },
        {
          method: "PUT",
          path: "/servers",
          capability: "integrations.mcp.manage",
          handle: (r) => this.update(r),
        },
        {
          method: "DELETE",
          path: "/servers",
          capability: "integrations.mcp.manage",
          handle: (r) => this.remove(r),
        },
        {
          method: "POST",
          path: "/start",
          capability: "integrations.mcp.manage",
          handle: (r) => this.start(r),
        },
        {
          method: "POST",
          path: "/stop",
          capability: "integrations.mcp.manage",
          handle: (r) => this.stop(r),
        },
        {
          method: "PUT",
          path: "/visibility",
          capability: "integrations.mcp.manage",
          handle: (r) => this.visibility(r),
        },
      ],
    };
  }
  private list() {
    return (
      this.services.integrations?.mcpAdmin?.list() ??
      this.services.integrations?.mcp?.list() ??
      []
    );
  }
  private create(r: PluginHttpRequest) {
    this.user(r);
    return this.admin().create(r.context, r.body);
  }
  private update(r: PluginHttpRequest) {
    this.user(r);
    return this.admin().update(r.context, this.serverId(r), r.body);
  }
  private remove(r: PluginHttpRequest) {
    this.user(r);
    return this.admin().remove(r.context, this.serverId(r));
  }
  private start(r: PluginHttpRequest) {
    this.user(r);
    return this.admin().start(r.context, this.serverId(r), r.body);
  }
  private stop(r: PluginHttpRequest) {
    this.user(r);
    return this.admin().stop(r.context, this.serverId(r));
  }
  private visibility(r: PluginHttpRequest) {
    this.user(r);
    if (typeof r.body.visibleByDefault !== "boolean")
      throw new DomainError(
        "validation",
        "mcp.visibility",
        "visibleByDefault must be boolean.",
      );
    return this.admin().setVisibility(r.context, this.serverId(r), {
      visibleByDefault: r.body.visibleByDefault,
    } as JsonObject);
  }
  private admin() {
    const value = this.services.integrations?.mcpAdmin;
    if (!value)
      throw new DomainError(
        "unavailable",
        "mcp.management_unavailable",
        "MCP server management is unavailable.",
      );
    return value;
  }
  private serverId(r: PluginHttpRequest) {
    const value = r.query.serverId ?? r.body.serverId;
    if (typeof value !== "string" || !value)
      throw new DomainError(
        "validation",
        "mcp.server_id",
        "serverId is required.",
      );
    return value;
  }
  private user(r: PluginHttpRequest) {
    if (r.actor.kind !== "user")
      throw new DomainError(
        "forbidden",
        "mcp.user_only",
        "Only a user can manage MCP servers.",
      );
  }
}

export class QqManagementPlugin {
  readonly runtime: PluginRuntime;
  constructor(private readonly services: PluginServices) {
    this.runtime = {
      manifest: {
        pluginId: "pico.qq-adapter",
        pluginVersion: "1.0.0",
        hostApi: { name: "pico.plugin-host", major: 1 },
        entrypoints: { runtime: "builtin:qq", ui: "index.html" },
        uiAssetsRoot: "ui/pico.qq-adapter",
        capabilities: ["integrations.qq.manage", "integrations.qq.read"],
        stateSchemas: [],
        contributions: [{ kind: "panel", id: "qq-integration" }],
      },
      contributions: {
        panels: [
          {
            id: "qq-integration",
            label: "QQ integration",
            placement: "settings",
            schema: { type: "object", additionalProperties: false },
          },
        ],
        ui: [
          {
            entryId: "webui",
            entry: "webui",
            entrypoint: "index.html",
            id: "settings",
            label: "QQ adapter",
            description: "Configure QQ message integration.",
            placement: "settings",
            page: { id: "settings", group: "Integrations" },
          },
        ],
      },
      routes: [
        {
          method: "GET",
          path: "/status",
          capability: "integrations.qq.read",
          handle: () => this.qq().status(),
        },
        {
          method: "GET",
          path: "/config",
          capability: "integrations.qq.read",
          handle: () => this.settings(),
        },
        {
          method: "PUT",
          path: "/config",
          capability: "integrations.qq.manage",
          handle: (r) => this.configure(r),
        },
        {
          method: "POST",
          path: "/reconnect",
          capability: "integrations.qq.manage",
          handle: (r) => this.reconnect(r),
        },
      ],
    };
  }
  private settings() {
    const adapter = this.qq(),
      current = adapter.configuration?.() ?? {},
      status = adapter.status() as Record<string, unknown>,
      template = (
        current.executorTemplate && typeof current.executorTemplate === "object"
          ? current.executorTemplate
          : {}
      ) as Record<string, unknown>,
      serverList = this.services.integrations?.mcp?.list() ?? [];
    const config = {
      projectId: String(current.projectId ?? ""),
      executorKind: String(template.kind ?? "container"),
      mcpServerId: String(current.snowlumaServerId ?? ""),
      websocketUrl: String(current.endpoint ?? ""),
      accessToken: "",
      clearAccessToken: false,
      tokenConfigured: current.hasAccessToken === true,
      acceptPrivate: current.privateEnabled === true,
      acceptGroups: current.groupEnabled === true,
      privateUserIds: Array.isArray(current.privateAllowlist)
        ? current.privateAllowlist.join("\n")
        : "",
      groupIds: Array.isArray(current.groupAllowlist)
        ? current.groupAllowlist.join("\n")
        : "",
    };
    return {
      config,
      projects: (this.services.projects.list?.() ?? []).map((p) => ({
        id: p.id,
        name: p.name,
        workspacePath: p.workspacePath ?? "",
      })),
      mcpServers: serverList,
      status: {
        state: status.status ?? "stopped",
        connectedAt: status.connectedAt ?? null,
        receivedMessages:
          typeof status.receivedMessages === "number"
            ? status.receivedMessages
            : 0,
        messageEventsSeen:
          typeof status.messageEventsSeen === "number"
            ? status.messageEventsSeen
            : 0,
        lastMessageEventAt:
          typeof status.lastMessageEventAt === "string"
            ? status.lastMessageEventAt
            : null,
        lastMessagePostType:
          typeof status.lastMessagePostType === "string"
            ? status.lastMessagePostType
            : null,
        lastMessageType:
          typeof status.lastMessageType === "string"
            ? status.lastMessageType
            : null,
        lastMessageOutcome:
          typeof status.lastMessageOutcome === "string"
            ? status.lastMessageOutcome
            : null,
        lastMessageErrorCode:
          typeof status.lastMessageErrorCode === "string"
            ? status.lastMessageErrorCode
            : null,
        lastError: status.lastError ?? null,
        lastWarning:
          typeof status.reconnectAttempt === "number" &&
          status.reconnectAttempt > 0
            ? `Reconnect attempt ${status.reconnectAttempt}`
            : null,
      },
    };
  }
  private configure(r: PluginHttpRequest) {
    if (r.actor.kind !== "user")
      throw new DomainError(
        "forbidden",
        "qq.user_only",
        "Only a user can configure QQ integration.",
      );
    const adapter = this.qq();
    if (!adapter.configureWithContext)
      throw new DomainError(
        "unavailable",
        "qq.configuration_unavailable",
        "Authenticated QQ configuration is unavailable.",
      );
    const old = adapter.configuration?.() ?? {},
      executorTemplate = {
        ...(old.executorTemplate && typeof old.executorTemplate === "object"
          ? (old.executorTemplate as JsonObject)
          : {}),
        kind:
          typeof r.body.executorKind === "string"
            ? r.body.executorKind
            : "container",
      },
      body: JsonObject = {
        projectId: typeof r.body.projectId === "string" ? r.body.projectId : "",
        executorTemplate,
        snowlumaServerId:
          typeof r.body.mcpServerId === "string" ? r.body.mcpServerId : "",
        endpoint:
          typeof r.body.websocketUrl === "string" ? r.body.websocketUrl : "",
        privateEnabled: r.body.acceptPrivate === true,
        groupEnabled: r.body.acceptGroups === true,
        privateAllowlist: this.idList(r.body.privateUserIds),
        groupAllowlist: this.idList(r.body.groupIds),
        ...(typeof r.body.accessToken === "string" && r.body.accessToken
          ? { accessToken: r.body.accessToken }
          : {}),
        ...(r.body.clearAccessToken === true ? { clearAccessToken: true } : {}),
      };
    const result = adapter.configureWithContext(r.context, body);
    if (result.kind === "rejected")
      throw new DomainError(
        result.error.category,
        result.error.code,
        result.error.message,
      );
    return this.settings();
  }
  private reconnect(r: PluginHttpRequest) {
    this.user(r);
    const adapter = this.qq();
    if (!adapter.reconnect)
      throw new DomainError(
        "unavailable",
        "qq.reconnect_unavailable",
        "QQ reconnect is unavailable.",
      );
    const result = adapter.reconnect(r.context);
    if (result instanceof Promise)
      return result.then((reply) => {
        if (reply.kind === "rejected")
          throw new DomainError(
            reply.error.category,
            reply.error.code,
            reply.error.message,
          );
        return this.settings();
      });
    if (result.kind === "rejected")
      throw new DomainError(
        result.error.category,
        result.error.code,
        result.error.message,
      );
    return this.settings();
  }
  private idList(value: unknown) {
    if (typeof value !== "string") return [];
    return [
      ...new Set(
        value
          .split(/[\r\n,]+/)
          .map((x) => x.trim())
          .filter(Boolean),
      ),
    ].slice(0, 1000);
  }
  private user(r: PluginHttpRequest) {
    if (r.actor.kind !== "user")
      throw new DomainError(
        "forbidden",
        "qq.user_only",
        "Only a user can manage QQ integration.",
      );
  }
  private qq() {
    const value = this.services.integrations?.qq;
    if (!value)
      throw new DomainError(
        "unavailable",
        "qq.integration_unavailable",
        "QQ integration is unavailable.",
      );
    return value;
  }
}
