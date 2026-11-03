import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Request, Response, NextFunction, Express } from "express";
import type { ActorRef, CommandContext } from "../contracts/common.js";
import type { Persistence } from "../contracts/persistence.js";
import { DomainError } from "../codec/errors.js";
import { newId } from "../codec/id.js";
const hash = (value: string) => createHash("sha256").update(value).digest();
const cookieName = "pico_session";
interface Session {
  expiresAt: number;
  principalId: string;
  tokenVersion: string;
}
export class SessionAuth {
  private readonly repository;
  private readonly tokenHash: Buffer | undefined;
  private readonly attempts = new Map<
    string,
    { count: number; until: number }
  >();
  constructor(
    private readonly persistence: Persistence,
    token?: string,
    private readonly now = Date.now,
  ) {
    if (token && Buffer.byteLength(token) < 32)
      throw new DomainError(
        "validation",
        "auth.token_length",
        "The access token must contain at least 32 bytes.",
      );
    this.tokenHash = token ? hash(token) : undefined;
    this.repository = persistence.owner("auth");
  }
  get required() {
    return this.tokenHash !== undefined;
  }
  authorityToken(): string {
    return Buffer.from(
      JSON.stringify(this.persistence.authority),
      "utf8",
    ).toString("base64url");
  }
  acceptsAuthority(value: string | undefined): boolean {
    return value === this.authorityToken();
  }
  private cookie(raw: string | undefined): string | undefined {
    return raw
      ?.split(";")
      .map((x) => x.trim())
      .find((x) => x.startsWith(`${cookieName}=`))
      ?.slice(cookieName.length + 1);
  }
  actor(rawCookie: string | undefined): ActorRef | undefined {
    if (!this.required) return { kind: "user", principalId: "local-user" };
    const token = this.cookie(rawCookie);
    if (!token || token.length > 256) return undefined;
    const row = this.repository.get<Session>(hash(token).toString("hex"));
    if (!row) return undefined;
    if (
      row.value.expiresAt <= this.now() ||
      row.value.tokenVersion !== this.tokenHash?.toString("hex")
    )
      return undefined;
    return { kind: "user", principalId: row.value.principalId };
  }
  login(value: unknown, address: string): string | undefined {
    for (const [key, row] of this.attempts)
      if (row.until <= this.now()) this.attempts.delete(key);
    if (this.attempts.size >= 256 && !this.attempts.has(address))
      throw new DomainError("quota", "auth.rate", "Authentication is busy.");
    const rate = this.attempts.get(address) ?? {
      count: 0,
      until: this.now() + 60_000,
    };
    if (rate.count >= 10)
      throw new DomainError(
        "quota",
        "auth.rate",
        "Too many authentication attempts.",
      );
    rate.count++;
    this.attempts.set(address, rate);
    if (
      typeof value !== "string" ||
      !this.tokenHash ||
      !timingSafeEqual(hash(value), this.tokenHash)
    )
      return undefined;
    this.maintenance();
    const rows = this.repository.list<Session>();
    if (rows.length >= 256) {
      const oldest = rows.sort(
        (a, b) => a.value.expiresAt - b.value.expiresAt,
      )[0]!;
      this.repository.delete(oldest.key, oldest.revision);
    }
    const token = randomBytes(32).toString("base64url");
    this.persistence.transaction(() => {
      this.repository.put(
        hash(token).toString("hex"),
        {
          expiresAt: this.now() + 12 * 3600_000,
          principalId: "owner",
          tokenVersion: this.tokenHash!.toString("hex"),
        },
        null,
      );
      this.persistence.audit.record({
        owner: { moduleId: "auth", entityType: "session", entityId: "owner" },
        eventType: "auth.session.created",
        operationId: newId("login"),
        usageClass: "control",
      });
    });
    return token;
  }
  logout(raw: string | undefined): void {
    const value = this.cookie(raw);
    if (value)
      this.persistence.transaction(() => {
        const removed = this.repository.delete(hash(value).toString("hex"));
        if (removed)
          this.persistence.audit.record({
            owner: {
              moduleId: "auth",
              entityType: "session",
              entityId: "owner",
            },
            eventType: "auth.session.revoked",
            operationId: newId("logout"),
            usageClass: "control",
          });
      });
  }
  maintenance(): void {
    for (const row of this.repository.list<Session>())
      if (row.value.expiresAt <= this.now())
        this.repository.delete(row.key, row.revision);
  }
  context(request: Request, operationId?: string): CommandContext {
    const actor = this.actor(request.headers.cookie);
    if (!actor)
      throw new DomainError(
        "forbidden",
        "AUTH_REQUIRED",
        "Pico access token required.",
      );
    const id =
      operationId ?? request.get("X-Operation-ID") ?? newId("operation");
    if (!/^[\w.:-]{1,256}$/.test(id))
      throw new DomainError(
        "validation",
        "operation.id",
        "Invalid operation ID.",
      );
    return {
      operationId: id,
      actor,
      receiverAuthority: this.persistence.authority,
      requiredContract: { name: "pico.application", major: 1 },
    };
  }
  install(app: Express): void {
    app.use("/api", (req: Request, res: Response, next: NextFunction) => {
      res.setHeader("cache-control", "no-store");
      const authority = this.authorityToken();
      res.setHeader("x-pico-authority", authority);
      const writes = !["GET", "HEAD", "OPTIONS"].includes(req.method);
      const authenticationEndpoint =
        req.path === "/auth/session" || req.path === "/auth/status";
      if (
        writes &&
        !authenticationEndpoint &&
        !this.acceptsAuthority(req.get("X-Pico-Expected-Authority"))
      )
        return res.status(409).json({
          error:
            "This page belongs to an earlier Pico runtime. Reload it before writing.",
          code: "AUTHORITY_CHANGED",
        });
      if (
        !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
        req.headers.origin
      ) {
        let origin: URL;
        try {
          origin = new URL(req.headers.origin);
        } catch {
          return next(
            new DomainError(
              "forbidden",
              "origin.invalid",
              "Invalid request origin.",
            ),
          );
        }
        if (
          origin.host !== req.headers.host ||
          origin.protocol !== `${req.protocol}:`
        )
          return next(
            new DomainError(
              "forbidden",
              "origin.mismatch",
              "Request origin does not match Pico.",
            ),
          );
      }
      next();
    });
    app.get("/api/auth/status", (req, res) =>
      res.json({
        authRequired: this.required,
        authenticated: !!this.actor(req.headers.cookie),
        authority: this.authorityToken(),
      }),
    );
    app.post("/api/auth/session", (req, res) => {
      if (!this.required) return res.json({ authenticated: true });
      const session = this.login(req.body?.token, req.ip ?? "unknown");
      if (!session)
        return res
          .status(401)
          .json({ error: "Invalid Pico access token", code: "AUTH_INVALID" });
      res.setHeader(
        "set-cookie",
        `${cookieName}=${session}; Path=/; HttpOnly; SameSite=Strict; Max-Age=43200${req.secure ? "; Secure" : ""}`,
      );
      return res.json({ authenticated: true });
    });
    app.delete("/api/auth/session", (req, res) => {
      this.logout(req.headers.cookie);
      res.setHeader(
        "set-cookie",
        `${cookieName}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${req.secure ? "; Secure" : ""}`,
      );
      res.json({ authenticated: !this.required });
    });
    app.use("/api", (req, res, next) => {
      if (this.actor(req.headers.cookie)) return next();
      res
        .status(401)
        .json({ error: "Pico access token required", code: "AUTH_REQUIRED" });
    });
  }
}
