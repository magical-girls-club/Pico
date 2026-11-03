import type { OwnerRef } from "../contracts/common.js";
import type {
  PluginHttpRequest,
  PluginRuntime,
  PluginServices,
} from "./contracts.js";
import { DomainError } from "../codec/errors.js";
import { PermissionService } from "./permissions.js";

const threadOwner = (threadId: string): OwnerRef => ({
  moduleId: "runtime",
  entityType: "thread",
  entityId: threadId,
});
function text(value: unknown, label: string) {
  if (typeof value !== "string" || !value)
    throw new DomainError(
      "validation",
      "permission.input_invalid",
      `${label} is required.`,
    );
  return value;
}
export class PermissionsPlugin {
  readonly runtime: PluginRuntime;
  constructor(
    private readonly services: PluginServices,
    private readonly permissions: PermissionService,
  ) {
    this.runtime = {
      manifest: {
        pluginId: "pico.permissions",
        pluginVersion: "1.0.0",
        hostApi: { name: "pico.plugin-host", major: 1 },
        entrypoints: { runtime: "builtin:permissions", ui: "index.html" },
        uiAssetsRoot: "ui/pico.permissions",
        capabilities: [
          "plugin.state.read",
          "plugin.state.write",
          "permissions.review",
        ],
        stateSchemas: [],
        modelCalls: [
          { purpose: "permission.auto_review", selectionMode: "fixed" },
        ],
        contributions: [{ kind: "panel", id: "permissions" }],
      },
      contributions: {
        panels: [
          {
            id: "permissions",
            label: "Permissions",
            placement: "settings",
            schema: { type: "object", additionalProperties: false },
          },
        ],
        ui: [
          {
            entryId: "webui",
            entry: "webui",
            entrypoint: "index.html",
            id: "tool-permissions",
            slot: "thread.toolbar",
            label: "Permissions",
            component: "ToolPermissions",
            placement: "thread-toolbar",
            supportsPopover: true,
          },
          {
            entryId: "webui",
            entry: "webui",
            entrypoint: "index.html",
            id: "child-thread-approvals",
            slot: "thread.card",
            label: "Child Thread approvals",
            component: "ChildThreadApprovals",
            placement: "child-thread-approvals",
            supportsPopover: true,
          },
          {
            entryId: "webui",
            entry: "webui",
            entrypoint: "index.html",
            id: "mcp-server-permissions",
            slot: "mcp.server.card",
            label: "MCP server permissions",
            component: "McpServerPermissions",
            placement: "mcp-server-permissions",
            supportsPopover: true,
          },
          {
            entryId: "webui",
            entry: "webui",
            entrypoint: "index.html",
            id: "permission-result-actions",
            slot: "tool.result",
            label: "Permission decision",
            component: "PermissionResultActions",
            placement: "tool-result-actions",
            supportsPopover: true,
          },
          {
            entryId: "webui",
            entry: "webui",
            entrypoint: "index.html",
            id: "PermissionsPage",
            label: "Permissions",
            placement: "settings",
            page: { id: "permissions", group: "Security" },
          },
        ],
      },
      routes: [
        {
          method: "GET",
          path: "/threads",
          capability: "plugin.state.read",
          handle: (r) => this.threads(r),
        },
        {
          method: "GET",
          path: "/mcp-servers",
          capability: "plugin.state.read",
          handle: () => this.mcpServers(),
        },
        {
          method: "PUT",
          path: "/mcp-servers",
          capability: "plugin.state.write",
          handle: (r) => this.mcpServerPut(r),
        },
        {
          method: "GET",
          path: "/rules",
          capability: "plugin.state.read",
          handle: (r) => this.rulesGet(r),
        },
        {
          method: "PUT",
          path: "/rules",
          capability: "plugin.state.write",
          handle: (r) => this.rulesPut(r),
        },
        {
          method: "GET",
          path: "/reviewer",
          capability: "plugin.state.read",
          handle: (r) => this.reviewerGet(r),
        },
        {
          method: "PUT",
          path: "/reviewer",
          capability: "plugin.state.write",
          handle: (r) => this.reviewerPut(r),
        },
        {
          method: "PUT",
          path: "/reviewer-denials",
          capability: "plugin.state.write",
          handle: (r) => this.reviewerDenialsPut(r),
        },
        {
          method: "GET",
          path: "/approvals",
          capability: "plugin.state.read",
          handle: (r) => this.approvals(r),
        },
        {
          method: "POST",
          path: "/approvals",
          capability: "permissions.review",
          handle: (r) => this.decide(r),
        },
        {
          method: "POST",
          path: "/child-auto-review",
          capability: "plugin.state.write",
          handle: (r) => this.childAutoReview(r),
        },
      ],
    };
  }
  private threads(r: PluginHttpRequest) {
    const threadId = text(r.query.threadId, "threadId"),
      rules = this.permissions.rules(threadOwner(threadId)),
      policy = this.permissions.reviewerPolicy(threadId) ?? {
        enabled: false,
        denyWithoutApproval: false,
      };
    const tools = (this.services.toolCatalog?.() ?? []).map((descriptor) => {
      const rule = rules.find(
        (x) => x.toolId === descriptor.toolId || x.toolId === descriptor.name,
      );
      return {
        name: descriptor.name,
        description: descriptor.description,
        policy:
          rule?.effect === "allow"
            ? "allow"
            : rule?.effect === "deny"
              ? "deny"
              : "ask",
      };
    });
    const approvals = (
      this.permissions.listApprovals?.({ threadId, status: "pending" }) ?? []
    ).map((a) => ({
      ...a,
      threadId,
      toolName: a.toolId.split(".").at(-1) ?? a.toolId,
    }));
    const descendantApprovals = [] as Array<Record<string, unknown>>;
    const visit = (parent: string, depth: number) => {
      if (depth > 16) return;
      for (const child of this.services.relationships?.children(
        parent as import("../contracts/common.js").ThreadId,
      ) ?? []) {
        for (const a of this.permissions.listApprovals?.({
          threadId: child.threadId,
          status: "pending",
        }) ?? [])
          descendantApprovals.push({
            ...a,
            threadTitle: child.title,
            toolName: a.toolId.split(".").at(-1) ?? a.toolId,
            autoReview:
              this.permissions.reviewerPolicy(child.threadId)?.enabled === true,
            autoReviewDenials:
              this.permissions.reviewerPolicy(child.threadId)
                ?.denyWithoutApproval === true,
          });
        visit(child.threadId, depth + 1);
      }
    };
    visit(threadId, 0);
    return {
      threadId,
      tools,
      approvals,
      descendantApprovals,
      autoReview: policy.enabled,
      autoReviewDenials: policy.denyWithoutApproval,
    };
  }
  private mcpServers() {
    const listed = this.services.integrations?.mcp?.list() ?? [];
    const allowedMcpServers = Object.fromEntries(
      listed
        .filter(
          (item): item is Record<string, unknown> =>
            !!item &&
            typeof item === "object" &&
            !Array.isArray(item) &&
            typeof (item as Record<string, unknown>).id === "string",
        )
        .map((item) => [
          String(item.id),
          this.permissions.mcpServerAllowed(String(item.id)),
        ]),
    );
    return { allowedMcpServers };
  }
  private mcpServerPut(r: PluginHttpRequest) {
    if (r.actor.kind !== "user")
      throw new DomainError(
        "forbidden",
        "permission.mcp_server_actor",
        "Only a user can change MCP server permissions.",
      );
    const serverId = text(r.body.serverId, "serverId");
    if (typeof r.body.enabled !== "boolean")
      throw new DomainError(
        "validation",
        "permission.mcp_server_enabled",
        "enabled must be boolean.",
      );
    return this.permissions.setMcpServerAllowed(
      r.context,
      serverId,
      r.body.enabled,
    );
  }
  private rulesGet(r: PluginHttpRequest) {
    const threadId = text(r.query.threadId, "threadId");
    return { threadId, rules: this.permissions.rules(threadOwner(threadId)) };
  }
  private rulesPut(r: PluginHttpRequest) {
    if (r.actor.kind !== "user")
      throw new DomainError(
        "forbidden",
        "permission.rules_actor",
        "Only a user can change permission rules.",
      );
    const threadId = text(r.body.threadId, "threadId");
    const current = this.permissions.rules(threadOwner(threadId));
    let next = current;
    if (Array.isArray(r.body.rules))
      next = r.body
        .rules as unknown as import("./contracts.js").PermissionRule[];
    else if (
      typeof r.body.toolName === "string" &&
      ["allow", "ask", "deny"].includes(String(r.body.policy))
    ) {
      const descriptor = this.services
        .toolCatalog?.()
        .find((x) => x.name === r.body.toolName);
      const toolId = descriptor?.toolId ?? r.body.toolName;
      next = current.filter((x) => x.toolId !== toolId);
      if (r.body.policy !== "ask")
        next.push({
          toolId,
          effect: r.body.policy as "allow" | "deny",
          source: "user",
          createdAt: new Date().toISOString(),
        });
    } else
      throw new DomainError(
        "validation",
        "permission.rules_invalid",
        "Provide rules or toolName and policy.",
      );
    const expected =
      typeof r.body.expectedRevision === "string"
        ? (r.body.expectedRevision as import("../contracts/common.js").Revision)
        : undefined;
    return this.permissions.setRules(r.context, {
      scope: threadOwner(threadId),
      rules: next,
      ...(expected ? { expectedRevision: expected } : {}),
    });
  }
  private reviewerGet(r: PluginHttpRequest) {
    const threadId = text(r.query.threadId, "threadId");
    return {
      threadId,
      policy: this.permissions.reviewerPolicy(threadId) ?? {
        enabled: false,
        denyWithoutApproval: false,
      },
    };
  }
  private reviewerPut(r: PluginHttpRequest) {
    if (r.actor.kind !== "user")
      throw new DomainError(
        "forbidden",
        "permission.reviewer_actor",
        "Only a user can change reviewer settings.",
      );
    const threadId = text(r.body.threadId, "threadId");
    if (
      typeof r.body.enabled !== "boolean" ||
      typeof r.body.denyWithoutApproval !== "boolean"
    )
      throw new DomainError(
        "validation",
        "permission.reviewer_invalid",
        "enabled and denyWithoutApproval must be booleans.",
      );
    return this.permissions.configureReviewer(r.context, {
      threadId,
      enabled: r.body.enabled,
      denyWithoutApproval: r.body.denyWithoutApproval,
      ...(typeof r.body.expectedRevision === "string"
        ? {
            expectedRevision: r.body
              .expectedRevision as import("../contracts/common.js").Revision,
          }
        : {}),
    });
  }
  private approvals(r: PluginHttpRequest) {
    const threadId =
        typeof r.query.threadId === "string" ? r.query.threadId : undefined,
      status =
        typeof r.query.status === "string"
          ? (r.query.status as import("./contracts.js").ApprovalView["status"])
          : undefined;
    if (
      r.query.status &&
      !["pending", "allowed", "denied", "cancelled", "expired"].includes(
        r.query.status,
      )
    )
      throw new DomainError(
        "validation",
        "permission.status_invalid",
        "Unknown approval status.",
      );
    return this.permissions.listApprovals({
      ...(threadId ? { threadId } : {}),
      ...(status ? { status } : {}),
    });
  }
  private decide(r: PluginHttpRequest) {
    if (r.actor.kind !== "user")
      throw new DomainError(
        "forbidden",
        "permission.approval_decider",
        "Only a user can decide an approval.",
      );
    let approvalId =
      typeof r.body.approvalId === "string" ? r.body.approvalId : "";
    if (!approvalId && typeof r.body.executionId === "string")
      approvalId =
        this.permissions
          .listApprovals?.()
          .find(
            (x) =>
              x.executionId === r.body.executionId && x.status === "pending",
          )?.approvalId ?? "";
    if (!approvalId)
      throw new DomainError(
        "not_found",
        "permission.approval_missing",
        "Pending approval was not found.",
      );
    if (r.body.decision === "cancel")
      return this.permissions.cancel(r.context, approvalId);
    const decision =
      r.body.allow === false
        ? "deny"
        : r.body.allow === true && r.body.rememberForThread === true
          ? "allow_remember"
          : r.body.allow === true
            ? "allow_once"
            : r.body.rememberForThread === true
              ? "allow_remember"
              : r.body.decision;
    if (!["allow_once", "allow_remember", "deny"].includes(String(decision)))
      throw new DomainError(
        "validation",
        "permission.decision_invalid",
        "Unknown approval decision.",
      );
    const result = this.permissions.decide(r.context, {
      approvalId,
      decision: decision as "allow_once" | "allow_remember" | "deny",
      ...(typeof r.body.expectedRevision === "string"
        ? {
            expectedRevision: r.body
              .expectedRevision as import("../contracts/common.js").Revision,
          }
        : {}),
    });
    if (result.kind === "committed" && r.body.rememberForThread === true) {
      const target = this.permissions.query(approvalId);
      if (target.kind === "found") {
        const scope = threadOwner(target.value.threadId),
          rules = this.permissions.rules(scope),
          toolId = target.value.toolId,
          next = rules.filter((x) => x.toolId !== toolId);
        next.push({
          toolId,
          effect: "allow",
          source: "user",
          createdAt: new Date().toISOString(),
        });
        this.permissions.setRules(r.context, { scope, rules: next });
      }
    }
    return result;
  }
  private childAutoReview(r: PluginHttpRequest) {
    if (r.actor.kind !== "user")
      throw new DomainError(
        "forbidden",
        "permission.reviewer_actor",
        "Only a user can change reviewer settings.",
      );
    const parentId =
      typeof r.body.parentThreadId === "string" ? r.body.parentThreadId : "";
    const executionId =
      typeof r.body.executionId === "string" ? r.body.executionId : "";
    const approval = this.permissions
      .listApprovals?.()
      .find((x) => x.executionId === executionId && x.status === "pending");
    if (parentId && approval) {
      const parent = this.services.relationships?.get(
        parentId as import("../contracts/common.js").ThreadId,
      );
      const child = this.services.relationships?.get(
        approval.threadId as import("../contracts/common.js").ThreadId,
      );
      if (
        !parent ||
        !child ||
        parent.ownerPrincipalId !== r.actor.principalId ||
        child.parentThreadId !== parentId
      )
        throw new DomainError(
          "forbidden",
          "permission.child_scope",
          "Approval is outside the current Child Thread tree.",
        );
      return this.permissions.configureReviewer(r.context, {
        threadId: approval.threadId,
        enabled: true,
        denyWithoutApproval: true,
      });
    }
    const threadId = text(r.body.threadId, "threadId");
    return this.permissions.configureReviewer(r.context, {
      threadId,
      enabled: r.body.enabled !== false,
      denyWithoutApproval: true,
      ...(typeof r.body.expectedRevision === "string"
        ? {
            expectedRevision: r.body
              .expectedRevision as import("../contracts/common.js").Revision,
          }
        : {}),
    });
  }
  private reviewerDenialsPut(r: PluginHttpRequest) {
    if (r.actor.kind !== "user")
      throw new DomainError(
        "forbidden",
        "permission.reviewer_actor",
        "Only a user can change reviewer settings.",
      );
    const threadId = text(r.body.threadId, "threadId"),
      old: {
        enabled: boolean;
        denyWithoutApproval: boolean;
        revision?: import("../contracts/common.js").Revision;
      } = this.permissions.reviewerPolicy(threadId) ?? {
        enabled: false,
        denyWithoutApproval: false,
      };
    if (typeof r.body.enabled !== "boolean")
      throw new DomainError(
        "validation",
        "permission.reviewer_invalid",
        "enabled must be boolean.",
      );
    return this.permissions.configureReviewer(r.context, {
      threadId,
      enabled: old.enabled,
      denyWithoutApproval: r.body.enabled,
      ...(old.revision ? { expectedRevision: old.revision } : {}),
    });
  }
}
