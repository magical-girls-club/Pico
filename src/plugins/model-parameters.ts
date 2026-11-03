import type { PluginRuntime } from "./contracts.js";

/** Model parameter contribution metadata consumed by the Provider catalog and settings UI. */
export class ModelParametersPlugin {
  readonly runtime: PluginRuntime = {
    manifest: {
      pluginId: "pico.model-parameters",
      pluginVersion: "1.0.0",
      hostApi: { name: "pico.plugin-host", major: 1 },
      entrypoints: { runtime: "builtin:model-parameters" },
      capabilities: ["model.parameters.contribute"],
      stateSchemas: [],
      contributions: [
        { kind: "modelAdapter", id: "openai-chat-completions" },
        { kind: "modelAdapter", id: "openai-responses" },
      ],
    },
    contributions: {
      modelAdapters: [
        {
          id: "openai-chat-completions",
          label: "OpenAI Chat Completions",
          description: "Sampling controls for chat-completions models.",
          protocols: ["chat-completions"],
          parameterSchema: { type: "object", additionalProperties: true },
          controls: [
            {
              id: "top_p",
              label: "Top P",
              type: "number",
              min: 0,
              max: 1,
              step: 0.01,
              group: "Sampling",
              description:
                "Limits token selection to the cumulative probability mass.",
              defaultValue: 1,
            },
            {
              id: "frequency_penalty",
              label: "Frequency penalty",
              type: "number",
              min: -2,
              max: 2,
              step: 0.1,
              group: "Sampling",
              description: "Reduces repeated token use.",
              defaultValue: 0,
            },
            {
              id: "presence_penalty",
              label: "Presence penalty",
              type: "number",
              min: -2,
              max: 2,
              step: 0.1,
              group: "Sampling",
              description: "Encourages introducing new topics.",
              defaultValue: 0,
            },
            {
              id: "max_tokens",
              label: "Maximum output tokens",
              type: "number",
              min: 1,
              max: 200000,
              step: 1,
              group: "Output",
              description: "Caps generated output.",
            },
          ],
          temperature: {
            supported: true,
            min: 0,
            max: 2,
            step: 0.1,
            description: "Sampling temperature.",
          },
        },
        {
          id: "openai-responses",
          label: "OpenAI Responses",
          description: "Reasoning and output controls for Responses models.",
          protocols: ["responses"],
          parameterSchema: { type: "object", additionalProperties: true },
          controls: [
            {
              id: "reasoning.effort",
              label: "Reasoning effort",
              type: "select",
              choices: ["none", "minimal", "low", "medium", "high", "xhigh"],
              choiceLabels: {
                none: "None",
                minimal: "Minimal",
                low: "Low",
                medium: "Medium",
                high: "High",
                xhigh: "Extra high",
              },
              group: "Reasoning",
              description: "Controls reasoning effort.",
            },
            {
              id: "text.verbosity",
              label: "Text verbosity",
              type: "select",
              choices: ["low", "medium", "high"],
              group: "Output",
              description: "Controls response detail.",
            },
            {
              id: "max_output_tokens",
              label: "Maximum output tokens",
              type: "number",
              min: 1,
              max: 200000,
              step: 1,
              group: "Output",
              description: "Caps generated output.",
            },
          ],
          temperature: {
            supported: false,
            description: "Responses models select this per model.",
          },
        },
      ],
    },
  };
}
