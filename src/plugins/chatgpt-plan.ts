import {
  createHash,
  createPublicKey,
  randomBytes,
  randomUUID,
  verify,
} from "node:crypto";
import type { CommandContext, Revision } from "../contracts/common.js";
import type { ModelDescriptor, ProviderInstance } from "../contracts/model.js";
import type { ProviderAdapter } from "../model/provider-adapters.js";
import type {
  PluginHttpRequest,
  PluginRuntime,
  PluginServices,
} from "./contracts.js";
import { DomainError } from "../codec/errors.js";
import { readResponseJson } from "../codec/http.js";

const pluginId = "pico.chatgpt-plan",
  typeId = "chatgpt-plan",
  issuer = "https://auth.openai.com";
const authorizeEndpoint = `${issuer}/api/accounts/authorize`,
  tokenEndpoint = `${issuer}/api/accounts/oauth/token`,
  resource = "https://api.openai.com/v1";
const requiredScope = "chatgpt.tokens.use.direct",
  scopes =
    "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const modelSchema = { type: "object", additionalProperties: true };
const basicEfforts = ["auto", "low", "medium", "high"] as const;
const fullEfforts = [
  "auto",
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
const flagshipEfforts = [
  "auto",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
function reasoningEfforts(model: string): string[] {
  const slug = model.toLowerCase();
  if (/^gpt-6-astra(?:-|$)/.test(slug) || /^gpt-6\.1-sol(?:-|$)/.test(slug))
    return [...flagshipEfforts];
  if (
    /^gpt-6-(?:sol|luna)(?:-|$)/.test(slug) ||
    /^gpt-6\.1-terra(?:-|$)/.test(slug) ||
    /^gpt-5\.6-(?:sol|terra|luna)(?:-|$)/.test(slug)
  )
    return [...fullEfforts];
  return [...basicEfforts];
}
const chatGptControls = (model: string) => [
  {
    id: "reasoningEffort",
    label: "Reasoning",
    type: "select" as const,
    choices: reasoningEfforts(model),
    choiceLabels: Object.fromEntries(
      reasoningEfforts(model).map((value) => [
        value,
        value === "auto" ? "Auto" : value[0]!.toUpperCase() + value.slice(1),
      ]),
    ),
    group: "primary",
    defaultValue: "auto",
  },
  {
    id: "fastMode",
    label: "Fast mode",
    type: "boolean" as const,
    group: "primary",
    defaultValue: false,
  },
];
type Credential = {
  clientId: string;
  accessToken: string;
  refreshToken: string;
  idToken: string;
  expiresAt: number;
  scopes: string[];
  subject: string;
  email?: string;
  hostId: string;
};
type Flow = {
  state: string;
  nonce: string;
  verifier: string;
  redirectUri: string;
  createdAt: number;
};
const endpoint = (_instance: ProviderInstance) =>
  "https://api.openai.com/v1/responses";
const parseObject = (v: unknown, label: string): Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v))
    throw new DomainError(
      "unavailable",
      "chatgpt.response_invalid",
      `${label} response is invalid.`,
    );
  return v as Record<string, unknown>;
};
const field = (o: Record<string, unknown>, k: string): string => {
  const v = o[k];
  if (typeof v !== "string" || !v)
    throw new DomainError(
      "unavailable",
      "chatgpt.response_invalid",
      `ChatGPT response is missing ${k}.`,
    );
  return v;
};
const commandCtx = (r: PluginHttpRequest): CommandContext => r.context;

