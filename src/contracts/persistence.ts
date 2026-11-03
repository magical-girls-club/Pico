import type {
  ActorRef,
  ContentRef,
  Digest,
  JsonValue,
  Notification,
  NotificationCursor,
  OwnerRef,
  Revision,
  StateAuthorityRef,
} from "./common.js";

/** Infrastructure capability. Business modules receive only their own namespace. Never expose to a plugin. */
export interface Versioned<T> {
  key: string;
  revision: Revision;
  value: T;
}
export interface OwnerRepository {
  readonly namespace: string;
  get<T = JsonValue>(key: string): Versioned<T> | undefined;
  list<T = JsonValue>(prefix?: string): Versioned<T>[];
  put<T>(
    key: string,
    value: T,
    expectedRevision?: Revision | null,
  ): Versioned<T>;
  delete(key: string, expectedRevision?: Revision): boolean;
  transaction<T>(action: () => T): T;
}
export interface AuditInput {
  owner: OwnerRef;
  eventType: string;
  operationId?: string;
  attemptId?: string;
  parentOperationId?: string;
  actor?: ActorRef;
  inputDigest?: Digest;
  resultDigest?: Digest;
  summary?: JsonValue;
  notification?: JsonValue;
  revision?: Revision;
  usageClass?: "new_work" | "control";
}
export interface AuditPort {
  record(input: AuditInput): string;
}
export interface ContentPort {
  put(
    owner: OwnerRef,
    bytes: Uint8Array,
    mediaType: string,
    purpose: string,
    strength?: "strong" | "soft",
  ): ContentRef;
  read(ref: ContentRef, owner: OwnerRef): Uint8Array;
  attach(
    owner: OwnerRef,
    ref: ContentRef,
    purpose: string,
    strength?: "strong" | "soft",
  ): void;
  release(owner: OwnerRef, ref: ContentRef, purpose: string): void;
}
export interface Persistence {
  readonly authority: StateAuthorityRef;
  owner(namespace: string): OwnerRepository;
  transaction<T>(action: () => T): T;
  readonly audit: AuditPort;
  readonly content: ContentPort;
  notificationCursor(): NotificationCursor;
  notifications(
    after: NotificationCursor,
    limit?: number,
  ):
    | { kind: "events"; events: Notification[]; through: NotificationCursor }
    | { kind: "resync_required"; reasonCode: string };
  subscribe(listener: (event: Notification) => void): () => void;
  close(): void;
}
