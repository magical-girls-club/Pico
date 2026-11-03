import type { ContractError, Digest, JsonObject } from "../contracts/common.js";
import type { ToolOutcome } from "../contracts/tool.js";

export interface ExecutorAuthority {
  executorInstallationId: string;
  recoveryEpoch: string;
}
export interface ExecutionIdentity {
  authority: ExecutorAuthority;
  producerSlot: string;
  producerEpoch: string;
  submissionSeq: string;
}
export interface ExecutionLimits {
  startWithinMs: number;
  runWithinMs: number;
  semanticResultMaxBytes: string;
  diagnosticOutputMaxBytes: string;
}
export interface WorkspaceTargetRef {
  authority: ExecutorAuthority;
  workspaceId: string;
  configurationRevision: string;
  location: { pathFlavor: "posix" | "windows"; rootPath: string };
  filesystemMode: "host" | "scoped";
  relativeWorkingDirectory: string;
}
export interface SubmitRequest {
  operationId: string;
  identity: ExecutionIdentity;
  executionId: string;
  tool: string;
  schemaId: string;
  workspace: WorkspaceTargetRef;
  actualArguments: JsonObject;
  inputDigest: Digest;
  limits: ExecutionLimits;
}
export interface Terminal {
  terminalRevision: string;
  terminalDigest: Digest;
}
export interface OutputDescriptor {
  streamId: string;
  channel: "stdout" | "stderr" | "event";
  unit: "byte";
  durableEnd: string;
  complete: boolean;
}
export interface ExecutionReceipt {
  identity: ExecutionIdentity;
  executionId: string;
  inputDigest: Digest;
  receiptRevision: string;
  status: "pending" | "running" | "completed" | "failed" | "interrupted";
  effectCertainty: "none" | "partial" | "observed" | "unknown";
  result:
    | { kind: "not_ready" }
    | { kind: "available"; outcome: ToolOutcome }
    | { kind: "transferred"; digest: Digest };
  outputStreams: OutputDescriptor[];
  ackState: "not_applicable" | "unacknowledged" | "acknowledged";
  terminal?: Terminal;
  error?: ContractError;
}
export interface ProducerBinding {
  authority: ExecutorAuthority;
  producerSlot: string;
  producerEpoch: string;
  nextSubmissionSeq: string;
  state: "open" | "fenced";
  runtimeAuthority: { installationId: string; recoveryEpoch: string };
}
export interface OutputPage {
  streamId: string;
  offset: string;
  end: string;
  chunks: Array<{ offset: string; data: string; digest: Digest }>;
  gap?: { availableFrom: string; reasonCode: string };
}
export interface ToolContext {
  executionId: string;
  workspace: WorkspaceTargetRef;
  cwd: string;
  signal: AbortSignal;
  emit(channel: "stdout" | "stderr" | "event", bytes: Uint8Array): void;
  registerProcess(pid: number): Promise<void>;
}
export interface ToolDefinition {
  name: string;
  description: string;
  schemaId: string;
  inputSchema: JsonObject;
  run(context: ToolContext, args: JsonObject): Promise<ToolOutcome>;
}
export interface AgentOptions {
  ledgerPath: string;
  workspaceRoot: string;
  workspaceId?: string;
  configurationRevision?: string;
  filesystemMode: "host" | "scoped";
  host?: string;
  port?: number;
  token?: string;
  installationId?: string;
  agentVersion?: string;
  onShutdown?: () => void;
}
