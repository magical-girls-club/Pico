import { createHash } from "node:crypto";
import type {
  CommandContext,
  CommandReply,
  Revision,
} from "../contracts/common.js";
import type { Persistence, OwnerRepository } from "../contracts/persistence.js";
import { counter } from "../codec/id.js";
import { commandIntentDigest } from "../codec/intent.js";
import { asContractError, DomainError } from "../codec/errors.js";
import type {
  ApplicationState,
  ExecutorConnectionRecord,
  ExecutorConnectionView,
} from "../server/contracts.js";
import { SecretStore } from "./secrets.js";

type Input = {
  name?: string;
  endpointUrl?: string;
  workspaceRoot?: string;
  accessToken?: string;
  expectedRevision?: Revision;
};
type Receipt = { digest: string; reply: CommandReply<ExecutorConnectionView> };

/** Owns the atomic connection + credential update boundary. Secret refs never leave this owner. */
export class ApplicationConnections {
  private readonly repo: OwnerRepository;
  constructor(
    private readonly persistence: Persistence,
    private readonly state: ApplicationState,
    private readonly secrets: SecretStore,
    private readonly onConnectionChanged: (
      record: ExecutorConnectionRecord,
      previous?: ExecutorConnectionRecord,
    ) => void = () => {},
  ) {
    this.repo = persistence.owner("application-connections");
  }

  list(): ExecutorConnectionView[] {
    return this.state.executorConnections.list().map(safe);
  }
  get(id: string): ExecutorConnectionView | undefined {
    const value = this.state.executorConnections.get(id);
    return value && safe(value);
  }

  upsert(
    ctx: CommandContext,
    id: string | undefined,
    input: Input,
  ): CommandReply<ExecutorConnectionView> {
    // The fixed request intent is independent of mutable current state, so retries cannot
    // silently acquire a new revision or connection ID.
    const tokenDigest =
      input.accessToken !== undefined
        ? createHash("sha256").update(input.accessToken).digest("hex")
        : undefined;
    const stableId =
      id ??
      `connection-${createHash("sha256").update(ctx.operationId).digest("hex").slice(0, 32)}`;
    const intent = {
      id: stableId,
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.endpointUrl !== undefined
        ? { endpointUrl: input.endpointUrl }
        : {}),
      ...(input.workspaceRoot !== undefined
        ? { workspaceRoot: input.workspaceRoot }
        : {}),
      ...(tokenDigest !== undefined ? { tokenDigest } : {}),
      ...(input.expectedRevision !== undefined
        ? { expectedRevision: input.expectedRevision }
        : {}),
    };
    let digest: string;
    try {
      digest = commandIntentDigest(
        ctx,
        intent,
        this.persistence.authority,
      ).value;
      return this.persistence.transaction(() => {
        const receiptKey = `receipt/${ctx.operationId}`;
        const previous = this.repo.get<Receipt>(receiptKey)?.value;
        if (previous) {
          if (previous.digest !== digest)
            throw new DomainError(
              "conflict",
              "operation.intent",
              "Operation ID has a different intent.",
            );
          return {
            ...previous.reply,
            duplicate: true,
          } as CommandReply<ExecutorConnectionView>;
        }
        let reply!: CommandReply<ExecutorConnectionView>;
        this.persistence.transaction(() => {
          const existing = id
            ? this.state.executorConnections.get(id)
            : undefined;
          if (
            input.expectedRevision !== undefined &&
            existing?.revision !== input.expectedRevision
          )
            throw new DomainError(
              "conflict",
              "connection.revision",
              "The connection has changed.",
            );
          const endpointUrl = input.endpointUrl ?? existing?.endpointUrl ?? "";
          const routeChanged =
            !!existing && endpointUrl !== existing.endpointUrl;
          if (
            routeChanged &&
            existing.credentialConfigured &&
            input.accessToken === undefined
          )
            throw new DomainError(
              "validation",
              "connection.credential_target_change",
              "Changing the Executor endpoint requires a new API key or an explicit credential clear.",
            );
          const childCtx = {
            ...ctx,
            operationId: `connection-state-${createHash("sha256").update(ctx.operationId).digest("hex").slice(0, 32)}`,
          };
          const revision = existing?.revision ?? counter<"revision">(0);
          const record: ExecutorConnectionRecord = {
            id: stableId,
            name: input.name ?? existing?.name ?? "",
            endpointUrl,
            workspaceRoot: input.workspaceRoot ?? existing?.workspaceRoot ?? "",
            createdAt: existing?.createdAt ?? new Date().toISOString(),
            credentialConfigured:
              input.accessToken === undefined
                ? (existing?.credentialConfigured ?? false)
                : input.accessToken.length > 0,
            ...(existing?.secretRef ? { secretRef: existing.secretRef } : {}),
            ...(existing?.credentialRevision
              ? { credentialRevision: existing.credentialRevision }
              : {}),
            revision,
          };
          if (input.accessToken !== undefined && input.accessToken.length > 0) {
            const staged = this.secrets.put(
              `executor-connection/${ctx.operationId}/${tokenDigest}`,
              input.accessToken,
            );
            record.secretRef = staged.ref;
            record.credentialRevision = counter<"revision">(
              staged.revision,
            ) as Revision;
          } else if (input.accessToken === "") {
            delete record.secretRef;
            delete record.credentialRevision;
          }
          const committed = this.state.executorConnections.put(
            childCtx,
            record,
            existing?.revision,
          );
          if (committed.kind === "rejected")
            throw new DomainError(
              committed.error.category,
              committed.error.code,
              committed.error.message,
            );
          if (committed.kind === "accepted")
            throw new DomainError(
              "busy",
              "connection.operation_pending",
              "The connection update is still pending.",
            );
          this.onConnectionChanged(committed.value, existing);
          reply = {
            kind: "committed",
            operation: {
              owner: {
                moduleId: "application",
                entityType: "connection",
                entityId: stableId,
              },
              operationId: ctx.operationId,
            },
            value: safe(committed.value),
            duplicate: false,
          };
        });
        this.repo.put(receiptKey, { digest, reply }, null);
        this.persistence.audit.record({
          owner: {
            moduleId: "application",
            entityType: "connection",
            entityId: stableId,
          },
          eventType: "application.connection.upserted",
          operationId: ctx.operationId,
          actor: ctx.actor,
          inputDigest: { algorithm: "sha256", value: digest },
          usageClass: "control",
        });
        return reply;
      });
    } catch (error) {
      return { kind: "rejected", error: asContractError(error) };
    }
  }
}

function safe(value: ExecutorConnectionRecord): ExecutorConnectionView {
  const { secretRef: _secretRef, ...view } = value;
  return view;
}
