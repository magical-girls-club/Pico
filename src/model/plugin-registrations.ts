import type { ModelAdapterDefinition } from "./service.js";
import type { ProviderAdapter } from "./provider-adapters.js";

export interface PluginModelRegistrationStage {
  registerProviderAdapter(typeId: string, adapter: ProviderAdapter): () => void;
  registerModelAdapter(definition: ModelAdapterDefinition): void;
  commit(): void;
  discard(): void;
}

export interface PluginModelRegistrationsPort {
  stagePluginRegistrations(
    pluginId: string,
    generation: number,
  ): PluginModelRegistrationStage;
  pluginBusy(pluginId: string): boolean;
  setPluginEnabled(pluginId: string, enabled: boolean): void;
  removePluginRegistrations(pluginId: string): void;
}
