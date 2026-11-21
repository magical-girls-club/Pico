import type { Server } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import type { Persistence } from "../contracts/persistence.js";
import type { NotificationCursor } from "../contracts/common.js";
import type { DraftEvent } from "../contracts/model.js";
import { parseJson } from "../codec/json.js";
import { counter, newId } from "../codec/id.js";
import type { SessionAuth } from "./auth.js";

export interface EventGatewayOptions {
  persistence: Persistence;
  auth: SessionAuth;
  draining?: () => boolean;
  presence(input: {
    connectionId: string;
    threadId: string;
    active: boolean;
  }): Promise<void>;
}
/** One replay-to-live path, bounded by the durable journal window and socket backpressure. */
export class EventGateway {
  private readonly server = new WebSocketServer({
    noServer: true,
    maxPayload: 32 * 1024,
    perMessageDeflate: false,
  });
  private readonly sockets = new Map<
    WebSocket,
    {
      id: string;
      cookie?: string;
      threadId?: string;
      cursor?: NotificationCursor;
      alive: boolean;
      frames: number;
      windowStart: number;
      unsubscribe?: () => void;
    }
  >();
  private readonly timer: ReturnType<typeof setInterval>;
  constructor(
    http: Server,
    private readonly options: EventGatewayOptions,
  ) {
    http.on("upgrade", (req, socket, head) => {
      if (
        new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`)
          .pathname !== "/api/events"
      ) {
        socket.destroy();
        return;
      }
      if (options.draining?.()) {
        socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      if (!options.auth.actor(req.headers.cookie)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
        socket.destroy();
        return;
      }
      if (req.headers.origin) {
        try {
          if (new URL(req.headers.origin).host !== req.headers.host)
            throw Error();
        } catch {
          socket.destroy();
          return;
        }
      }
      if (this.sockets.size >= 128) {
        socket.write(
          "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n",
        );
        socket.destroy();
        return;
      }
      this.server.handleUpgrade(req, socket, head, (ws) =>
        this.server.emit("connection", ws, req),
      );
    });
    this.server.on("connection", (ws, request) => {
      const state = {
        id: newId("viewer"),
        alive: true,
        frames: 0,
        windowStart: Date.now(),
        ...(request.headers.cookie ? { cookie: request.headers.cookie } : {}),
      } as {
        id: string;
        cookie?: string;
        threadId?: string;
        cursor?: NotificationCursor;
        alive: boolean;
        frames: number;
        windowStart: number;
        unsubscribe?: () => void;
      };
      this.sockets.set(ws, state);
      ws.on("pong", () => {
        state.alive = true;
      });
      ws.on("error", () => ws.close());
      ws.on("close", () => {
        state.unsubscribe?.();
        this.sockets.delete(ws);
        if (state.threadId)
          void this.options
            .presence({
              connectionId: state.id,
              threadId: state.threadId,
              active: false,
            })
            .catch(() => {});
      });
      ws.on("message", (data) => {
        if (options.draining?.()) return;
        const now = Date.now();
        if (now - state.windowStart >= 10_000) {
          state.windowStart = now;
          state.frames = 0;
        }
        if (++state.frames > 30) {
          ws.close(1008, "Frame rate exceeded");
          return;
        }
        if (!this.options.auth.actor(state.cookie)) {
          ws.close(1008, "Authentication expired");
          return;
        }
        try {
          const frame = parseJson(data.toString(), {
            maxBytes: 32 * 1024,
            maxDepth: 8,
            maxNodes: 1000,
          }) as Record<string, unknown>;
          if (frame.kind === "subscribe") this.subscribe(ws, frame);
          else if (
            frame.kind === "presence" &&
            typeof frame.threadId === "string" &&
            typeof frame.active === "boolean"
          ) {
            const old = state.threadId;
            if (old && old !== frame.threadId)
              void options
                .presence({
                  connectionId: state.id,
                  threadId: old,
                  active: false,
                })
                .catch(() => {});
            if (frame.active) state.threadId = frame.threadId;
            else delete state.threadId;
            void options
              .presence({
                connectionId: state.id,
                threadId: frame.threadId,
                active: frame.active,
              })
              .catch(() =>
                this.send(ws, {
                  kind: "presence_unavailable",
                  threadId: frame.threadId,
                }),
              );
          } else ws.close(1008, "Unsupported frame");
        } catch {
          ws.close(1008, "Invalid frame");
        }
      });
    });
    this.timer = setInterval(() => {
      for (const [ws, state] of this.sockets) {
        if (!state.alive || !this.options.auth.actor(state.cookie)) {
          ws.terminate();
          continue;
        }
        state.alive = false;
        ws.ping();
      }
    }, 30_000);
    this.timer.unref();
  }
  private send(ws: WebSocket, value: unknown): boolean {
    if (ws.readyState !== WebSocket.OPEN) return false;
    const state = this.sockets.get(ws);
    if (!state || !this.options.auth.actor(state.cookie)) {
      ws.close(1008, "Authentication expired");
      return false;
    }
    if (ws.bufferedAmount > 1024 * 1024) {
      ws.close(1013, "Resync required");
      return false;
    }
    ws.send(JSON.stringify(value));
    return true;
  }
  private subscribe(ws: WebSocket, frame: Record<string, unknown>): void {
    const state = this.sockets.get(ws)!;
    const after = frame.after as NotificationCursor | undefined;
    const filter = frame.filter as
      | {
          scope?: { kind?: unknown };
          topics?: Array<{ name: string; major: number }>;
        }
      | undefined;
    if (
      !after ||
      typeof after.journalId !== "string" ||
      filter?.scope?.kind !== "runtime" ||
      !filter.topics?.some(
        (t) => t.name === "pico.web.notifications" && t.major === 1,
      )
    ) {
      ws.close(1008, "Invalid subscription");
      return;
    }
    counter(after.sequence);
    state.unsubscribe?.();
    state.cursor = after;
    state.unsubscribe = this.options.persistence.subscribe((event) => {
      const current = state.cursor;
      if (!current) return;
      if (event.cursor.journalId !== current.journalId) {
        this.send(ws, {
          kind: "resync_required",
          reasonCode: "journal_changed",
        });
        delete state.cursor;
        return;
      }
      if (BigInt(event.cursor.sequence) <= BigInt(current.sequence)) return;
      if (this.send(ws, { kind: "event", notification: event }))
        state.cursor = event.cursor;
    });
    for (let pages = 0; pages < 100; pages++) {
      const reply = this.options.persistence.notifications(state.cursor, 256);
      if (reply.kind === "resync_required") {
        this.send(ws, {
          kind: "resync_required",
          reasonCode: reply.reasonCode,
        });
        delete state.cursor;
        return;
      }
      for (const event of reply.events)
        if (!this.send(ws, { kind: "event", notification: event })) return;
      state.cursor = reply.through;
      if (reply.events.length < 256) break;
    }
    this.send(ws, { kind: "ready", through: state.cursor });
  }
  draft(threadId: string, executionId: string, draft: DraftEvent): void {
    for (const [ws, state] of this.sockets)
      if (state.cursor && state.threadId === threadId)
        this.send(ws, { kind: "draft", threadId, executionId, draft });
  }
  close(): void {
    clearInterval(this.timer);
    for (const ws of this.sockets.keys()) {
      ws.close(1001, "Runtime stopped");
      const timeout = setTimeout(() => {
        if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
      }, 250);
      timeout.unref();
    }
    this.server.close();
  }
}
