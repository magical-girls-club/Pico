import WebSocket from "ws";
import type {
  ActorRef,
  CommandContext,
  CommandReply,
  JsonObject,
  ThreadId,
} from "../contracts/common.js";
import type { Persistence, OwnerRepository } from "../contracts/persistence.js";
import type { ThreadCoordinatorPort } from "../runtime/contracts.js";
import type { QqPort } from "../plugins/contracts.js";
import type { IntegrationSecrets } from "./mcp.js";
import { digestJson } from "../codec/digest.js";
import { commandIntentDigest } from "../codec/intent.js";
import { DomainError, asContractError } from "../codec/errors.js";

export interface QqConfig {
  projectId: string;
  executorTemplate: JsonObject;
  snowlumaServerId?: string;
  endpoint: string;
  privateEnabled: boolean;
  groupEnabled: boolean;
  privateAllowlist: string[];
  groupAllowlist: string[];
  accountId?: string;
  accessTokenRef?: string;
  accessTokenRevision?: string;
}
export interface OneBotMessageEvent {
  post_type: "message";
  message_type: "private" | "group";
  message_id?: string | number;
  user_id: string | number;
  group_id?: string | number;
  time?: number;
  message?: string | Array<{ type: string; data?: Record<string, unknown> }>;
}
export interface QqRoute {
  threadId: ThreadId;
  projectId: string;
  chatId: string;
  accountId: string;
  messageId: string;
  replyTarget: JsonObject;
}
export interface QqAdapterOptions {
  persistence: Persistence;
  threads: () => ThreadCoordinatorPort;
  resolveRoute(
    config: QqConfig,
    chatId: string,
  ): Promise<{ threadId: ThreadId; projectId: string }>;
  commandContext(operationId: string, actor: ActorRef): CommandContext;
  secrets?: IntegrationSecrets;
  webSocketFactory?: (url: string, token?: string) => QqSocket;
  sendMessage?(
    route: JsonObject,
    text: string,
    operationId: string,
  ): Promise<CommandReply<JsonObject>>;
  leases?: {
    renew(input: {
      threadId: string;
      pluginId: string;
      leaseId: string;
      ttlMs: number;
    }): Promise<void>;
    release(input: {
      threadId: string;
      pluginId: string;
      leaseId: string;
    }): Promise<void>;
  };
  maxIngressCache?: number;
  reconnectMaxAttempts?: number;
  heartbeatLeaseMs?: number;
}
export interface QqSocket {
  readyState: number;
  send(data: string, callback?: (error?: Error) => void): void;
  close(code?: number, reason?: string): void;
  once(event: "open" | "error", listener: (error?: Error) => void): this;
  on(
    event: "open" | "close" | "error",
    listener: (...args: any[]) => void,
  ): this;
  on(event: "message", listener: (data: WebSocket.RawData) => void): this;
}
interface EventReceipt {
  digest: string;
  reply: CommandReply<JsonObject>;
  messageId: string;
  route?: QqRoute;
}
interface SendReceipt {
  digest: string;
  status: "queued" | "submitted" | "unknown" | "received";
  route: JsonObject;
  operationId: string;
  createdAt: string;
  errorCode?: string;
  response?: JsonObject;
}
type QqLiveState =
  "stopped" | "connecting" | "connected" | "reconnecting" | "failed";
type QqIngressDiagnostic = {
  messageEventsSeen: number;
  lastMessageEventAt: string | null;
  lastMessagePostType: string | null;
  lastMessageType: string | null;
  lastMessageOutcome: string | null;
  lastMessageErrorCode: string | null;
};
const owner = {
  moduleId: "integrations",
  entityType: "qq",
  entityId: "default",
} as const;
const cleanIds = (v: unknown): string[] => {
  if (!Array.isArray(v) || v.length > 1000)
    throw new DomainError(
      "validation",
      "qq.allowlist_invalid",
      "Allowlist must contain at most 1000 IDs.",
    );
  const out = v.map((x) => (typeof x === "string" ? x : String(x)));
  if (
    out.some((x) => !/^[0-9]{1,32}$/.test(x)) ||
    new Set(out).size !== out.length
  )
    throw new DomainError(
      "validation",
      "qq.allowlist_invalid",
      "Allowlist IDs must be unique decimal identifiers.",
    );
  return out;
};
function messageText(value: OneBotMessageEvent["message"]): string | undefined {
  if (typeof value === "string") return value.trim();
  if (!Array.isArray(value)) return;
  const text = value
    .filter((p) => p.type === "text")
    .map((p) => (typeof p.data?.text === "string" ? p.data.text : ""))
    .join("")
    .trim();
  return text || undefined;
}
function eventId(
  e: OneBotMessageEvent,
  c: QqConfig,
  chat: string,
  text: string,
) {
  return e.message_id !== undefined && String(e.message_id)
    ? `${c.accountId ?? "default"}:${chat}:${String(e.message_id)}`
    : `weak:${c.accountId ?? "default"}:${chat}:${String(e.time ?? 0)}:${String(e.user_id)}:${digestJson(text).value}`;
}
const rejected = (
  category:
    | "validation"
    | "forbidden"
    | "conflict"
    | "unavailable"
    | "unsupported"
    | "busy",
  code: string,
  message: string,
): CommandReply<JsonObject> => ({
  kind: "rejected",
  error: { category, code, message },
});

