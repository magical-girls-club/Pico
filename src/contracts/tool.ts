import type {
  ActorRef,
  ContentRef,
  ContractError,
  Digest,
  JsonObject,
  JsonValue,
  OwnerRef,
  Revision,
} from "./common.js";

/** End local observation without cancelling the accepted remote operation. */
export const RUNTIME_DETACH = "pico.runtime.detach" as const;

export interface SchemaRef {
  owner: OwnerRef;
  schemaId: string;
  revision: Revision;
  dialect: string;
  digest: Digest;
}
export interface ToolDescriptor {
  toolId: string;
  owner: OwnerRef;
  name: string;
  description: string;
  inputSchema: JsonObject;
  schema: SchemaRef;
  source: "runtime" | "executor" | "mcp";
  target:
    | { kind: "runtime"; handlerId: string }
    | { kind: "executor"; name: string }
    | { kind: "mcp"; serverId: string; name: string; revision: Revision };
  modelOnlyArguments?: string[];
  resultMaxBytes: number;
  runWithinMs: number;
}
export interface FixedToolCall {
  executionId: string;
  invocationId: string;
  batchId: string;
  callId: string;
  actor: ActorRef;
  threadId: string;
  tool: ToolDescriptor;
  actualArguments: JsonObject;
  inputDigest: Digest;
}
export type EffectCertainty = "none" | "partial" | "observed" | "unknown";
export interface SemanticResult {
  value: JsonValue | { content: ContentRef };
  schemaRef?: SchemaRef;
}
export type ToolOutcome =
  | {
      status: "completed";
      result: SemanticResult;
      effectCertainty: EffectCertainty;
    }
  | {
      status: "failed";
      error: ContractError;
      effectCertainty: EffectCertainty;
      partialResult?: SemanticResult;
    }
  | {
      status: "interrupted";
      reason: string;
      effectCertainty: EffectCertainty;
      partialResult?: SemanticResult;
    };
export interface PermissionBinding {
  executionId: string;
  actor: ActorRef;
  toolId: string;
  routeDigest: Digest;
  schemaDigest: Digest;
  actualArgsDigest: Digest;
  policyScope: OwnerRef;
  policyRevision: Revision;
}
export type PermissionCheck =
  | { kind: "allow"; grantId: string }
  | { kind: "deny"; error: ContractError }
  | { kind: "pending"; approvalId: string };
