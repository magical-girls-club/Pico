import type { ModelDescriptor, ProviderInstance } from "../contracts/model.js";
export interface ProviderAdapter {
  id: string;
  revision: string;
  listModels(
    instance: ProviderInstance,
    signal: AbortSignal,
  ): Promise<ModelDescriptor[]>;
  authorize(
    instance: ProviderInstance,
    control: { signal: AbortSignal; forceRefresh: boolean },
  ): Promise<{
    headers: Record<string, string>;
    credentialConfigured: boolean;
    credentialRevision?: string;
  }>;
  endpoint(instance: ProviderInstance, model: ModelDescriptor): string;
}