export class ChatGptPlanPlugin {
  readonly runtime: PluginRuntime;
  private unregister: (() => void) | undefined;
  private readonly repo;
  private jwks:
    | {
        expires: number;
        keys: Array<JsonWebKey & { kid?: string; alg?: string }>;
      }
    | undefined;
  constructor(private readonly services: PluginServices) {
    this.repo = services.repository(pluginId);
    const adapter: ProviderAdapter = {
      id: "pico.chatgpt-responses",
      revision: "1",
      listModels: (instance, signal) => this.listModels(instance, signal),
      authorize: (instance, control) =>
        this.authorize(instance, control.forceRefresh, control.signal),
      endpoint: (instance) => endpoint(instance),
    };
    this.runtime = {
      manifest: {
        pluginId,
        pluginVersion: "1.0.0",
        hostApi: { name: "pico.plugin-host", major: 1 },
        entrypoints: { runtime: "builtin:chatgpt-plan", ui: "index.html" },
        uiAssetsRoot: "ui/pico.chatgpt-plan",
        capabilities: ["model.provider.manage"],
        stateSchemas: [],
        contributions: [{ kind: "providerType", id: typeId }],
      },
      contributions: {
        providerTypes: [
          {
            id: typeId,
            label: "ChatGPT Plan",
            description: "Connect a ChatGPT account with plan access.",
            addPage: "chatgpt-plan",
            editPage: "chatgpt-plan",
            protocols: ["responses"],
            credentialMode: "oauth",
          },
        ],
        modelAdapters: [
          {
            id: "chatgpt-plan",
            label: "ChatGPT Plan",
            description: "Responses API controls for ChatGPT models.",
            protocols: ["responses"],
            parameterSchema: { type: "object", additionalProperties: true },
            controls: [],
            controlsForModel: (model) => chatGptControls(model.name),
            selectionToParameters: (options, model) => {
              const candidate =
                typeof options.reasoningEffort === "string"
                  ? options.reasoningEffort
                  : "auto";
              const effort = reasoningEfforts(model?.name ?? "").includes(
                candidate,
              )
                ? candidate
                : "auto";
              return {
                reasoning: {
                  summary: "auto",
                  ...(effort !== "auto" ? { effort } : {}),
                },
                ...(options.fastMode === true
                  ? { service_tier: "priority" }
                  : {}),
              };
            },
            selectionFromParameters: (parameters, model) => {
              const reasoning = parameters.reasoning;
              const candidate =
                reasoning &&
                typeof reasoning === "object" &&
                !Array.isArray(reasoning) &&
                typeof reasoning.effort === "string"
                  ? reasoning.effort
                  : "auto";
              const effort = reasoningEfforts(model?.name ?? "").includes(
                candidate,
              )
                ? candidate
                : "auto";
              return {
                reasoningEffort: effort,
                fastMode: parameters.service_tier === "priority",
              };
            },
            temperature: {
              supported: false,
              description: "ChatGPT Responses does not expose temperature.",
            },
          },
        ],
        ui: [
          {
            entryId: "webui",
            entry: "webui",
            entrypoint: "index.html",
            id: "chatgpt-account",
            label: "ChatGPT",
            description: "Connect and manage ChatGPT account access.",
            placement: "provider-settings",
            providerType: typeId,
            page: {
              id: "account",
              group: "Providers",
              externalAuthOrigins: ["https://auth.openai.com"],
            },
          },
        ],
      },
      initialize: (pluginServices) => {
        if (pluginServices.providerAdapters)
          this.unregister = pluginServices.providerAdapters.register(
            typeId,
            adapter,
          );
      },
      dispose: () => {
        this.unregister?.();
        this.unregister = undefined;
      },
      secretReferences: () => {
        const stored = this.repo.get<{ ref: string }>("credential")?.value;
        return stored ? [stored.ref] : [];
      },
      routes: [
        {
          method: "POST",
          path: "/oauth/start",
          capability: "model.provider.manage",
          handle: (r) => this.start(r),
        },
        {
          method: "POST",
          path: "/sign-in",
          capability: "model.provider.manage",
          handle: (r) => this.start(r),
        },
        {
          method: "POST",
          path: "/oauth/callback",
          capability: "model.provider.manage",
          handle: (r) => this.callback(r),
        },
        {
          method: "GET",
          path: "/oauth/status",
          capability: "model.provider.manage",
          handle: () => this.status(),
        },
        {
          method: "GET",
          path: "/status",
          capability: "model.provider.manage",
          handle: () => this.status(),
        },
        {
          method: "POST",
          path: "/oauth/disconnect",
          capability: "model.provider.manage",
          handle: (r) => this.disconnect(r),
        },
        {
          method: "DELETE",
          path: "/account",
          capability: "model.provider.manage",
          handle: (r) => this.disconnectUi(r),
        },
        {
          method: "GET",
          path: "/models",
          capability: "model.provider.manage",
          handle: () => this.modelRows(),
        },
        {
          method: "POST",
          path: "/models/refresh",
          capability: "model.provider.manage",
          handle: (r) => this.refreshUi(r),
        },
        {
          method: "POST",
          path: "/sign-in/complete",
          capability: "model.provider.manage",
          handle: (r) => this.completeUi(r),
        },
        {
          method: "POST",
          path: "/sign-in/retry",
          capability: "model.provider.manage",
          handle: () =>
            this.status().connected
              ? {
                  status: "connected",
                  message: "ChatGPT account connection is active.",
                }
              : {
                  status: "failed",
                  message: "No completed sign-in is available to retry.",
                  retryable: false,
                },
        },
      ],
    };
  }
  private base(): ProviderInstance {
    const view = this.services.modelCatalog
      ?.listProviders()
      .find((x) => x.id === "chatgpt-plan");
    const secret = this.repo.get<{ ref: string; revision: string }>(
      "credential",
    )?.value;
    return {
      id: "chatgpt-plan",
      typeId,
      label: "ChatGPT Plan",
      revision: (view?.revision ?? "0") as Revision,
      baseUrl: resource,
      protocol: "responses",
      models: view?.models ?? [],
      ...(secret
        ? { credentialRef: secret.ref, credentialRevision: secret.revision }
        : {}),
    };
  }
  private async ensureInstance(
    ctx: CommandContext,
    credential?: { ref: string; revision: string },
    models: ModelDescriptor[] = [],
  ) {
    const old = this.services.modelCatalog
      ?.listProviders()
      .find((x) => x.id === "chatgpt-plan");
    const instance = this.base();
    if (credential) {
      instance.credentialRef = credential.ref;
      instance.credentialRevision = credential.revision;
    }
    const reply = this.admin().putProvider(
      ctx,
      instance,
      models,
      old?.revision,
    );
    if (reply.kind === "rejected")
      throw new DomainError(
        reply.error.category,
        reply.error.code,
        reply.error.message,
      );
    if (reply.kind !== "committed")
      throw new DomainError(
        "busy",
        "chatgpt.provider_busy",
        "Provider update has not committed.",
      );
    if (credential) {
      const previous = this.repo.get<{ ref: string; revision: string }>(
        "credential",
      );
      try {
        this.repo.put("credential", credential, previous?.revision ?? null);
      } catch {
        throw new DomainError(
          "unavailable",
          "chatgpt.credential_pointer_after_commit",
          "Provider credentials committed but the plugin reference could not be updated.",
        );
      }
    }
    return reply.value;
  }
  private start(r: PluginHttpRequest) {
    this.user(r);
    const redirectUri =
      typeof r.body.redirect_uri === "string"
        ? r.body.redirect_uri
        : "http://127.0.0.1:1455/auth/callback";
    let redirect: URL;
    try {
      redirect = new URL(redirectUri);
    } catch {
      throw new DomainError(
        "validation",
        "chatgpt.redirect_invalid",
        "Enter a valid local callback URL.",
      );
    }
    if (
      redirect.protocol !== "http:" ||
      redirect.hostname !== "127.0.0.1" ||
      redirect.username ||
      redirect.password ||
      !redirect.pathname.endsWith("/auth/callback") ||
      redirect.search ||
      redirect.hash
    )
      throw new DomainError(
        "validation",
        "chatgpt.redirect_invalid",
        "ChatGPT sign-in requires an HTTP 127.0.0.1 callback path ending in /auth/callback.",
      );
    const now = Date.now(),
      hostId =
        this.repo.get<string>("host-id")?.value ?? `urn:uuid:${randomUUID()}`;
    if (!this.repo.get("host-id")) this.repo.put("host-id", hostId, null);
    const state = randomBytes(32).toString("base64url"),
      nonce = randomBytes(32).toString("base64url"),
      verifier = randomBytes(32).toString("base64url"),
      challenge = createHash("sha256").update(verifier).digest("base64url");
    const pending = this.repo.list<Flow>("flow/");
    for (const row of pending)
      if (row.value.createdAt + 10 * 60_000 <= now)
        this.repo.delete(row.key, row.revision);
    this.repo.put(
      `flow/${state}`,
      {
        state,
        nonce,
        verifier,
        redirectUri: redirect.toString(),
        createdAt: now,
      },
      null,
    );
    const url = new URL(authorizeEndpoint);
    url.search = new URLSearchParams({
      client_id: "dynamic_agent_client",
      agent_name_hint: "Pico",
      ext_agent_host_id: hostId,
      response_type: "code",
      redirect_uri: redirect.toString(),
      scope: scopes,
      resource,
      state,
      nonce,
      code_challenge_method: "S256",
      code_challenge: challenge,
    }).toString();
    return {
      authorizationUrl: url.toString(),
      state,
      redirectUri: redirect.toString(),
      expiresAt: new Date(now + 10 * 60_000).toISOString(),
      operationId: randomUUID(),
    };
  }
  private async callback(r: PluginHttpRequest) {
    this.user(r);
    const callbackUrl =
      typeof r.body.callback_url === "string" ? r.body.callback_url : "";
    if (callbackUrl.length > 8192)
      throw new DomainError(
        "validation",
        "chatgpt.callback_invalid",
        "Callback URL is too long.",
      );
    let callback: URL;
    try {
      callback = new URL(callbackUrl);
    } catch {
      throw new DomainError(
        "validation",
        "chatgpt.callback_invalid",
        "Paste the full callback URL.",
      );
    }
    const states = callback.searchParams.getAll("state"),
      codes = callback.searchParams.getAll("code"),
      errors = callback.searchParams.getAll("error"),
      clients = callback.searchParams.getAll("client_id");
    if (
      states.length !== 1 ||
      codes.length > 1 ||
      errors.length > 1 ||
      clients.length > 1 ||
      Boolean(codes.length) === Boolean(errors.length)
    )
      throw new DomainError(
        "validation",
        "chatgpt.callback_invalid",
        "Callback URL parameters are malformed.",
      );
    const row = this.repo.get<Flow>(`flow/${states[0]}`);
    if (!row || row.value.createdAt + 10 * 60_000 <= Date.now())
      throw new DomainError(
        "expired",
        "chatgpt.flow_expired",
        "Sign-in expired; start again.",
      );
    const flow = row.value,
      redirect = new URL(flow.redirectUri);
    if (
      callback.protocol !== "http:" ||
      callback.username ||
      callback.password ||
      callback.hash ||
      callback.origin !== redirect.origin ||
      callback.pathname !== redirect.pathname
    )
      throw new DomainError(
        "forbidden",
        "chatgpt.callback_origin",
        "Callback does not match the active local redirect.",
      );
    if (errors.length)
      throw new DomainError(
        "forbidden",
        "chatgpt.authorization_denied",
        "ChatGPT sign-in was denied.",
      );
    const code = field(Object.fromEntries(callback.searchParams), "code"),
      clientId = field(Object.fromEntries(callback.searchParams), "client_id");
    if (clientId === "dynamic_agent_client")
      throw new DomainError(
        "unavailable",
        "chatgpt.client_registration",
        "ChatGPT did not finish registering the client. Start again.",
      );
    const form = new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      code_verifier: flow.verifier,
      redirect_uri: flow.redirectUri,
      resource,
    });
    const response = await fetch(tokenEndpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: form.toString(),
    });
    if (!response.ok)
      throw new DomainError(
        "unavailable",
        "chatgpt.token_exchange",
        `ChatGPT token exchange returned HTTP ${response.status}.`,
      );
    const token = parseObject(
        await readResponseJson(response, 256 * 1024),
        "OAuth",
      ),
      accessToken = field(token, "access_token"),
      refreshToken = field(token, "refresh_token"),
      idToken = field(token, "id_token");
    if (field(token, "token_type").toLowerCase() !== "bearer")
      throw new DomainError(
        "unavailable",
        "chatgpt.token_type",
        "ChatGPT returned an unsupported token type.",
      );
    const tokenScopes = field(token, "scope").split(/\s+/);
    if (!tokenScopes.includes(requiredScope))
      throw new DomainError(
        "forbidden",
        "chatgpt.scope_missing",
        "The ChatGPT account did not grant plan access.",
      );
    const identity = await this.verifyIdToken(idToken, clientId, flow.nonce),
      expiresIn = Number(token.expires_in);
    if (!Number.isFinite(expiresIn) || expiresIn < 1 || expiresIn > 86400)
      throw new DomainError(
        "unavailable",
        "chatgpt.expiry_invalid",
        "ChatGPT returned an invalid token lifetime.",
      );
    const credentials: Credential = {
      clientId,
      accessToken,
      refreshToken,
      idToken,
      expiresAt: Date.now() + expiresIn * 1000,
      scopes: tokenScopes,
      subject: identity.sub as string,
      hostId: this.repo.get<string>("host-id")?.value ?? "urn:uuid:unknown",
      ...(typeof identity.email === "string" ? { email: identity.email } : {}),
    };
    const previous = this.repo.get<{ ref: string; revision: string }>(
        "credential",
      ),
      secret = this.services.secrets.put(
        `chatgpt-plan:${this.base().id}:oauth:${randomUUID()}`,
        JSON.stringify(credentials),
      );
    let providerCommitted = false;
    try {
      const instance = {
        ...this.base(),
        credentialRef: secret.ref,
        credentialRevision: secret.revision,
      };
      const models = await this.listModels(
        instance,
        new AbortController().signal,
      );
      const provider = await this.ensureInstance(r.context, secret, models);
      providerCommitted = true;
      this.repo.delete(row.key, row.revision);
      if (previous) this.services.secrets.remove(previous.value.ref);
      return {
        connected: true,
        provider,
        account: credentials.email ?? credentials.subject,
      };
    } catch (e) {
      if (
        !providerCommitted &&
        !(
          e instanceof DomainError &&
          e.code === "chatgpt.credential_pointer_after_commit"
        )
      )
        this.services.secrets.remove(secret.ref);
      throw e;
    }
  }
  private async verifyIdToken(jwt: string, clientId: string, nonce: string) {
    const parts = jwt.split(".");
    if (parts.length !== 3)
      throw new DomainError(
        "forbidden",
        "chatgpt.identity_token",
        "ChatGPT identity token is malformed.",
      );
    let header: Record<string, unknown>, claims: Record<string, unknown>;
    try {
      header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8"));
      claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    } catch {
      throw new DomainError(
        "forbidden",
        "chatgpt.identity_token",
        "ChatGPT identity token is malformed.",
      );
    }
    if (!this.jwks || this.jwks.expires < Date.now()) {
      const metadata = (await fetch(
        `${issuer}/.well-known/openid-configuration`,
      ).then((x) => {
        if (!x.ok) throw new Error("oidc metadata");
        return readResponseJson(x, 256 * 1024);
      })) as Record<string, unknown>;
      let jwksUrl: URL;
      try {
        jwksUrl = new URL(String(metadata.jwks_uri));
      } catch {
        throw new DomainError(
          "unavailable",
          "chatgpt.oidc_metadata",
          "ChatGPT identity metadata is invalid.",
        );
      }
      if (
        metadata.issuer !== issuer ||
        jwksUrl.protocol !== "https:" ||
        jwksUrl.hostname !== "auth.openai.com" ||
        jwksUrl.username ||
        jwksUrl.password ||
        jwksUrl.port
      )
        throw new DomainError(
          "unavailable",
          "chatgpt.oidc_metadata",
          "ChatGPT identity metadata is invalid.",
        );
      const keySet = (await fetch(jwksUrl).then((x) => {
        if (!x.ok) throw new Error("jwks");
        return readResponseJson(x, 256 * 1024);
      })) as { keys?: Array<JsonWebKey & { kid?: string; alg?: string }> };
      if (!Array.isArray(keySet.keys) || keySet.keys.length > 64)
        throw new DomainError(
          "unavailable",
          "chatgpt.jwks_invalid",
          "ChatGPT identity keys are invalid.",
        );
      this.jwks = { expires: Date.now() + 60 * 60_000, keys: keySet.keys };
    }
    const jwk = this.jwks.keys.find((x) => x.kid === header.kid),
      alg = header.alg;
    if (!jwk || !["RS256", "ES256"].includes(String(alg)))
      throw new DomainError(
        "forbidden",
        "chatgpt.identity_signature",
        "ChatGPT identity signature is unsupported.",
      );
    let signature: Buffer;
    try {
      signature = Buffer.from(parts[2]!, "base64url");
      const key = createPublicKey({ key: jwk, format: "jwk" });
      const valid =
        alg === "RS256"
          ? verify(
              "RSA-SHA256",
              Buffer.from(`${parts[0]}.${parts[1]}`),
              key,
              signature,
            )
          : verify(
              "sha256",
              Buffer.from(`${parts[0]}.${parts[1]}`),
              { key, dsaEncoding: "ieee-p1363" },
              signature,
            );
      if (!valid) throw new Error("signature");
    } catch {
      throw new DomainError(
        "forbidden",
        "chatgpt.identity_signature",
        "ChatGPT identity signature verification failed.",
      );
    }
    const aud = claims.aud,
      now = Math.floor(Date.now() / 1000);
    if (
      claims.iss !== issuer ||
      !(aud === clientId || (Array.isArray(aud) && aud.includes(clientId))) ||
      (Array.isArray(aud) && claims.azp !== clientId) ||
      claims.nonce !== nonce ||
      typeof claims.sub !== "string" ||
      typeof claims.exp !== "number" ||
      claims.exp <= now
    )
      throw new DomainError(
        "forbidden",
        "chatgpt.identity_claims",
        "ChatGPT identity token claims are invalid.",
      );
    return claims;
  }
  private async authorize(
    instance: ProviderInstance,
    forceRefresh: boolean,
    signal: AbortSignal,
  ) {
    if (signal.aborted)
      throw new DOMException("The operation was aborted.", "AbortError");
    if (!instance.credentialRef)
      throw new DomainError(
        "forbidden",
        "chatgpt.not_connected",
        "Connect a ChatGPT account before using this provider.",
      );
    let stored = await this.services.secrets.resolve(
      instance.credentialRef,
      instance.credentialRevision,
    );
    if (!stored)
      throw new DomainError(
        "forbidden",
        "chatgpt.credential_missing",
        "ChatGPT credentials are unavailable.",
      );
    let credentials = JSON.parse(stored.value) as Credential;
    if (forceRefresh || credentials.expiresAt < Date.now() + 120_000) {
      try {
        const form = new URLSearchParams({
          grant_type: "refresh_token",
          client_id: credentials.clientId,
          refresh_token: credentials.refreshToken,
          resource,
        });
        const response = await fetch(tokenEndpoint, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          },
          body: form.toString(),
          signal,
        });
        if (!response.ok)
          throw new DomainError(
            "unavailable",
            "chatgpt.refresh_failed",
            `ChatGPT token refresh returned HTTP ${response.status}.`,
          );
        const token = parseObject(
            await readResponseJson(response, 256 * 1024),
            "Refresh",
          ),
          accessToken = field(token, "access_token"),
          refreshToken = field(token, "refresh_token"),
          idToken =
            typeof token.id_token === "string"
              ? token.id_token
              : credentials.idToken,
          expiresIn = Number(token.expires_in),
          newScopes =
            typeof token.scope === "string"
              ? token.scope.split(/\s+/)
              : credentials.scopes;
        if (
          !newScopes.includes(requiredScope) ||
          !Number.isFinite(expiresIn) ||
          expiresIn < 1 ||
          expiresIn > 86400
        )
          throw new DomainError(
            "forbidden",
            "chatgpt.refresh_invalid",
            "ChatGPT refresh response is invalid.",
          );
        credentials = {
          ...credentials,
          accessToken,
          refreshToken,
          idToken,
          expiresAt: Date.now() + expiresIn * 1000,
          scopes: newScopes,
        };
        const replaced = this.services.secrets.replace?.(
          instance.credentialRef,
          stored.revision,
          JSON.stringify(credentials),
        );
        if (!replaced)
          throw new DomainError(
            "unavailable",
            "chatgpt.secret_cas",
            "Credential refresh requires revision-safe SecretStore updates.",
          );
        stored = {
          value: JSON.stringify(credentials),
          revision: replaced.revision,
        };
      } catch (error) {
        if (
          error instanceof DomainError &&
          error.code === "secret.revision_changed"
        ) {
          const latest = await this.services.secrets.resolve(
            instance.credentialRef,
          );
          if (!latest) throw error;
          stored = latest;
          credentials = JSON.parse(stored.value) as Credential;
          if (credentials.expiresAt <= Date.now()) throw error;
        } else throw error;
      }
    }
    return {
      headers: {
        authorization: `Bearer ${credentials.accessToken}`,
        accept: "text/event-stream",
      },
      credentialConfigured: true,
      credentialRevision: stored.revision,
    };
  }
  private async listModels(
    instance: ProviderInstance,
    signal: AbortSignal,
  ): Promise<ModelDescriptor[]> {
    const auth = await this.authorize(instance, false, signal),
      response = await fetch(`${resource}/models`, {
        signal,
        headers: { ...auth.headers, accept: "application/json" },
      });
    if (!response.ok)
      throw new DomainError(
        "unavailable",
        "chatgpt.models_failed",
        `ChatGPT model discovery returned HTTP ${response.status}.`,
      );
    const payload = parseObject(
      await readResponseJson(response, 1024 * 1024),
      "Model catalog",
    );
    if (!Array.isArray(payload.models))
      throw new DomainError(
        "unavailable",
        "chatgpt.models_invalid",
        "ChatGPT model catalog is invalid.",
      );
    return payload.models.flatMap((entry: unknown) => {
      if (!entry || typeof entry !== "object") return [];
      const model = entry as Record<string, unknown>;
      if (model.visibility !== "list" || typeof model.slug !== "string")
        return [];
      const modelId = model.slug;
      return [
        {
          id: modelId,
          name: modelId,
          label:
            typeof model.display_name === "string"
              ? model.display_name
              : modelId,
          protocol: "responses" as const,
          supportsImages: true,
          parameterSchema: modelSchema,
        },
      ];
    });
  }
  private status() {
    const stored = this.repo.get<{ ref: string; revision: string }>(
        "credential",
      ),
      provider =
        this.services.modelCatalog
          ?.listProviders()
          .find((x) => x.id === "chatgpt-plan") ?? null;
    return {
      connected: !!stored,
      provider,
      accountLabel: null,
      previouslyConnected: !!stored,
    };
  }
  private async disconnect(r: PluginHttpRequest) {
    this.user(r);
    const current = this.repo.get<{ ref: string; revision: string }>(
      "credential",
    );
    const old = this.services.modelCatalog
      ?.listProviders()
      .find((x) => x.id === "chatgpt-plan");
    if (old) this.admin().removeProvider(r.context, old.id, old.revision);
    if (current) {
      this.services.secrets.remove(current.value.ref);
      this.repo.delete("credential", current.revision);
    }
    for (const row of this.repo.list<Flow>("flow/"))
      this.repo.delete(row.key, row.revision);
    return { connected: false };
  }
  private async refreshModels(r: PluginHttpRequest) {
    this.user(r);
    return this.admin().discoverModels(r.context, "chatgpt-plan");
  }
  private modelRows() {
    return this.status().connected
      ? (this.status().provider?.models ?? []).map((slug) => ({
          slug,
          displayName: slug,
        }))
      : [];
  }
  private async refreshUi(r: PluginHttpRequest) {
    await this.refreshModels(r);
    return this.modelRows();
  }
  private async completeUi(r: PluginHttpRequest) {
    if (typeof r.body.callbackUrl !== "string")
      throw new DomainError(
        "validation",
        "chatgpt.callback_invalid",
        "callbackUrl is required.",
      );
    const result = await this.callback({
      ...r,
      body: { ...r.body, callback_url: r.body.callbackUrl },
    });
    return {
      status: "connected",
      message: "ChatGPT account connected.",
      accountLabel: result.account,
    };
  }
  private async disconnectUi(r: PluginHttpRequest) {
    const result = await this.disconnect(r);
    return { ...result, remoteRevoked: false };
  }
  private user(r: PluginHttpRequest) {
    if (r.actor.kind !== "user")
      throw new DomainError(
        "forbidden",
        "chatgpt.user_only",
        "Only a user can manage ChatGPT authorization.",
      );
  }
  private admin() {
    if (!this.services.modelCatalog || !this.services.providerAdapters)
      throw new DomainError(
        "unavailable",
        "chatgpt.catalog_unavailable",
        "Provider catalog is unavailable.",
      );
    return this.services.modelCatalog;
  }
}
