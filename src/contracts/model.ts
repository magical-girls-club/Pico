import type {
  ContentRef,
  Digest,
  JsonObject,
  JsonValue,
  OwnerRef,
  Revision,
  SourceRef,
} from "./common.js";

export interface ModelSelection {
  instanceId: string;
  modelId: string;
  adapterId: string;
  parameters: JsonObject;
}
export interface ModelDescriptor {
  id: string;
  name: string;
  label: string;
  protocol: "chat-completions" | "responses";
  supportsImages: boolean;
  parameterSchema: JsonObject;
}
export interface ProviderInstance {
  id: string;
  typeId: "openai-compatible" | "chatgpt-plan";
  label: string;
  revision: Revision;
  baseUrl: string;
  protocol: "chat-completions" | "responses";
  models: string[];
  credentialRef?: string;
  credentialRevision?: string;
}
export type ProviderInstanceView = Omit<
  ProviderInstance,
  "credentialRef" | "credentialRevision"
> & { credentialConfigured: boolean };
export interface PromptCall {
  callId: string;
  name: string;
  arguments: JsonObject;
}
export interface PromptImage {
  kind: "image";
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  name?: string;
  content: ContentRef;
}
export interface ReplayRef {
  format: string;
  modelIdentity: string;
  content: ContentRef;
  owner: OwnerRef;
}
export type PromptTurn =
  | {
      kind: "message";
      role: "user" | "assistant";
      text: string;
      replay?: ReplayRef;
      media?: PromptImage[];
    }
  | {
      kind: "assistant_calls";
      invocationId: string;
      text: string;
      calls: PromptCall[];
      replay?: ReplayRef;
    }
  | {
      kind: "tool_result";
      invocationId: string;
      callId: string;
      toolName: string;
      text: string;
      media?: PromptImage[];
    };
export interface ModelTool {
  name: string;
  description: string;
  inputSchema: JsonObject;
  definitionDigest: Digest;
}
export interface ModelPrompt {
  systemText: string;
  turns: PromptTurn[];
  tools: ModelTool[];
  parameters: JsonObject;
  cacheScopeRef?: string;
}
export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
}
export interface ModelCompletion {
  invocationId: string;
  text: string;
  toolCalls: PromptCall[];
  reasoningSummary?: string;
  replay?: ReplayRef;
  usage: Usage;
  finish: "completed" | "completed_empty" | "output_limit";
}
export interface ModelInvocation {
  invocationId: string;
  operationId: string;
  purpose: string;
  selection: ModelSelection;
  targetRef: string;
  prompt: ModelPrompt;
  inputDigest: Digest;
  sources: SourceRef[];
  applicationOwner: OwnerRef;
  primaryExecutionId?: string;
  /** Non-content identity evidence used only for bounded context token accounting. */
  contextLayout?: Array<{ unitId: string; digest: string }>;
  projectionDigest?: Digest;
}
export interface DraftEvent {
  invocationId: string;
  attemptId: string;
  streamId: string;
  unit: "utf16";
  start: string;
  end: string;
  text: string;
  kind: "text" | "reasoning" | "tool_preview" | "terminal";
  detail?: JsonValue;
}
export interface ModelPort {
  complete(
    request: ModelInvocation,
    control: { signal: AbortSignal; onDraft?: (event: DraftEvent) => void },
  ): Promise<ModelCompletion>;
  resolve(selection: ModelSelection): {
    instance: ProviderInstanceView;
    model: ModelDescriptor;
  };
  freeze(invocationId: string, selection: ModelSelection): string;
  releaseFrozenTarget?(invocationId: string): void;
}
