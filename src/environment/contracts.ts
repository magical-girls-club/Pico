import type { EnvironmentId, Revision, OwnerRef } from "../contracts/common.js";
import type { ExecutorClient } from "../executor/client.js";
export type EnvironmentKind = "host" | "container" | "remote-host";
export interface EnvironmentRef {
  environmentId: EnvironmentId;
  configurationRevision: Revision;
}
export interface EnvironmentDescriptor {
  ref: EnvironmentRef;
  kind: EnvironmentKind;
  capabilities: string[];
  managementPolicyRef?: string;
  connectionRef?: string;
}
export interface EnvironmentObservation {
  ref: EnvironmentRef;
  observedAt: string;
  availability: "available" | "unavailable" | "stopped" | "busy" | "unknown";
  safeReason?: string;
  authority?: unknown;
  capabilities: string[];
  agentVersion?: string;
  protocolCompatible?: boolean;
  updateSupported?: boolean;
}
export interface EnvironmentAccess {
  client: ExecutorClient;
  release(): Promise<void>;
}
export type EnvironmentOperationPhase =
  | "accepted"
  | "draining"
  | "applying"
  | "restarting"
  | "verifying"
  | "rolling_back"
  | "succeeded"
  | "rolled_back"
  | "recovery_required"
  | "failed";
export interface EnvironmentOperation {
  operationId: string;
  environment: EnvironmentRef;
  kind: "update" | "restart" | "stop";
  phase: EnvironmentOperationPhase;
  targetVersion?: string;
  previousVersion?: string;
  startedAt: string;
  updatedAt: string;
  safeError?: { code: string; message: string };
}
export interface EnvironmentManagementRequest {
  operationId?: string;
  reason: "idle" | "user";
}
export interface EnvironmentLifecycle {
  observe(ref: EnvironmentRef): Promise<EnvironmentObservation>;
  ensureAvailable(ref: EnvironmentRef): Promise<EnvironmentAccess>;
  stop(
    ref: EnvironmentRef,
    management?: EnvironmentManagementRequest,
  ): Promise<void>;
  restart(
    ref: EnvironmentRef,
    management?: EnvironmentManagementRequest,
  ): Promise<void>;
  update(
    operationId: string,
    ref: EnvironmentRef,
    expectedRevision: Revision,
    targetVersion: string,
  ): Promise<EnvironmentOperation>;
}
export interface EnvironmentUpdateAdapter {
  currentVersion(): Promise<string>;
  apply(operationId: string, targetVersion: string): Promise<void>;
  rollback(operationId: string, previousVersion: string): Promise<void>;
  restart(): Promise<void>;
  observedVersion(): Promise<string>;
}
export interface LeaseKey {
  environmentId: EnvironmentId;
  leaseId: string;
  owner: OwnerRef;
  source: "viewer" | "plugin" | "execution";
}
export interface LeaseView {
  key: LeaseKey;
  revision: { generation: string; renewalSeq: string };
  state: "held" | "expired" | "released";
  remainingMs: number;
}
