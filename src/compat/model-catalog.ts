export type ModelOptionValue = string | number | boolean;
export interface CatalogSelection {
  modelId: string;
  adapterId: string;
  parameters: {
    temperature?: number | null;
    options: Record<string, ModelOptionValue>;
  };
}
export interface ProviderTypeContribution {
  id: string;
  label: string;
  description?: string;
  addPage: { pluginId: string; pageId: string };
  editPage?: { pluginId: string; pageId: string };
}
export interface ProviderInstance {
  id: string;
  typeId: string;
  owner: string;
  label: string;
  config: Record<string, unknown>;
  createdAt: string;
}
export interface ProviderModel {
  id: string;
  name: string;
  label: string;
  protocol: string;
  supportsImages: boolean;
  endpoint: string;
}
export interface CatalogModel extends ProviderModel {
  modelId: string;
  instanceId: string;
  providerTypeId: string;
  availability: "available" | "unknown" | "unavailable";
}
export interface AdapterControl {
  id: string;
  label: string;
  type: "string" | "number" | "boolean";
  choices?: ModelOptionValue[];
  min?: number;
  max?: number;
  step?: number;
  group?: "primary" | "others";
  description?: string;
  defaultValue?: ModelOptionValue;
  choiceLabels?: Record<string, string>;
}
export interface AdapterTemperature {
  supported: boolean;
  min?: number;
  max?: number;
  step?: number;
  fixedValue?: number;
  description?: string;
}
export interface AdapterContribution {
  id: string;
  label: string;
  owner?: string;
  description?: string;
  controls: AdapterControl[];
  temperature: AdapterTemperature;
}
export interface ModelCatalogView {
  [key: string]: unknown;
}
