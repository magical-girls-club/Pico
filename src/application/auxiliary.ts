import type { PluginAuxModel } from "../plugins/contracts.js";
import type { ModelPort, ModelInvocation } from "../contracts/model.js";
import { digestJson, sha256 } from "../codec/digest.js";
import { AdmissionBudget } from "./budget.js";
/** All plugin model work uses the same invocation/attempt owner as primary work. */
export class AuxiliaryModels implements PluginAuxModel {
  private readonly budget = new AdmissionBudget(4);
  constructor(private readonly models: ModelPort) {}
  async invoke(input: Parameters<PluginAuxModel["invoke"]>[0]) {
    const release = this.budget.acquire();
    try {
      const invocationId = `aux-${sha256(`${input.pluginId}:${input.operationId}`).value}`;
      const prompt = {
        systemText: "",
        cacheScopeRef: `plugin:${input.pluginId}:${input.purpose}`,
        turns: [
          {
            kind: "message" as const,
            role: "user" as const,
            text: input.prompt,
          },
        ],
        tools: [],
        parameters: input.selection.parameters,
      };
      const request: ModelInvocation = {
        invocationId,
        operationId: input.operationId,
        purpose: input.purpose,
        selection: input.selection,
        targetRef: this.models.freeze(invocationId, input.selection),
        prompt,
        inputDigest: digestJson({
          prompt,
          sources: input.sources,
          purpose: input.purpose,
        }),
        sources: input.sources,
        applicationOwner: {
          moduleId: input.pluginId,
          entityType: "auxiliary",
          entityId: input.operationId,
        },
      };
      return await this.models.complete(request, {
        signal: AbortSignal.timeout(5 * 60_000),
      });
    } finally {
      release();
    }
  }
}
