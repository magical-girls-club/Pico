export type JsonPrimitive = string | number | boolean | null;
export type JsonValue =
  JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };
export type Id<Kind extends string = string> = string & {
  readonly __id?: Kind;
};
export type Counter<Domain extends string = string> = string & {
  readonly __counter?: Domain;
};
export type Revision = Counter<"revision">;
export type ThreadId = Id<"thread">;
export type ProjectId = Id<"project">;
export type ExecutionId = Id<"execution">;
export type InvocationId = Id<"invocation">;
export type EnvironmentId = Id<"environment">;
export interface Digest {
  algorithm: "sha256";
  value: string;
}
export interface ContractRef {
  name: string;
  major: number;
}
export interface OwnerRef {
  moduleId: string;
  entityType: string;
  entityId: string;
}
export interface StateAuthorityRef {
  installationId: string;
  recoveryEpoch: string;
}
export interface ActorRef {
  principalId: string;
  kind: "user" | "agent" | "integration" | "runtime";
  originOwner?: OwnerRef;
}
export interface OperationRef {
  owner: OwnerRef;
  operationId: string;
}
export interface VersionEvidence {
  owner: OwnerRef;
  revision: Revision;
}
export interface SourceRef {
  owner: OwnerRef;
  itemId: string;
  digest: Digest;
}
export interface ContentRef {
  storeId: string;
  contentId: string;
  digest: Digest;
  mediaType: string;
  byteLength: Counter<"bytes">;
}
export interface CommandContext {
  operationId: string;
  actor: ActorRef;
  receiverAuthority: StateAuthorityRef;
  requiredContract: ContractRef;
}
export type ErrorCategory =
  | "validation"
  | "forbidden"
  | "conflict"
  | "busy"
  | "quota"
  | "unavailable"
  | "unsupported"
  | "not_found"
  | "expired"
  | "internal";
export interface ContractError {
  category: ErrorCategory;
  code: string;
  message: string;
  operation?: OperationRef;
  currentVersion?: Revision;
  retryAfterMs?: number;
}
export type CommandReply<T> =
  | { kind: "committed"; operation: OperationRef; value: T; duplicate: boolean }
  | { kind: "accepted"; operation: OperationRef; duplicate: boolean }
  | { kind: "rejected"; error: ContractError; receipt?: OperationRef };
export type QueryReply<T> =
  | { kind: "found"; value: T }
  | { kind: "not_found" }
  | { kind: "expired"; reasonCode: string }
  | { kind: "rejected"; error: ContractError };
export type TransportObservation<T> =
  | { kind: "received"; reply: T }
  | {
      kind: "unobserved";
      reason: "timeout" | "disconnect" | "cancelled" | "invalid_reply";
    };
export interface NotificationCursor {
  journalId: string;
  sequence: Counter<"notification">;
}
export interface Notification {
  eventId: string;
  cursor: NotificationCursor;
  contract: ContractRef;
  owner: OwnerRef;
  entityRevision: Revision;
  operation?: OperationRef;
  change: JsonObject;
}