/** QQ ingress is a normal Thread message. Outbound operations are durable and never resent after an uncertain write. */
export class QqAdapter implements QqPort {
  private readonly repo: OwnerRepository;
  private socket: QqSocket | undefined;
  private state: QqLiveState = "stopped";
  private generation = 0;
  private connectedConfigDigest: string | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private attempts = 0;
  private disposed = false;
  private readonly pending = new Map<
    string,
    {
      resolve: (r: CommandReply<JsonObject>) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly threadLeases = new Map<string, string>();
  private connecting: Promise<void> | undefined;
  private reconnecting: Promise<void> | undefined;
  private readonly ingressDiagnostic: QqIngressDiagnostic = {
    messageEventsSeen: 0,
    lastMessageEventAt: null,
    lastMessagePostType: null,
    lastMessageType: null,
    lastMessageOutcome: null,
    lastMessageErrorCode: null,
  };
  constructor(private readonly options: QqAdapterOptions) {
    this.repo = options.persistence.owner("integration-qq");
    if (this.repo.get<JsonObject>("live-state"))
      this.transition("stopped", "qq.socket.recovered_stopped", {});
  }
  status(): JsonObject {
    const c = this.repo.get<QqConfig>("config")?.value;
    return {
      configured: !!c,
      connected: this.state === "connected",
      status: this.state,
      endpoint: c?.endpoint ?? "",
      projectId: c?.projectId ?? "",
      privateEnabled: c?.privateEnabled ?? false,
      groupEnabled: c?.groupEnabled ?? false,
      privateAllowlistCount: c?.privateAllowlist.length ?? 0,
      groupAllowlistCount: c?.groupAllowlist.length ?? 0,
      reconnectAttempt: this.attempts,
      receivedMessages:
        this.repo.get<number>("metric/received-messages")?.value ?? 0,
      connectedAt:
        this.repo.get<JsonObject>("live-state")?.value.connectedAt ?? null,
      lastError:
        this.repo.get<JsonObject>("live-state")?.value.lastError ?? null,
      ...this.ingressDiagnostic,
    };
  }
  configuration(): JsonObject | null {
    const c = this.repo.get<QqConfig>("config")?.value;
    if (!c) return null;
    return {
      projectId: c.projectId,
      executorTemplate: structuredClone(c.executorTemplate),
      ...(c.snowlumaServerId ? { snowlumaServerId: c.snowlumaServerId } : {}),
      endpoint: c.endpoint,
      privateEnabled: c.privateEnabled,
      groupEnabled: c.groupEnabled,
      privateAllowlist: [...c.privateAllowlist],
      groupAllowlist: [...c.groupAllowlist],
      ...(c.accountId ? { accountId: c.accountId } : {}),
      hasAccessToken: !!c.accessTokenRef,
    };
  }
  promptAddition(
    threadId: string,
    availableMcpTools: string[] = [],
  ): string | undefined {
    const config = this.repo.get<QqConfig>("config")?.value;
    if (!config?.snowlumaServerId) return;
    const route = this.repo
      .list<EventReceipt>("event/")
      .map((row) => row.value.route)
      .find(
        (candidate) =>
          candidate?.threadId === threadId &&
          candidate.projectId === config.projectId,
      );
    if (!route) return;
    const target = route.replyTarget;
    const destination =
      target.messageType === "group"
        ? `QQ 群 ${String(target.groupId ?? route.chatId)}`
        : `QQ 私聊 ${String(target.userId ?? route.chatId)}`;
    return [
      "本轮消息来自绑定的 QQ 对话。",
      `目标是 ${destination}；只能通过已选 SnowLuma MCP 服务器 ${config.snowlumaServerId} 的工具向这个目标发送消息。`,
      ...(availableMcpTools.length
        ? [`当前可用的该服务器工具：${availableMcpTools.join(", ")}。`]
        : []),
      "判断是否需要回复；需要时先用 MCP 文档工具核对动作名称与参数，再调用名称对应 invoke_action 的工具执行发送。不要只在 Pico Thread 中给出回复，也不要把模型最终答复自动转发。若无需回复，则不调用发送动作并结束。",
    ].join("\n");
  }
  allowsMcpTool(threadId: string, serverId: string): boolean {
    const config = this.repo.get<QqConfig>("config")?.value;
    if (!config || config.snowlumaServerId !== serverId) return false;
    return this.repo.list<EventReceipt>("event/").some(({ value }) =>
      value.route?.threadId === threadId &&
      value.route.projectId === config.projectId,
    );
  }
  secretReferences(): string[] {
    const ref = this.repo.get<QqConfig>("config")?.value.accessTokenRef;
    return ref ? [ref] : [];
  }
  async start(): Promise<void> {
    const c = this.repo.get<QqConfig>("config")?.value;
    if (c && !this.disposed) await this.reconnectConfigured();
  }
  configure(input: JsonObject): CommandReply<JsonObject> {
    const op =
      typeof input.operationId === "string"
        ? input.operationId
        : `qq-config:${crypto.randomUUID()}`;
    const ctx = this.options.commandContext(op, {
      kind: "user",
      principalId: "local-user",
    });
    return this.configureWithContext(ctx, input);
  }
  configureWithContext(
    ctx: CommandContext,
    input: JsonObject,
  ): CommandReply<JsonObject> {
    if (ctx.actor.kind !== "user")
      return rejected(
        "forbidden",
        "qq.config_actor_forbidden",
        "QQ configuration requires an authenticated user.",
      );
    const old = this.repo.get<QqConfig>("config"),
      config = this.parseConfig(input, old?.value),
      intentConfig = {
        ...config,
        ...(input.accessToken
          ? { accessToken: digestJson(input.accessToken) }
          : {}),
        clearAccessToken: input.clearAccessToken === true,
      };
    try {
      const reply = this.command(
        ctx,
        { kind: "configure", config: intentConfig },
        () => {
          if (input.accessToken) {
            if (!this.options.secrets)
              throw new DomainError(
                "unavailable",
                "qq.secret_store_unavailable",
                "Secret storage is unavailable.",
              );
            const saved = this.options.secrets.put(
              `qq/access-token/stage/${digestJson({ operationId: ctx.operationId, value: digestJson(input.accessToken) }).value}`,
              String(input.accessToken),
            );
            config.accessTokenRef = saved.ref;
            config.accessTokenRevision = saved.revision;
          } else if (
            old?.value.accessTokenRef &&
            input.clearAccessToken !== true
          ) {
            config.accessTokenRef = old.value.accessTokenRef;
            if (old.value.accessTokenRevision)
              config.accessTokenRevision = old.value.accessTokenRevision;
          }
          this.repo.put("config", config, old?.revision ?? null);
          this.options.persistence.audit.record({
            owner,
            eventType: "qq.config.updated",
            operationId: ctx.operationId,
            actor: ctx.actor,
            summary: {
              endpointHost: new URL(config.endpoint).host,
              privateEnabled: config.privateEnabled,
              groupEnabled: config.groupEnabled,
              privateAllowlistCount: config.privateAllowlist.length,
              groupAllowlistCount: config.groupAllowlist.length,
              credentialConfigured: !!config.accessTokenRef,
            },
            usageClass: "control",
          });
          return {
            kind: "committed",
            operation: {
              owner: {
                moduleId: "integration-qq",
                entityType: "operation",
                entityId: ctx.operationId,
              },
              operationId: ctx.operationId,
            },
            value: {
              configured: true,
              endpoint: config.endpoint,
              projectId: config.projectId,
            },
            duplicate: false,
          } satisfies CommandReply<JsonObject>;
        },
      );
      if (reply.kind === "committed" && !reply.duplicate) {
        if (
          old?.value.accessTokenRef &&
          old.value.accessTokenRef !== config.accessTokenRef
        )
          this.options.secrets?.remove(old.value.accessTokenRef);
        this.generation++;
        void this.reconnectConfigured();
      }
      return reply;
    } catch (e) {
      return { kind: "rejected", error: asContractError(e) };
    }
  }
  async reconnect(ctx: CommandContext): Promise<CommandReply<JsonObject>> {
    if (ctx.actor.kind !== "user")
      return rejected(
        "forbidden",
        "qq.reconnect_actor_forbidden",
        "QQ reconnect requires an authenticated user.",
      );
    const intent = { kind: "reconnect" },
      key = `operation/${encodeURIComponent(ctx.operationId)}`;
    let digest: string;
    try {
      digest = commandIntentDigest(
        ctx,
        intent,
        this.options.persistence.authority,
      ).value;
    } catch (error) {
      return { kind: "rejected", error: asContractError(error) };
    }
    const existing = this.repo.get<{
      digest: string;
      value: CommandReply<JsonObject>;
    }>(key);
    if (existing) {
      if (existing.value.digest !== digest)
        return rejected(
          "conflict",
          "operation.intent_conflict",
          "Operation ID was used for another request.",
        );
      return {
        ...existing.value.value,
        duplicate: true,
      } as CommandReply<JsonObject>;
    }
    const c = this.repo.get<QqConfig>("config")?.value;
    if (!c)
      return rejected(
        "unavailable",
        "qq.not_configured",
        "QQ adapter is not configured.",
      );
    const accepted: CommandReply<JsonObject> = {
      kind: "accepted",
      operation: {
        owner: {
          moduleId: "integration-qq",
          entityType: "operation",
          entityId: ctx.operationId,
        },
        operationId: ctx.operationId,
      },
      duplicate: false,
    };
    this.options.persistence.transaction(() => {
      this.repo.put(key, { digest, value: accepted }, null);
      this.options.persistence.audit.record({
        owner,
        eventType: "qq.reconnect.accepted",
        operationId: ctx.operationId,
        actor: ctx.actor,
        summary: { endpointHost: new URL(c.endpoint).host },
        usageClass: "control",
      });
    });
    try {
      await this.reconnectConfigured(true);
    } catch {}
    const connected = this.state === "connected";
    const reply: CommandReply<JsonObject> = connected
      ? {
          kind: "committed",
          operation: accepted.operation,
          value: { connected: true },
          duplicate: false,
        }
      : accepted;
    this.options.persistence.transaction(() => {
      const old = this.repo.get<{
        digest: string;
        value: CommandReply<JsonObject>;
      }>(key);
      if (old) this.repo.put(key, { digest, value: reply }, old.revision);
      this.options.persistence.audit.record({
        owner,
        eventType: connected
          ? "qq.reconnect.connected"
          : "qq.reconnect.unknown",
        operationId: ctx.operationId,
        actor: ctx.actor,
        summary: { status: this.state },
        usageClass: "control",
      });
    });
    return reply;
  }
  async accept(value: JsonObject): Promise<CommandReply<JsonObject>> {
    const c = this.repo.get<QqConfig>("config")?.value;
    if (!c)
      return rejected(
        "unavailable",
        "qq.not_configured",
        "QQ adapter is not configured.",
      );
    const e = value as unknown as OneBotMessageEvent;
    if (
      e.post_type !== "message" ||
      (e.message_type !== "private" && e.message_type !== "group")
    )
      return rejected(
        "unsupported",
        "qq.event_unsupported",
        "Only OneBot message events are supported.",
      );
    const sender = String(e.user_id ?? "");
    if (!/^\d{1,32}$/.test(sender))
      return rejected(
        "validation",
        "qq.sender_invalid",
        "Message sender is invalid.",
      );
    const group = e.message_type === "group",
      chat = group ? String(e.group_id ?? "") : sender;
    if (!/^\d{1,32}$/.test(chat))
      return rejected(
        "validation",
        "qq.chat_invalid",
        "Message chat is invalid.",
      );
    if (group ? !c.groupEnabled : !c.privateEnabled)
      return rejected(
        "forbidden",
        "qq.chat_type_disabled",
        "This QQ chat type is disabled.",
      );
    const allowed = group ? c.groupAllowlist : c.privateAllowlist;
    if (allowed.length > 0 && !allowed.includes(group ? chat : sender))
      return rejected(
        "forbidden",
        "qq.chat_not_allowed",
        "This QQ chat is not on the configured allowlist.",
      );
    const body = messageText(e.message);
    if (!body || body.length > 20_000)
      return rejected(
        "validation",
        "qq.message_invalid",
        "Message must contain between 1 and 20000 text characters.",
      );
    const sourceKey = eventId(e, c, chat, body),
      digest = digestJson({
        chat,
        sender,
        body,
        messageType: e.message_type,
      }).value,
      key = `event/${encodeURIComponent(sourceKey)}`;
    const duplicate = this.repo.get<EventReceipt>(key)?.value;
    if (duplicate) {
      if (duplicate.digest !== digest)
        return rejected(
          "conflict",
          "qq.message_id_conflict",
          "QQ message ID was reused with different content.",
        );
      return {
        ...duplicate.reply,
        duplicate: true,
      } as CommandReply<JsonObject>;
    }
    const op = `qq-in:${digestJson(sourceKey).value}`,
      actor: ActorRef = {
        kind: "integration",
        principalId: `qq:${c.accountId ?? "default"}`,
        originOwner: {
          moduleId: "integrations",
          entityType: "qq-adapter",
          entityId: "default",
        },
      };
    try {
      const route = await this.options.resolveRoute(c, chat);
      if (route.projectId !== c.projectId)
        return rejected(
          "conflict",
          "qq.route_project_mismatch",
          "Resolved QQ route is outside its configured Project.",
        );
      const replyTarget: JsonObject = {
        messageType: e.message_type,
        userId: sender,
        ...(group ? { groupId: chat } : {}),
      };
      const reply = this.options.persistence.transaction(() => {
        const latest = this.repo.get<EventReceipt>(key)?.value;
        if (latest) {
          if (latest.digest !== digest)
            throw new DomainError(
              "conflict",
              "qq.message_id_conflict",
              "QQ message ID was reused with different content.",
            );
          return {
            ...latest.reply,
            duplicate: true,
          } as CommandReply<JsonObject>;
        }
        const submitted = this.options
          .threads()
          .submit(this.options.commandContext(op, actor), {
            threadId: route.threadId,
            messageId: op,
            text: body,
            origin: { kind: "integration", adapterId: "qq", sourceKey },
          });
        const reply: CommandReply<JsonObject> =
          submitted.kind === "committed"
            ? {
                kind: "committed",
                operation: submitted.operation,
                value: {
                  accepted: true,
                  threadId: route.threadId,
                  messageId: op,
                },
                duplicate: submitted.duplicate,
              }
            : (submitted as CommandReply<JsonObject>);
        const acceptedInbox = submitted.kind === "committed";
        this.repo.put(
          key,
          {
            digest,
            reply,
            messageId: op,
            ...(acceptedInbox
              ? {
                  route: {
                    threadId: route.threadId,
                    projectId: route.projectId,
                    chatId: chat,
                    accountId: c.accountId ?? "default",
                    messageId: op,
                    replyTarget,
                  },
                }
              : {}),
          },
          null,
        );
        if (acceptedInbox) {
          const metric = this.repo.get<number>("metric/received-messages");
          this.repo.put(
            "metric/received-messages",
            (metric?.value ?? 0) + 1,
            metric?.revision ?? null,
          );
        }
        this.options.persistence.audit.record({
          owner: {
            moduleId: "integrations",
            entityType: "qq-message",
            entityId: sourceKey,
          },
          eventType: acceptedInbox
            ? "qq.message.accepted"
            : "qq.message.rejected",
          operationId: op,
          actor,
          inputDigest: { algorithm: "sha256", value: digest },
          summary: {
            threadId: route.threadId,
            chatId: chat,
            weakIdentity: sourceKey.startsWith("weak:"),
          },
          usageClass: acceptedInbox ? "new_work" : "control",
        });
        return reply;
      });
      if (reply.kind === "committed") this.holdThread(route.threadId);
      return reply;
    } catch (error) {
      return { kind: "rejected", error: asContractError(error) };
    }
  }
  async send(
    route: JsonObject,
    text: string,
    operationId: string,
  ): Promise<CommandReply<JsonObject>> {
    if (typeof text !== "string" || !text.trim() || text.length > 20_000)
      return rejected(
        "validation",
        "qq.reply_invalid",
        "Reply text is invalid.",
      );
    const prior = this.repo.get<SendReceipt>(
      `outbox/${encodeURIComponent(operationId)}`,
    )?.value;
    const digest = digestJson({ route, text }).value;
    if (prior) {
      if (prior.digest !== digest)
        return rejected(
          "conflict",
          "qq.operation_conflict",
          "Operation ID was used for different QQ content.",
        );
      return this.sendView(prior, true);
    }
    if (!this.isKnownRoute(route))
      return rejected(
        "forbidden",
        "qq.route_unverified",
        "QQ outbound route must match a durably accepted inbound message and its receiving Thread.",
      );
    const c = this.repo.get<QqConfig>("config")?.value;
    if (!c)
      return rejected(
        "unavailable",
        "qq.not_configured",
        "QQ adapter is not configured.",
      );
    if (route.accountId !== (c.accountId ?? "default"))
      return rejected(
        "conflict",
        "qq.account_changed",
        "The inbound message belongs to a different QQ account configuration.",
      );
    if (
      !this.socket ||
      this.state !== "connected" ||
      this.socket.readyState !== WebSocket.OPEN
    )
      return rejected(
        "unavailable",
        "qq.not_connected",
        "QQ outbound transport is not connected; message was not submitted.",
      );
    const payload = this.outbound(route, text);
    if (!payload)
      return rejected(
        "validation",
        "qq.route_invalid",
        "The frozen QQ reply route is invalid.",
      );
    const receipt: SendReceipt = {
      digest,
      status: "queued",
      route: structuredClone(route),
      operationId,
      createdAt: new Date().toISOString(),
    };
    try {
      this.options.persistence.transaction(() => {
        this.repo.put(
          `outbox/${encodeURIComponent(operationId)}`,
          receipt,
          null,
        );
        this.options.persistence.audit.record({
          owner: {
            moduleId: "integrations",
            entityType: "qq-send",
            entityId: operationId,
          },
          eventType: "qq.message.queued",
          operationId,
          actor: { kind: "runtime", principalId: "pico" },
          inputDigest: { algorithm: "sha256", value: digest },
          summary: {
            chatType: payload.action.includes("group") ? "group" : "private",
          },
          usageClass: "new_work",
        });
      });
    } catch (error) {
      return { kind: "rejected", error: asContractError(error) };
    }
    const socket = this.socket,
      echo = operationId;
    const pending = new Promise<CommandReply<JsonObject>>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(echo);
        this.finishSend(echo, "unknown", "qq.ack_timeout");
        resolve({
          kind: "accepted",
          operation: {
            owner: {
              moduleId: "integration-qq",
              entityType: "outbound",
              entityId: echo,
            },
            operationId: echo,
          },
          duplicate: false,
        });
      }, 10_000);
      this.pending.set(echo, { resolve, timer });
    });
    const inFlight = { ...receipt, status: "submitted" as const };
    this.setSend(inFlight, "qq.message.submitted");
    try {
      socket.send(JSON.stringify({ ...payload, echo }), (error) => {
        if (!error) return;
        const waiting = this.pending.get(echo);
        if (waiting) {
          clearTimeout(waiting.timer);
          this.pending.delete(echo);
          this.finishSend(echo, "unknown", "qq.write_unobserved");
          waiting.resolve({
            kind: "accepted",
            operation: {
              owner: {
                moduleId: "integration-qq",
                entityType: "outbound",
                entityId: echo,
              },
              operationId: echo,
            },
            duplicate: false,
          });
        }
      });
    } catch {
      const waiting = this.pending.get(echo);
      if (waiting) {
        clearTimeout(waiting.timer);
        this.pending.delete(echo);
        this.finishSend(echo, "unknown", "qq.write_unobserved");
        waiting.resolve({
          kind: "accepted",
          operation: {
            owner: {
              moduleId: "integration-qq",
              entityType: "outbound",
              entityId: echo,
            },
            operationId: echo,
          },
          duplicate: false,
        });
      }
    }
    return pending;
  }
  async close(): Promise<void> {
    this.disposed = true;
    this.generation++;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.socket?.close(1000, "runtime closing");
    this.socket = undefined;
    this.connectedConfigDigest = undefined;
    this.transition("stopped", "qq.socket.stopped", {});
    for (const [threadId, leaseId] of this.threadLeases)
      await this.options.leases
        ?.release({ threadId, pluginId: "pico.qq-adapter", leaseId })
        .catch(() => {});
    this.threadLeases.clear();
    for (const [echo, p] of this.pending) {
      clearTimeout(p.timer);
      this.finishSend(echo, "unknown", "qq.runtime_closed");
      p.resolve({
        kind: "accepted",
        operation: {
          owner: {
            moduleId: "integration-qq",
            entityType: "outbound",
            entityId: echo,
          },
          operationId: echo,
        },
        duplicate: false,
      });
    }
    this.pending.clear();
  }
  private parseConfig(input: JsonObject, old?: QqConfig): QqConfig {
    const endpoint = typeof input.endpoint === "string" ? input.endpoint : "";
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      throw new DomainError(
        "validation",
        "qq.endpoint_invalid",
        "QQ endpoint must be a valid WebSocket URL.",
      );
    }
    if (
      !["ws:", "wss:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.hash ||
      url.search
    )
      throw new DomainError(
        "validation",
        "qq.endpoint_invalid",
        "QQ endpoint must use ws or wss without credentials, query, or fragment.",
      );
    if (
      typeof input.projectId !== "string" ||
      !input.projectId ||
      !input.executorTemplate ||
      typeof input.executorTemplate !== "object" ||
      Array.isArray(input.executorTemplate)
    )
      throw new DomainError(
        "validation",
        "qq.config_invalid",
        "Project and Executor template are required.",
      );
    if (
      (input.privateEnabled !== undefined &&
        typeof input.privateEnabled !== "boolean") ||
      (input.groupEnabled !== undefined &&
        typeof input.groupEnabled !== "boolean")
    )
      throw new DomainError(
        "validation",
        "qq.config_invalid",
        "QQ chat switches must be booleans.",
      );
    if (
      input.accessToken !== undefined &&
      (typeof input.accessToken !== "string" || input.accessToken.length > 8192)
    )
      throw new DomainError(
        "validation",
        "qq.token_invalid",
        "QQ access token is invalid.",
      );
    const accountId =
      typeof input.accountId === "string" ? input.accountId : old?.accountId;
    if (accountId !== undefined && (!accountId || accountId.length > 128))
      throw new DomainError(
        "validation",
        "qq.account_invalid",
        "QQ account identifier is invalid.",
      );
    return {
      projectId: input.projectId,
      executorTemplate: structuredClone(input.executorTemplate as JsonObject),
      ...(typeof input.snowlumaServerId === "string"
        ? { snowlumaServerId: input.snowlumaServerId }
        : {}),
      endpoint,
      privateEnabled: input.privateEnabled === true,
      groupEnabled: input.groupEnabled === true,
      privateAllowlist: cleanIds(
        input.privateAllowlist ?? old?.privateAllowlist ?? [],
      ),
      groupAllowlist: cleanIds(
        input.groupAllowlist ?? old?.groupAllowlist ?? [],
      ),
      ...(accountId ? { accountId } : {}),
    };
  }
  private async reconnectConfigured(force = false) {
    if (this.reconnecting) {
      await this.reconnecting;
      const current = this.repo.get<QqConfig>("config")?.value;
      if (
        !force &&
        current &&
        this.state === "connected" &&
        this.connectedConfigDigest === digestJson(current).value
      )
        return;
    }
    const task = this.performReconnect(force);
    this.reconnecting = task;
    try {
      await task;
    } finally {
      if (this.reconnecting === task) this.reconnecting = undefined;
    }
  }
  private async performReconnect(force: boolean) {
    const config = this.repo.get<QqConfig>("config")?.value;
    if (!config || this.disposed) return;
    const digest = digestJson(config).value;
    if (
      !force &&
      this.state === "connected" &&
      this.connectedConfigDigest === digest
    )
      return;
    if (this.connecting) {
      await this.connecting;
      if (
        this.socket?.readyState === WebSocket.OPEN &&
        this.connectedConfigDigest === digest
      )
        return;
    }
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    this.generation++;
    const generation = this.generation;
    this.socket?.close(1000, "configuration changed");
    this.socket = undefined;
    this.connectedConfigDigest = undefined;
    this.attempts = 0;
    this.transition("connecting", "qq.socket.connecting", { generation });
    await this.openSocket(config, generation);
  }
  private async openSocket(
    config: QqConfig,
    generation: number,
  ): Promise<void> {
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      try {
        const token = config.accessTokenRef
          ? await this.options.secrets?.resolve(
              config.accessTokenRef,
              config.accessTokenRevision,
            )
          : undefined;
        const socket: QqSocket = (
          this.options.webSocketFactory ??
          ((url, t) =>
            new WebSocket(
              url,
              t ? { headers: { Authorization: `Bearer ${t}` } } : {},
            ) as unknown as QqSocket)
        )(config.endpoint, token?.value);
        this.socket = socket;
        // Subscribe before the handshake finishes so immediate events cannot be lost.
        socket.on("message", (data) => void this.onFrame(data, generation));
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(
            () => reject(new Error("connection timeout")),
            10_000,
          );
          socket.once("open", () => {
            clearTimeout(timer);
            resolve();
          });
          socket.once("error", (e?: Error) => {
            clearTimeout(timer);
            reject(e instanceof Error ? e : new Error("socket error"));
          });
        });
        if (generation !== this.generation || this.disposed) {
          socket.close();
          return;
        }
        this.attempts = 0;
        this.connectedConfigDigest = digestJson(config).value;
        this.transition("connected", "qq.socket.connected", {
          endpointHost: new URL(config.endpoint).host,
          generation,
        });
        socket.on("close", () => this.onDisconnect(generation));
        socket.on("error", () => this.onDisconnect(generation));
      } catch (error) {
        if (generation === this.generation) {
          this.connectedConfigDigest = undefined;
          this.transition("failed", "qq.socket.failed", {
            reasonCode: asContractError(error).code,
          });
          this.scheduleReconnect(config, generation);
        }
      } finally {
        this.connecting = undefined;
      }
    })();
    return this.connecting;
  }
  private scheduleReconnect(config: QqConfig, generation: number) {
    if (this.disposed || generation !== this.generation || this.reconnectTimer)
      return;
    const max = this.options.reconnectMaxAttempts ?? 8;
    if (this.attempts >= max) {
      this.transition("failed", "qq.socket.retry_limit", {
        attempts: this.attempts,
      });
      return;
    }
    this.transition("reconnecting", "qq.socket.reconnecting", {
      attempt: this.attempts,
    });
    const delay = Math.min(30_000, 500 * 2 ** this.attempts);
    this.attempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      void this.openSocket(config, generation);
    }, delay);
  }
  private onDisconnect(generation: number) {
    if (generation !== this.generation) return;
    this.socket = undefined;
    this.connectedConfigDigest = undefined;
    this.transition("reconnecting", "qq.socket.disconnected", { generation });
    for (const [echo, p] of this.pending) {
      clearTimeout(p.timer);
      this.pending.delete(echo);
      this.finishSend(echo, "unknown", "qq.connection_lost");
      p.resolve({
        kind: "accepted",
        operation: {
          owner: {
            moduleId: "integration-qq",
            entityType: "outbound",
            entityId: echo,
          },
          operationId: echo,
        },
        duplicate: false,
      });
    }
    const c = this.repo.get<QqConfig>("config")?.value;
    if (c) this.scheduleReconnect(c, generation);
  }
  private async onFrame(raw: WebSocket.RawData, generation: number) {
    if (generation !== this.generation) return;
    let value: unknown;
    try {
      const data = Buffer.isBuffer(raw)
        ? raw.toString("utf8")
        : Array.isArray(raw)
          ? Buffer.concat(raw).toString("utf8")
          : raw instanceof ArrayBuffer
            ? Buffer.from(raw).toString("utf8")
            : String(raw);
      if (Buffer.byteLength(data) > 1_000_000) return;
      value = JSON.parse(data);
    } catch {
      return;
    }
    if (!value || typeof value !== "object") return;
    const frame = value as Record<string, unknown>;
    if (typeof frame.echo === "string" && this.pending.has(frame.echo)) {
      const p = this.pending.get(frame.echo)!;
      clearTimeout(p.timer);
      this.pending.delete(frame.echo);
      const success = frame.status === "ok" && frame.retcode === 0;
      const response: JsonObject = {
        status: success ? "received" : "unknown",
        ...(typeof frame.retcode === "number"
          ? { retcode: frame.retcode }
          : {}),
      };
      this.finishSend(
        frame.echo,
        success ? "received" : "unknown",
        success ? undefined : "qq.negative_or_invalid_ack",
        response,
      );
      const operation = {
        owner: {
          moduleId: "integration-qq",
          entityType: "outbound",
          entityId: frame.echo,
        },
        operationId: frame.echo,
      };
      p.resolve(
        success
          ? { kind: "committed", operation, value: response, duplicate: false }
          : { kind: "accepted", operation, duplicate: false },
      );
      return;
    }
    if (
      frame.post_type === "meta_event" &&
      frame.meta_event_type === "heartbeat"
    ) {
      for (const [threadId, leaseId] of this.threadLeases)
        void this.options.leases
          ?.renew({
            threadId,
            pluginId: "pico.qq-adapter",
            leaseId,
            ttlMs: Math.min(
              120_000,
              Math.max(10_000, this.options.heartbeatLeaseMs ?? 60_000),
            ),
          })
          .catch(() => {});
      return;
    }
    if (frame.post_type === "message" || frame.type === "message") {
      this.ingressDiagnostic.messageEventsSeen++;
      this.ingressDiagnostic.lastMessageEventAt = new Date().toISOString();
      this.ingressDiagnostic.lastMessagePostType = String(
        frame.post_type ?? frame.type ?? "",
      );
      this.ingressDiagnostic.lastMessageType = String(
        frame.message_type ?? frame.detail_type ?? "",
      );
      const result = await this.accept(frame as unknown as JsonObject);
      this.ingressDiagnostic.lastMessageOutcome = result.kind;
      this.ingressDiagnostic.lastMessageErrorCode =
        result.kind === "rejected" ? result.error.code : null;
    }
  }
  private isKnownRoute(route: JsonObject) {
    if (
      typeof route.threadId !== "string" ||
      typeof route.chatId !== "string" ||
      typeof route.projectId !== "string" ||
      typeof route.accountId !== "string" ||
      !route.replyTarget ||
      typeof route.replyTarget !== "object"
    )
      return false;
    return this.repo.list<EventReceipt>("event/").some((row) => {
      const accepted = row.value.route;
      if (!accepted) return false;
      return (
        accepted.threadId === route.threadId &&
        accepted.projectId === route.projectId &&
        accepted.chatId === route.chatId &&
        accepted.accountId === route.accountId &&
        digestJson(accepted.replyTarget).value ===
          digestJson(route.replyTarget).value
      );
    });
  }
  private outbound(
    route: JsonObject,
    text: string,
  ): { action: string; params: JsonObject } | undefined {
    const target = (
        route.replyTarget && typeof route.replyTarget === "object"
          ? route.replyTarget
          : route
      ) as JsonObject,
      messageType = target.messageType,
      user = String(target.userId ?? ""),
      group = String(target.groupId ?? "");
    if (messageType === "private" && /^\d{1,32}$/.test(user))
      return {
        action: "send_private_msg",
        params: { user_id: Number(user), message: text },
      };
    if (messageType === "group" && /^\d{1,32}$/.test(group))
      return {
        action: "send_group_msg",
        params: { group_id: Number(group), message: text },
      };
    return;
  }
  private sendView(
    r: SendReceipt,
    duplicate: boolean,
  ): CommandReply<JsonObject> {
    if (r.status === "received")
      return {
        kind: "committed",
        operation: {
          owner: {
            moduleId: "integration-qq",
            entityType: "outbound",
            entityId: r.operationId,
          },
          operationId: r.operationId,
        },
        value: { status: r.status, ...(r.response ?? {}) },
        duplicate,
      };
    if (r.status === "unknown" || r.status === "submitted")
      return {
        kind: "accepted",
        operation: {
          owner: {
            moduleId: "integration-qq",
            entityType: "outbound",
            entityId: r.operationId,
          },
          operationId: r.operationId,
        },
        duplicate,
      };
    return {
      kind: "accepted",
      operation: {
        owner: {
          moduleId: "integration-qq",
          entityType: "outbound",
          entityId: r.operationId,
        },
        operationId: r.operationId,
      },
      duplicate,
    };
  }
  private setSend(r: SendReceipt, eventType: string) {
    this.options.persistence.transaction(() => {
      const old = this.repo.get<SendReceipt>(
        `outbox/${encodeURIComponent(r.operationId)}`,
      );
      if (!old) return;
      this.repo.put(
        `outbox/${encodeURIComponent(r.operationId)}`,
        r,
        old.revision,
      );
      this.options.persistence.audit.record({
        owner: {
          moduleId: "integrations",
          entityType: "qq-send",
          entityId: r.operationId,
        },
        eventType,
        operationId: r.operationId,
        summary: { status: r.status },
        usageClass: "control",
      });
    });
  }
  private finishSend(
    id: string,
    status: SendReceipt["status"],
    errorCode?: string,
    response?: JsonObject,
  ) {
    const old = this.repo.get<SendReceipt>(`outbox/${encodeURIComponent(id)}`);
    if (!old) return;
    this.setSend(
      {
        ...old.value,
        status,
        ...(errorCode ? { errorCode } : {}),
        ...(response ? { response } : {}),
      },
      status === "received"
        ? "qq.message.received"
        : status === "unknown"
          ? "qq.message.unknown"
          : "qq.message.updated",
    );
  }
  private holdThread(threadId: ThreadId) {
    if (!this.options.leases || this.threadLeases.has(threadId)) return;
    const leaseId = `qq:${threadId}`;
    this.threadLeases.set(threadId, leaseId);
    void this.options.leases
      .renew({
        threadId,
        pluginId: "pico.qq-adapter",
        leaseId,
        ttlMs: this.options.heartbeatLeaseMs ?? 60_000,
      })
      .catch(() => {});
  }
  private transition(
    state: QqLiveState,
    eventType: string,
    summary: JsonObject,
  ) {
    this.options.persistence.transaction(() => {
      const old = this.repo.get<JsonObject>("live-state");
      const now = new Date().toISOString();
      const connectedAt = state === "connected" ? now : null;
      const lastError =
        state === "connected"
          ? null
          : state === "failed"
            ? String(summary.reasonCode ?? summary.code ?? eventType).slice(
                0,
                160,
              )
            : ((old?.value.lastError as string | null | undefined) ?? null);
      this.repo.put(
        "live-state",
        {
          state,
          generation: this.generation,
          attempt: this.attempts,
          changedAt: now,
          connectedAt,
          lastError,
        },
        old?.revision ?? null,
      );
      this.options.persistence.audit.record({
        owner,
        eventType,
        summary,
        usageClass: "control",
      });
    });
    this.state = state;
  }
  private audit(eventType: string, summary: JsonObject) {
    this.options.persistence.transaction(() => {
      const old = this.repo.get<JsonObject>("live-state");
      this.repo.put(
        "live-state",
        {
          ...(old?.value ?? {}),
          state: this.state,
          generation: this.generation,
          attempt: this.attempts,
          changedAt: new Date().toISOString(),
        },
        old?.revision ?? null,
      );
      this.options.persistence.audit.record({
        owner,
        eventType,
        summary,
        usageClass: "control",
      });
    });
  }
  private command<T>(ctx: CommandContext, intent: unknown, work: () => T): T {
    return this.options.persistence.transaction(() => {
      const key = `operation/${encodeURIComponent(ctx.operationId)}`,
        old = this.repo.get<{ digest: string; value: T }>(key),
        digest = commandIntentDigest(
          ctx,
          intent,
          this.options.persistence.authority,
        ).value;
      if (old) {
        if (old.value.digest !== digest)
          throw new DomainError(
            "conflict",
            "operation.intent_conflict",
            "Operation ID was used for another request.",
          );
        const replay = structuredClone(old.value.value);
        if (
          replay &&
          typeof replay === "object" &&
          (replay as { kind?: unknown }).kind === "committed"
        )
          return { ...(replay as object), duplicate: true } as T;
        return replay;
      }
      const value = work();
      this.repo.put(key, { digest, value }, null);
      return value;
    });
  }
}
